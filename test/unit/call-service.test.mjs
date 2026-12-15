import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createCallService } from '../../src/call/service.mjs'
import { CallAsr } from '../../src/doubao/stream-asr.mjs'
import { encodeAsrFrame, MessageType, Flags, Serialization } from '../../src/doubao/protocol.mjs'

test('重复终稿只提交一次，时间不同的相同指令保留，混合帧不漏句', () => {
  const observed = []
  const asr = new CallAsr({ onTranscript: e => observed.push([e.text, e.definite]) })
  function frame(utterances) {
    asr.onFrame(encodeAsrFrame({
      messageType: MessageType.FullServer, flags: Flags.PositiveSequence, serialization: Serialization.Json,
      payload: Buffer.from(JSON.stringify({ result: { utterances } })),
    }))
  }
  const first = { text: '下一页', end_time: 870, definite: true }
  frame([{ ...first, definite: false }])
  frame([first])
  frame([first, { ...first, text: '下一', definite: false, end_time: 1670 }])
  frame([{ ...first, end_time: 1860 }])
  assert.deepEqual(observed, [['下一页', false], ['下一页', true], ['下一', false], ['下一页', true]])
})

// HTTP、SSE 和会话事件处理用真实服务，外部账号与麦克风全部替换成离线夹具。
async function transport(t, overrides = {}) {
  let asr
  const lifecycle = []
  let action
  const service = createCallService({
    credentials: () => ({ apiKey: 'secret', floating: false }),
    openPanel(onAction) {
      action = onAction
      lifecycle.push('panel')
      return { ready: Promise.resolve(), update() {}, close() { lifecycle.push('panel-close') } }
    },
    createAsr: options => {
      asr = options
      return { open() { lifecycle.push('asr') }, close() { lifecycle.push('asr-close') }, push() {}, bytes: 0 }
    },
    tts: async options => {
      options.onAudio(Buffer.from([1, 2]))
      options.onAudio(Buffer.from([3, 4]))
      return { audioMs: 10, firstAudioMs: 2 }
    },
    ...overrides,
  })
  const server = createServer(service.handle)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    service.dispose()
    server.closeAllConnections()
    server.close()
  })
  const get = (path, init) => fetch('http://127.0.0.1:' + server.address().port + '/voice-api' + path, init)
  const post = (path, data) => get(path, { method: 'POST', body: JSON.stringify(data) })
  return { service, lifecycle, get, post, action: type => action(type), transcript: e => asr.onTranscript(e) }
}

async function fixture(t) {
  const { service, get, post, transcript } = await transport(t)
  const { id } = await (await post('/call', { sessionId: 'A' })).json()
  const reader = (await get('/call/' + id + '/events')).body.pipeThrough(new TextDecoderStream()).getReader()
  let output = ''
  // 用同一条流上的标记确认之前的事件已经全部读到，避免靠 sleep 判断“没有收到消息”。
  async function drain() {
    transcript({ type: 'transcript', text: '分隔符', definite: true })
    while (!output.includes('分隔符')) output += (await reader.read()).value
    const events = output.split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)))
    output = ''
    return events.slice(0, -1)
  }
  const emit = (type, data = {}, sessionId = 'A') => service.onSessionEvent(sessionId, { type, data: { turn: 1, ...data } })
  const answer = (text, sessionId) => emit('assistant/message', {
    message: { content: [{ type: 'reasoning', text: '隐私' }, { type: 'text', text }] },
  }, sessionId)
  return { get, post, id, drain, emit, answer }
}

test('浮窗启动失败不连接 ASR，并释放通话名额', async t => {
  const { post, lifecycle, service } = await transport(t, {
    openPanel: () => ({ ready: Promise.reject(new Error('failed')), close() {} }),
  })
  const response = await post('/call', { sessionId: 'A' })
  assert.equal(response.status, 503)
  assert.equal((await response.json()).error, 'panel-unavailable')
  assert.equal(lifecycle.includes('asr'), false)
  assert.equal(service.state(), 'idle')
})

test('ASR 握手期间挂断无需等待握手完成，也不误报凭据错误', { timeout: 3000 }, async t => {
  const started = Promise.withResolvers()
  const handshake = Promise.withResolvers()
  const { post, service, action } = await transport(t, {
    createAsr: () => ({ open() { started.resolve(); return handshake.promise }, close() {} }),
  })
  const response = post('/call', { sessionId: 'A' })
  await started.promise
  action('hangup')
  assert.equal((await (await response).json()).error, 'hangup')
  assert.equal(service.state(), 'idle')
  handshake.resolve()
})

for (const reason of ['hangup', 'unavailable']) {
  test('浮窗 ' + reason + ' 时 Host 主动关闭 ASR、打断 TTS，无需客户端回执', { timeout: 3000 }, async t => {
    const started = Promise.withResolvers()
    const { service, lifecycle, get, post, action } = await transport(t, {
      tts({ signal }) {
        started.resolve()
        return new Promise((_, reject) => signal.addEventListener('abort', () => {
          lifecycle.push('tts-abort')
          reject(new Error('aborted'))
        }))
      },
    })
    const { id } = await (await post('/call', { sessionId: 'A' })).json()
    assert.deepEqual(lifecycle, ['panel', 'asr'])
    const stream = await get('/call/' + id + '/events')
    const speaking = post('/say', { callId: id, text: '模拟朗读' })
    await started.promise
    action(reason)
    assert.equal(service.state(), 'idle')
    assert.deepEqual(lifecycle.slice(2), ['tts-abort', 'panel-close', 'asr-close'])
    assert.match(await stream.text(), reason === 'hangup' ? /"action":"hangup"/ : /"type":"error"/)
    await speaking
    assert.equal((await post('/call', { sessionId: 'B' })).status, 200)
  })
}

test('只播本会话最后一步的可见文字，取消不朗读，日志不含正文和工具参数', { timeout: 3000 }, async t => {
  const { emit, answer, drain, get } = await fixture(t)
  emit('turn/start')
  answer('先去看看')
  emit('tool/call', { arguments: '私密参数' })
  emit('step/start', { step: 2 })
  answer('别的会话', 'B')
  emit('turn/end', { reason: { kind: 'completed' } }, 'B')
  answer('最终结果')
  emit('turn/end', { reason: { kind: 'completed' } })
  assert.deepEqual((await drain()).filter(e => e.type === 'result'), [
    { type: 'result', turn: 1, text: '最终结果', reason: 'completed' },
  ])
  answer('未完成')
  emit('turn/end', { reason: { kind: 'aborted' } })
  assert.equal((await drain())[0].text, '')
  const log = await (await get('/diag')).text()
  assert.match(log, /tool\/call/)
  assert.doesNotMatch(log, /分隔符|私密参数|最终结果|隐私|secret/)
})

test('限制通话并发和来源，音频只能归属活动通话，挂断后释放名额', { timeout: 3000 }, async t => {
  const { get, post, id } = await fixture(t)
  assert.equal((await post('/call', { sessionId: 'B' })).status, 409)
  assert.equal((await get('/diag', { headers: { origin: 'https://example.org' } })).status, 403)
  assert.equal((await post('/say', { callId: 'wrong', text: 'test' })).status, 404)
  const response = await post('/say', { callId: id, text: 'test', stream: true })
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [1, 2, 3, 4])
  await post('/call/' + id + '/end', {})
  assert.equal((await post('/call', { sessionId: 'B' })).status, 200)
})
