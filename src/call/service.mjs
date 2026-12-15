// 桌面原型只接受一通电话。callId 区分每次开麦，sessionId 确定这通电话能听哪个对话。
// 识别结果只发回持有通话的客户端，Host 不自行执行语音命令。

import { randomUUID } from 'node:crypto'

import { CallAsr } from '../doubao/stream-asr.mjs'
import { synthesize } from '../doubao/stream-tts.mjs'

const ROUTE_PREFIX = '/voice-api'
const MAX_BODY_BYTES = 1 << 20

/**
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean} whether the peer is the loopback interface.
 */
function isLoopback(req) {
  const address = req.socket.remoteAddress ?? ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 */
function json(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<Buffer>}
 */
async function readBody(req) {
  /** @type {Buffer[]} */
  const parts = []
  let size = 0
  for await (const chunk of req) {
    const buffer = /** @type {Buffer} */ (chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new Error('request body too large')
    parts.push(buffer)
  }
  return Buffer.concat(parts)
}

// 日志只收阶段和指标。转写、助手正文、工具参数和音频均不进诊断缓冲区。
const METRICS = ['ms', 'chars', 'bytes', 'turn', 'step', 'status', 'index', 'audioMs', 'firstAudioMs', 'rate']
export function createCallService(options) {
  const { credentials, createAsr = config => new CallAsr(config), tts = synthesize } = options
  const diagnostics = []
  let live = null

  function trace(event, fields = {}) {
    const entry = { at: new Date().toISOString(), event, call: live?.id.slice(0, 8) }
    for (const key of METRICS) if (Number.isFinite(fields[key])) entry[key] = fields[key]
    diagnostics.push(entry)
    if (diagnostics.length > 150) diagnostics.shift()
    options.log?.(JSON.stringify(entry))
  }

  function send(call, event) {
    if (live === call && !call.stream?.destroyed) call.stream?.write(`data: ${JSON.stringify(event)}\n\n`)
  }

  function close(call) {
    if (call !== live || !call) return
    trace('call-end', { bytes: call.asr.bytes, ms: Date.now() - call.started })
    live = null
    clearTimeout(call.timeout)
    call.speech?.abort()
    call.panel?.close()
    call.asr.close()
    call.stream?.end()
  }

  function panelAction(call, action) {
    if (live !== call) return
    // 挂断不能依赖页面收到事件后再发 HTTP，切页或渲染进程卡顿时也要直接停掉上游。
    if (action === 'unavailable') {
      trace('panel-unavailable')
      send(call, { type: 'error', message: '桌面通话窗已断开，语音已停止' })
      return close(call)
    }
    send(call, { type: 'panel', action })
    if (action === 'hangup') {
      trace('panel-hangup')
      close(call)
    }
  }

  // 一次操作可能要多次调用模型和工具。只读最终步骤的可见文字，绝不读推理或工具结果。
  function onSessionEvent(sessionId, { type, data }) {
    const call = live
    if (!call || call.sessionId !== sessionId) return
    switch (type) {
      case 'turn/start':
      case 'step/start':
        call.answer = ''
        call.turn = data.turn
        call.state = 'thinking'
        trace(type, data)
        send(call, { type: 'working', turn: data.turn, step: data.step })
        break
      case 'tool/call':
        // 仅记录是否走了标准 CUA 工具。PTC 通过代码桥执行，不能从工具名确认。
        trace(data.name === 'cua_run_code' ? 'tool/call-cua' : type, data)
        break
      case 'tool/result':
        trace(data.message?.isError ? 'tool/result-error' : type, data)
        break
      case 'assistant/message':
        call.turn = data.turn
        call.answer = data.interrupted ? '' : data.message.content
          .filter(part => part.type === 'text').map(part => part.text).join('\n').trim()
        trace('assistant/message', { turn: data.turn, step: data.step, chars: call.answer.length })
        break
      case 'turn/end': {
        const reason = data.reason.kind
        const text = reason === 'completed' && call.turn === data.turn ? call.answer : ''
        trace('turn/end-' + reason, { turn: data.turn, chars: text.length })
        call.answer = ''
        call.state = 'listening'
        send(call, { type: 'result', turn: data.turn, reason, text })
        break
      }
    }
  }

  async function open(req, res) {
    const { sessionId, title } = JSON.parse((await readBody(req)).toString() || '{}')
    if (typeof sessionId !== 'string' || !sessionId.trim()) return json(res, 400, { error: 'missing-session' })
    const config = await credentials()
    if (live) return json(res, 409, { error: 'busy', hint: '已有通话，请先挂断' })
    if (!config) return json(res, 503, { error: 'credentials-missing', hint: '请在侧栏「语音设置」中配置豆包 ASR 和 TTS 密钥' })
    const call = { id: randomUUID(), sessionId, started: Date.now(), state: 'listening', answer: '', config }
    call.asr = createAsr({
      url: config.asrUrl, apiKey: config.asrKey, resourceId: config.asrResourceId,
      onError(error) {
        if (live !== call) return
        trace('asr-error', { status: Number(error.message.match(/\d+/)?.[0] ?? NaN) })
        send(call, { type: 'error', message: error.message })
        close(call)
      },
      onTranscript(event) {
        if (call !== live) return
        if (event.definite || !call.partial) trace(event.definite ? 'asr-final' : 'asr-first', {
          chars: event.text.length, ms: event.at,
        })
        call.partial = !event.definite
        send(call, event)
      },
    })
    live = call
    trace('call-start')
    res.once('close', () => { if (!res.writableEnded) close(call) })
    try {
      // 旧配置即使保存过 floating=false，也不能在没有桌面挂断入口时开始计费。
      call.panel = options.openPanel(action => {
        if (call !== live) return
        panelAction(call, action)
        // ASR 握手期间还没有 SSE，直接答复开麦请求，以免等到网络超时或误报密钥错误。
        if (res.writableEnded || res.destroyed) return
        if (action === 'hangup') json(res, 409, { error: 'hangup' })
        if (action === 'unavailable') json(res, 503, { error: 'panel-unavailable', hint: '桌面通话窗已断开，语音已停止' })
      }, trace)
      await call.panel.ready
      if (live !== call || res.destroyed) throw new Error('call closed')
      call.panel.update({ seq: 0, title, state: '连接中', caption: '正在连接语音服务…' })
    } catch {
      if (live === call) panelAction(call, 'unavailable')
      if (res.destroyed || res.writableEnded) return
      return json(res, 503, { error: 'panel-unavailable', hint: '无法显示桌面通话窗，请在 macOS 上重试' })
    }
    try {
      await call.asr.open()
      if (res.destroyed || call !== live) throw new Error('连接已关闭')
      trace('asr-open', { ms: Date.now() - call.started })
      // 开麦中途关闭窗口时客户端可能来不及订阅 SSE，不能一直占用单通话名额。
      call.timeout = setTimeout(() => close(call), 15000)
      json(res, 200, { id: call.id, sampleRate: 16000, floating: true })
    } catch {
      if (res.destroyed || res.writableEnded) return close(call)
      trace('asr-open-failed')
      close(call)
      json(res, 502, { error: 'asr-open-failed', hint: '豆包 ASR 建连失败，请检查网络和凭据' })
    }
  }

  async function say(req, res) {
    const payload = JSON.parse((await readBody(req)).toString() || '{}')
    const call = live
    if (!call || payload.callId !== call.id) return json(res, 404, { error: 'no-such-call' })
    const text = String(payload.text ?? '').trim()
    if (!text || text.length > 400) return json(res, 400, { error: 'invalid-text' })
    call.speech?.abort()
    const controller = new AbortController()
    call.speech = controller
    call.state = 'speaking'
    res.once('close', () => controller.abort())
    const start = Date.now()
    trace('tts-request', { chars: text.length })
    const config = call.config
    try {
      const result = await tts({
        url: config.ttsUrl, apiKey: config.ttsKey, speed: config.speed, resourceId: config.ttsResourceId,
        speaker: config.speaker, text, signal: controller.signal,
        onAudio: payload.stream ? pcm => {
          if (controller.signal.aborted) return
          if (!res.headersSent) {
            trace('tts-first', { ms: Date.now() - start })
            res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' })
          }
          res.write(pcm)
        } : undefined,
      })
      trace('tts-ok', { ms: Date.now() - start, audioMs: result.audioMs, firstAudioMs: result.firstAudioMs })
      if (!payload.stream) res.writeHead(200, { 'content-type': 'audio/wav' })
      res.end(payload.stream ? undefined : result.wav)
    } catch (error) {
      trace(controller.signal.aborted ? 'tts-stop' : 'tts-error', { status: Number(error.message.match(/\d+/)?.[0] ?? NaN) })
      if (!res.headersSent) json(res, 502, { error: 'tts-failed' })
      else res.destroy()
    } finally {
      if (call.speech === controller) {
        call.speech = null
        if (call.state === 'speaking') call.state = 'listening'
      }
    }
  }

  async function handle(req, res, peer) {
    // 回环地址只限制网络来源。还要限制浏览器来源，避免普通网页借本地服务触发语音请求。
    if (peer?.principal && peer.principal.kind !== 'owner') return json(res, 403, { error: 'owner-only' })
    const origin = req.headers.origin
    if (!isLoopback(req) || (origin && origin !== 'dsh-app://app' && origin !== options.origin?.())) {
      return json(res, 403, { error: 'forbidden' })
    }
    if (origin) {
      res.setHeader('access-control-allow-origin', origin)
      res.setHeader('access-control-allow-headers', 'content-type')
      res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS')
      res.setHeader('vary', 'origin')
    }
    if (req.method === 'OPTIONS') return res.writeHead(204).end()
    try {
      const path = new URL(req.url, 'http://localhost').pathname.slice(ROUTE_PREFIX.length)
      const post = req.method === 'POST'
      if (path === '/health') return json(res, 200, { ok: true, panelRequired: true, calls: live ? 1 : 0, configured: !!(await credentials()) })
      if (path === '/settings') {
        // 只接受由 DSH 认证的本机 owner。客户端不提供任意 URL 或凭据记录名。
        if (peer?.principal?.kind !== 'owner') return json(res, 403, { error: 'owner-only' })
        if (req.method === 'GET') return json(res, 200, (await options.settings.read()).view)
        if (!post || !req.headers['content-type']?.startsWith('application/json')) return json(res, 400, { error: 'json-only' })
        try {
          const view = await options.settings.save(JSON.parse((await readBody(req)).toString()))
          trace('settings-saved')
          return json(res, 200, view)
        } catch (error) {
          trace('settings-error')
          return json(res, error instanceof RangeError ? 400 : 500, { error: 'save-failed' })
        }
      }
      if (path === '/diag') {
        if (!post) return json(res, 200, { entries: diagnostics })
        const data = JSON.parse((await readBody(req)).toString())
        if (/^[a-z][a-z0-9-]{1,40}$/.test(data.event) && (!data.callId || live?.id === data.callId)) trace(data.event, data)
        return res.writeHead(204).end()
      }
      if (path === '/call' && post) return await open(req, res)
      if (path === '/say' && post) return await say(req, res)
      const call = live
      if (call && path === `/call/${call.id}/events` && req.method === 'GET') {
        if (call.stream) return json(res, 409, { error: 'already-subscribed' })
        clearTimeout(call.timeout)
        call.stream = res
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
        res.write(': connected\n\n')
        res.once('close', () => close(call))
        trace('sse-open')
        return
      }
      if (call && post && path === `/call/${call.id}/panel`) {
        call.panel?.update(JSON.parse((await readBody(req)).toString()))
        return res.writeHead(204).end()
      }
      if (call && post && path === `/call/${call.id}/audio`) {
        const pcm = await readBody(req)
        if (call !== live) return json(res, 410, { error: 'call-ended' })
        if (!call.asr.bytes) trace('audio-first', { bytes: pcm.length })
        call.asr.push(pcm)
        return res.writeHead(204).end()
      }
      if (call && post && path === `/call/${call.id}/end`) {
        close(call)
        return json(res, 200, { ok: true })
      }
      json(res, 404, { error: 'not-found' })
    } catch {
      trace('http-error')
      if (!res.headersSent) json(res, 500, { error: 'call-request-failed' })
      else res.destroy()
    }
  }
  return { handle, onSessionEvent, dispose: () => close(live), state: () => live?.state ?? 'idle', prefix: ROUTE_PREFIX }
}
