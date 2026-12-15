import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { voiceSettings } from '../../src/settings.mjs'
import { createCallService } from '../../src/call/service.mjs'

test('设置限制为本机 owner，密钥不返回、不进日志，ASR/TTS 使用各自密钥', async t => {
  let record, owner = false, recognition, speech
  const store = { readRecord: async () => record, modifyRecord: async (_, fn) => { record = await fn(record) } }
  const settings = voiceSettings(() => store, {})
  const service = createCallService({
    settings, credentials: async () => (await settings.read()).config,
    openPanel: () => ({ ready: Promise.resolve(), update() {}, close() {} }),
    createAsr(options) { recognition = options; return { open() {}, close() {} } },
    tts: async options => { speech = options; return { wav: Buffer.from('wav') } },
  })
  const server = createServer((req, res) => service.handle(req, res, owner ? { principal: { kind: 'owner' } } : undefined))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { service.dispose(); server.closeAllConnections(); server.close() })
  const request = (path, body) => fetch('http://127.0.0.1:' + server.address().port + '/voice-api/' + path, body ?
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {})
  const form = { shared: false, asrKey: 'dummy-asr', ttsKey: 'dummy-tts', speed: 10, speaker: 'example_voice', floating: false }
  assert.equal((await request('settings', form)).status, 403)
  owner = true
  assert.equal((await request('settings', { ...form, speed: 500 })).status, 400)
  assert.equal(record, undefined)
  const view = await (await request('settings', form)).json()
  assert.ok(view.ready)
  assert.equal('floating' in record.payload, false)
  const { id } = await (await request('call', { sessionId: 'demo' })).json()
  await request('say', { callId: id, text: '只作验证' })
  assert.equal(recognition.apiKey, form.asrKey)
  assert.equal(speech.apiKey, form.ttsKey)
  assert.equal(speech.speed, 10)
  assert.equal(speech.speaker, form.speaker)
  const output = JSON.stringify(view) + await (await request('settings')).text() + await (await request('diag')).text()
  assert.doesNotMatch(output, /dummy-|只作验证/)
})

test('旧的共用环境变量仍可用，两个独立变量也能分别配置', async () => {
  const env = { DOUBAO_API_KEY: 'demo' }
  const api = voiceSettings(() => undefined, env)
  assert.equal((await api.read()).config.ttsKey, 'demo')
  env.DOUBAO_ASR_API_KEY = 'asr'
  env.DOUBAO_TTS_API_KEY = 'tts'
  const { config } = await api.read()
  assert.equal(config.asrKey, 'asr')
  assert.equal(config.ttsKey, 'tts')
})
