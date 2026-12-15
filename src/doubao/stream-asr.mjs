// 整通电话共用一条连接。静音也要持续送帧，句末只看豆包的 definite。
import { randomUUID } from 'node:crypto'
import * as wire from './protocol.mjs'

/**
 * @typedef {object} CallAsrOptions
 * @property {string} url
 * @property {string} apiKey
 * @property {string} resourceId
 * @property {number} [sampleRate] input PCM rate, default 16000
 * @property {number} [endWindowSize] provider silence window that closes a sentence
 * @property {boolean} [enableNonstream] two-pass re-recognition
 * @property {(event: { type: 'transcript', text: string, definite: boolean, at: number }) => void} [onTranscript]
 * @property {(error: Error) => void} [onError]
 * @property {(line: string) => void} [log]
 */

/**
 * A single long-lived recognition stream.
 */
export class CallAsr {
  /** @param {CallAsrOptions} options */
  constructor(options) {
    this.options = options
    this.connectId = randomUUID()
    this.sequence = 2
    this.opened = false
    this.closed = false
    this.sentBytes = 0
    this.log = options.log ?? (() => {})
    /** @type {WebSocket | null} */
    this.socket = null
    this.startedAt = performance.now()
  }

  /** @returns {number} milliseconds since the connection opened. */
  since() {
    return Math.round(performance.now() - this.startedAt)
  }

  /**
   * Open the socket and send the configuration packet.
   * @returns {Promise<void>} resolves once connected; rejects on failure.
   */
  async open() {
    const started = performance.now()
    const { url, apiKey, resourceId } = this.options
    const sampleRate = this.options.sampleRate ?? 16_000
    const socket = new WebSocket(url, {
      headers: {
        'X-Api-Key': apiKey,
        'X-Api-Resource-Id': resourceId,
        'X-Api-Request-Id': this.connectId,
        'X-Api-Connect-Id': this.connectId,
        'X-Api-Sequence': '-1',
      },
    })
    socket.binaryType = 'arraybuffer'
    this.socket = socket

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ASR connect timeout')), 10_000)
      socket.addEventListener('open', () => {
        clearTimeout(timer)
        this.opened = true
        this.startedAt = performance.now()
        this.log(`asr connected in ${Math.round(performance.now() - started)} ms`)
        socket.send(wire.encodeAsrFullClientRequest(1, {
          user: { uid: `dsh-voice-${this.connectId.slice(0, 8)}` },
          audio: { format: 'pcm', codec: 'raw', rate: sampleRate, bits: 16, channel: 1 },
          request: {
            model_name: 'bigmodel',
            enable_itn: true,
            enable_punc: true,
            enable_ddc: false,
            result_type: 'single',
            show_utterances: true,
            enable_nonstream: this.options.enableNonstream !== false,
            end_window_size: this.options.endWindowSize ?? 800,
            force_to_speech_time: 1000,
          },
        }, true))
        resolve()
      }, { once: true })
      socket.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new Error('ASR websocket error before open'))
      }, { once: true })
    })

    socket.addEventListener('message', (event) => this.onFrame(event.data))
    socket.addEventListener('close', (event) => {
      if (!this.closed) this.options.onError?.(new Error(`ASR 连接断开 (${event.code})`))
      this.closed = true
    })
    socket.addEventListener('error', () => {
      this.closed = true
      this.options.onError?.(new Error('ASR websocket error'))
    })
  }

  /**
   * Send one chunk of 16-bit little-endian mono PCM.
   * @param {Buffer} pcm
   */
  push(pcm) {
    if (this.closed || !this.opened || pcm.length === 0) return
    this.sentBytes += pcm.length
    this.socket?.send(wire.encodeAsrAudioPacket(this.sequence, pcm, { last: false, gzip: false }))
    this.sequence += 1
  }

  /** Close the recognition side: the server flushes its last sentence. */
  finish() {
    if (this.closed || !this.opened) return
    this.socket?.send(wire.encodeAsrAudioPacket(this.sequence, Buffer.alloc(0), { last: true, gzip: false }))
  }

  /** @returns {number} PCM bytes accepted so far. */
  get bytes() {
    return this.sentBytes
  }

  /** Tear down without waiting for a flush. */
  close() {
    this.closed = true
    try { this.socket?.close() } catch { /* already gone */ }
    this.socket = null
  }

  /**
   * @param {ArrayBuffer | Buffer} data
   */
  onFrame(data) {
    let frame
    try {
      frame = wire.parseServerFrame(Buffer.isBuffer(data) ? data : Buffer.from(data))
    } catch {
      this.options.onError?.(new Error('ASR 响应帧无法解析'))
      return
    }
    if (frame.messageType === wire.MessageType.Error || frame.code) {
      this.options.onError?.(new Error(`ASR 错误码 ${frame.code}`))
      return
    }
    const result = frame.json?.result
    if (!result) return
    // 只按音频时间去重。用户连续两次说“下一页”时，文字相同也要执行两次。
    const parts = result.utterances?.length ? result.utterances : [{ text: result.text }]
    for (const part of parts) {
      const text = String(part.text ?? (parts.length === 1 ? result.text : '') ?? '').trim()
      if (!text) continue
      const definite = part.definite === true
      if (Number.isFinite(part.end_time) && part.end_time > 0) {
        if (part.end_time <= (this.finalEnd ?? 0)) continue
        if (definite) this.finalEnd = part.end_time
      }
      this.options.onTranscript?.({ type: 'transcript', text, definite, at: this.since() })
    }
  }
}
