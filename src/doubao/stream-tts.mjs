// 原型按整轮最终回复发起合成。播放端可逐帧接收 PCM，独立探针仍可取完整 WAV。
import { randomUUID } from 'node:crypto'
import { TtsEvent, MessageType, encodeTtsEventFrame, encodeWav, parseServerFrame } from './protocol.mjs'

/**
 * @typedef {object} SynthesizeOptions
 * @property {string} url
 * @property {string} apiKey
 * @property {string} resourceId
 * @property {string} speaker
 * @property {string} text
 * @property {number} [sampleRate]
 * @property {(pcm: Buffer) => void} [onAudio]
 * @property {AbortSignal} [signal]
 * @property {number} [timeoutMs]
 * @property {(line: string) => void} [log]
 */

/**
 * @param {SynthesizeOptions} options
 * @returns {Promise<{ wav: Buffer | undefined, sampleRate: number, audioMs: number, firstAudioMs: number | null }>}
 */
export async function synthesize(options) {
  const { signal } = options
  signal?.throwIfAborted()
  const log = options.log ?? (() => {})
  const sessionId = randomUUID()
  const connectId = randomUUID()
  const sampleRate = options.sampleRate ?? 24_000
  const timeoutMs = options.timeoutMs ?? 20_000

  const eventNames = /** @type {Record<number, string>} */ (
    Object.fromEntries(Object.entries(TtsEvent).map(([name, id]) => [id, name]))
  )
  const sessionEvents = new Set([
    TtsEvent.StartSession,
    TtsEvent.CancelSession,
    TtsEvent.FinishSession,
    TtsEvent.TaskRequest,
  ])

  /** @type {Buffer[]} */
  const chunks = []
  let audioBytes = 0
  const started = performance.now()
  const since = () => Math.round(performance.now() - started)
  let firstAudioMs = null

  const socket = new WebSocket(options.url, {
    headers: {
      'X-Api-Key': options.apiKey,
      'X-Api-Resource-Id': options.resourceId,
      'X-Api-Connect-Id': connectId,
      'X-Control-Require-Usage-Tokens-Return': '*',
    },
  })
  socket.binaryType = 'arraybuffer'

  /** @param {number} event @param {unknown} payload */
  const send = (event, payload) => {
    socket.send(encodeTtsEventFrame(event, payload, {
      sessionId: sessionEvents.has(event) ? sessionId : undefined,
      includeEvent: true,
    }))
  }

  await new Promise((resolve, reject) => {
    let settled = false
    // 用户插话后立刻关掉这次上游请求，防止旧音频在下一轮重新响起。
    const abort = () => settle(new Error('TTS 已停止'))
    signal?.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(() => settle(new Error('TTS timeout')), timeoutMs)
    /** @param {Error} [error] */
    function settle(error) {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', abort)
      clearTimeout(timer)
      try { socket.close() } catch { /* already gone */ }
      if (error || !audioBytes) reject(error ?? new Error('TTS 无音频'))
      else resolve(undefined)
    }

    socket.addEventListener('open', () => send(TtsEvent.StartConnection, {}), { once: true })

    socket.addEventListener('message', (event) => {
      if (settled) return
      let frame
      try {
        frame = parseServerFrame(Buffer.from(event.data))
      } catch {
        settle(new Error('TTS 响应帧无法解析'))
        return
      }
      if (frame.messageType === MessageType.Error) {
        settle(new Error(`TTS ${frame.code}`))
        return
      }
      if (frame.messageType === MessageType.AudioOnlyServer) {
        if (frame.audio && frame.audio.length > 0) {
          if (firstAudioMs === null) {
            firstAudioMs = since()
            log(`tts first audio +${firstAudioMs} ms`)
          }
          audioBytes += frame.audio.length
          if (options.onAudio) options.onAudio(frame.audio)
          else chunks.push(frame.audio)
        }
        return
      }

      switch (eventNames[frame.event ?? -1]) {
        case 'ConnectionStarted':
          send(TtsEvent.StartSession, {
            req_params: {
              speaker: options.speaker,
              audio_params: {
                format: 'pcm',
                sample_rate: sampleRate,
                speech_rate: options.speed ?? 0,
                loudness_rate: 0,
                enable_subtitle: false,
              },
            },
          })
          break
        case 'SessionStarted':
          send(TtsEvent.TaskRequest, {
            req_params: {
              speaker: options.speaker,
              text: options.text,
              audio_params: { format: 'pcm', sample_rate: sampleRate },
            },
          })
          send(TtsEvent.FinishSession, {})
          break
        case 'SessionFinished':
          send(TtsEvent.FinishConnection, {})
          break
        case 'ConnectionFinished':
          settle()
          break
        case 'ConnectionFailed':
        case 'SessionFailed':
          settle(new Error(`TTS ${eventNames[frame.event ?? -1]}`))
          break
        default:
          break
      }
    })

    socket.addEventListener('error', () => settle(new Error('TTS websocket error')), { once: true })
    socket.addEventListener('close', () => {
      settle(audioBytes > 0 ? undefined : new Error('TTS closed without audio'))
    }, { once: true })
  })

  return {
    wav: options.onAudio ? undefined : encodeWav(Buffer.concat(chunks), { sampleRate, channels: 1, bitsPerSample: 16 }),
    sampleRate,
    audioMs: Math.round((audioBytes / (sampleRate * 2)) * 1000),
    firstAudioMs,
  }
}
