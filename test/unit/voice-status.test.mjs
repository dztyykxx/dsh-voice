import test from 'node:test'
import assert from 'node:assert/strict'

import { createVoiceStatusTool } from '../../src/tools/voice-status.mjs'
import { INITIAL_STATE } from '../../src/call-machine.mjs'

const pkg = { version: '0.1.0' }

const build = (overrides = {}) => createVoiceStatusTool({
  pkg,
  config: { credentialsEnv: 'DOUBAO_VOICE_CREDENTIALS', upstream: 'wss://example.test/dialogue' },
  env: {},
  getState: () => INITIAL_STATE,
  ...overrides,
})

test('the tool declares the contract the registry expects', () => {
  const tool = build()
  assert.equal(tool.name, 'voice_status')
  assert.equal(typeof tool.description, 'string')
  assert.ok(tool.description.length > 20, 'description is what the model reads; keep it explanatory')
  assert.equal(tool.parameters.type, 'object')
  assert.deepEqual(tool.parameters.required, [])
  assert.equal(tool.parameters.additionalProperties, false)
  assert.equal(tool.output.schema.type, 'object')
  assert.equal(typeof tool.output.render, 'function')
  assert.equal(typeof tool.execute, 'function')
})

test('execute reports wiring, not secrets', async () => {
  const env = { DOUBAO_VOICE_CREDENTIALS: 'super-secret-token' }
  const value = await build({ env }).execute({}, {})

  assert.equal(value.ok, true)
  assert.equal(value.version, '0.1.0')
  assert.equal(value.callState, 'idle')
  assert.equal(value.upstream, 'wss://example.test/dialogue')
  assert.equal(value.credentialsEnv, 'DOUBAO_VOICE_CREDENTIALS')
  assert.equal(value.credentialsConfigured, true)
  assert.ok(Array.isArray(value.notes))

  const serialized = JSON.stringify(value)
  assert.equal(serialized.includes('super-secret-token'), false, 'credentials must never reach the model')
  for (const key of build().output.schema.required) assert.ok(key in value, `missing output field ${key}`)
})

test('a missing credential is a note, not a failure', async () => {
  const value = await build({ env: {} }).execute({}, {})
  assert.equal(value.ok, true)
  assert.equal(value.credentialsConfigured, false)
  assert.equal(value.notes.some((note) => note.includes('DOUBAO_VOICE_CREDENTIALS')), true)
})

test('render produces model-facing text with the same facts', async () => {
  const tool = build({ env: {} })
  const value = await tool.execute({}, {})
  const content = tool.output.render({}, value)
  assert.equal(Array.isArray(content), true)
  assert.equal(content.length, 1)
  assert.equal(content[0].type, 'text')
  assert.equal(content[0].text.includes('dsh-voice 0.1.0'), true)
  assert.equal(content[0].text.includes('missing'), true)
})

test('the call state comes from the live machine, not a constant', async () => {
  const value = await build({ getState: () => 'speaking' }).execute({}, {})
  assert.equal(value.callState, 'speaking')
})
