/**
 * Credential loading for the Host half.
 *
 * The Host process starts without the developer's shell, so the call path
 * depends on `.env`: this pins the two behaviours that matter — an exported
 * environment variable wins over the file, and an absent key reports `null`
 * instead of throwing.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { loadDotEnv, callCredentials } from '../../src/env.mjs'

const SAMPLE = `
# comment
DOUBAO_API_KEY=from-file
DOUBAO_SPEAKER="zh_female_x"
EMPTY=
not a pair
`

test('loadDotEnv parses pairs and ignores noise', () => {
  const env = {}
  const added = loadDotEnv('/dev/null', env, () => SAMPLE)
  assert.equal(env.DOUBAO_API_KEY, 'from-file')
  assert.equal(env.DOUBAO_SPEAKER, 'zh_female_x', 'quotes are stripped')
  assert.equal(env.EMPTY, '')
  assert.deepEqual(Object.keys(added).sort(), ['DOUBAO_API_KEY', 'DOUBAO_SPEAKER', 'EMPTY'].sort())
})

test('loadDotEnv never overrides an exported variable', () => {
  const env = { DOUBAO_API_KEY: 'from-shell' }
  loadDotEnv('/dev/null', env, () => SAMPLE)
  assert.equal(env.DOUBAO_API_KEY, 'from-shell')
})

test('loadDotEnv tolerates a missing file', () => {
  const env = {}
  assert.deepEqual(loadDotEnv('/nope/.env', env, () => { throw new Error('ENOENT') }), {})
  assert.deepEqual(env, {})
})

test('callCredentials returns null without an API key', () => {
  assert.equal(callCredentials({}), null)
  assert.equal(callCredentials({ DOUBAO_API_KEY: '   ' }), null)
})

test('callCredentials fills documented defaults', () => {
  const credentials = callCredentials({ DOUBAO_API_KEY: 'k' })
  assert.equal(credentials.apiKey, 'k')
  assert.match(credentials.asrUrl, /bigmodel_async$/)
  assert.match(credentials.ttsUrl, /bidirection$/)
  assert.equal(credentials.asrResourceId, 'volc.seedasr.sauc.duration')
  assert.equal(credentials.ttsResourceId, 'seed-tts-2.0')
  assert.equal(typeof credentials.speaker, 'string')
})

test('callCredentials prefers explicit overrides', () => {
  const credentials = callCredentials({
    DOUBAO_API_KEY: 'k',
    DOUBAO_ASR_URL: 'wss://example.test/asr',
    DOUBAO_TTS_RESOURCE_ID: 'custom',
  })
  assert.equal(credentials.asrUrl, 'wss://example.test/asr')
  assert.equal(credentials.ttsResourceId, 'custom')
})
