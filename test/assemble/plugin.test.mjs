/**
 * Composition test: load the Host half into the real Cordis runtime that ships
 * with the installed Harness, with a stand-in for the tool registry.
 *
 * Run it through the Harness runtime (it resolves `@deepseek-ai/cordis` from the
 * installation, which lives inside app.asar):
 *   node scripts/run-harness.mjs --test test/assemble/plugin.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const install = process.env.DSH_INSTALL_DIR
if (!install) {
  throw new Error('DSH_INSTALL_DIR is unset — run this file via `npm run test:assemble`')
}

const requireFromInstall = createRequire(`${install}/package.json`)
const { Context, Service } = await import(pathToFileURL(requireFromInstall.resolve('@deepseek-ai/cordis')).href)
const plugin = await import('../../index.js')

const STATE_PENDING = 0
const STATE_ACTIVE = 2

/** The smallest `ctx.tools` that honours the registry contract this plugin uses. */
class FakeTools extends Service {
  constructor(ctx) {
    super(ctx, 'tools')
    this.definitions = new Map()
    this.disposals = 0
  }

  register(definition) {
    this.definitions.set(definition.name, definition)
    return () => {
      this.definitions.delete(definition.name)
      this.disposals += 1
    }
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

/**
 * Wait for a fiber to reach ACTIVE. Never awaits a pending Fiber directly: a
 * plugin without its injection stays pending forever, which would hang the run.
 */
async function waitActive(fiber) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (fiber.state === STATE_ACTIVE) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`plugin fiber did not activate (state ${fiber.state})`)
}

test('the plugin exports the Cordis contract', () => {
  assert.equal(plugin.name, 'dsh-voice')
  assert.deepEqual(plugin.inject, ['tools'])
  assert.equal(typeof plugin.apply, 'function')
})

test('activation waits for the tools service, then registers voice_status', async () => {
  const root = new Context()
  const fiber = root.plugin(plugin)

  await tick()
  assert.equal(root.tools, undefined, 'the tool registry is not composed yet')
  assert.equal(fiber.state, STATE_PENDING, 'a missing injection must leave the plugin pending, not failed')

  await root.plugin(FakeTools)
  await waitActive(fiber)

  assert.equal(root.tools.definitions.has('voice_status'), true)
  assert.equal(root.tools.definitions.size, 1)

  await root.fiber.dispose()
})

test('the registered definition is executable and renders model-facing text', async () => {
  const root = new Context()
  await root.plugin(FakeTools)
  await waitActive(root.plugin(plugin))

  const tool = root.tools.definitions.get('voice_status')
  const value = await tool.execute({}, { signal: new AbortController().signal })
  assert.equal(value.ok, true)
  assert.equal(value.callState, 'idle')
  assert.equal(value.version, createRequire(import.meta.url)('../../package.json').version)

  const content = tool.output.render({}, value)
  assert.equal(content[0].type, 'text')
  assert.equal(content[0].text.includes('dsh-voice'), true)

  await root.fiber.dispose()
})

test('the Loader row config reaches the tool', async () => {
  const root = new Context()
  await root.plugin(FakeTools)
  await waitActive(root.plugin(plugin, {
    credentialsEnv: 'MY_VOICE_TOKEN',
    upstream: 'wss://voice.test/realtime',
  }))

  const tool = root.tools.definitions.get('voice_status')
  const value = await tool.execute({}, {})
  assert.equal(value.credentialsEnv, 'MY_VOICE_TOKEN')
  assert.equal(value.upstream, 'wss://voice.test/realtime')

  await root.fiber.dispose()
})

test('unloading the plugin removes its tool registration', async () => {
  const root = new Context()
  await root.plugin(FakeTools)
  const tools = root.tools
  await waitActive(root.plugin(plugin))
  assert.equal(tools.definitions.size, 1)

  await root.fiber.dispose()
  assert.equal(tools.definitions.size, 0, 'the effect must unwind on dispose')
  assert.equal(tools.disposals, 1, 'the registry disposer must run exactly once')
})

test('在临时 DSH 凭据库保存独立密钥，不触碰用户配置或在响应中回显', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { voiceSettings } = await import('../../src/settings.mjs')
  const { LocalCredentialProvider } = await import(pathToFileURL(requireFromInstall.resolve('@deepseek-ai/dsh-credentials-local')).href)
  const dir = mkdtempSync(join(tmpdir(), 'dsh-voice-'))
  const root = new Context()
  t.after(async () => {
    await root.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  await root.plugin(LocalCredentialProvider, { path: join(dir, 'dummy.yaml'), dshHome: dir, watch: false })
  const settings = voiceSettings(() => root.get('credentials'), {})
  const input = { shared: false, floating: true, asrKey: 'fixture-asr', ttsKey: 'fixture-tts', speaker: 'sample_voice', speed: 5 }
  const view = await settings.save(input)
  assert.equal(view.ready, true)
  assert.doesNotMatch(JSON.stringify(view), /fixture-/)
  const active = await settings.read()
  assert.equal(active.config.asrKey, input.asrKey)
  assert.equal(active.config.ttsKey, input.ttsKey)
  await settings.save({ ...input, shared: true, asrKey: '', ttsKey: '' })
  assert.equal((await settings.read()).config.ttsKey, input.asrKey)
  await settings.save({ ...input, asrKey: '', ttsKey: '', removeAsr: true, removeTts: true })
  assert.equal((await settings.read()).config, null)
})
