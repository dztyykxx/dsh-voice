import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate as tick } from 'node:timers/promises'

const source = readFileSync(new URL('../../client.js', import.meta.url), 'utf8')

// 在隔离的对象里运行原始客户端，所有依赖都在本文件替换，不打开麦克风或调用 DSH。
function fixture({ panelRequired = true } = {}) {
  const pending = new Map()
  let update
  const actions = []
  const playback = []
  const slots = {}
  const panel = []
  const lifecycle = []
  const listeners = new Set()
  const subscribe = fn => { listeners.add(fn); return () => listeners.delete(fn) }
  const byId = { A: { title: '测试对话' } }
  const state = { running: false, subagent: null }
  const session = {
    subscribe,
    getSnapshot: () => state,
    prompt: async (content, mode) => { actions.push([mode, content[0].text]); return { ok: true } },
    cancel: async () => { actions.push(['cancel']); return { ok: true } },
  }
  let registered, events, cleanup, binding = { session }
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useSyncExternalStore: (_, snapshot) => snapshot(),
    useState: initial => [initial, () => {}],
    useEffect() {},
  }
  class AudioContext {
    sampleRate = 48000
    currentTime = 0
    async resume() {}
    async close() {}
    createGain() { return { gain: {}, connect() {}, disconnect() {} } }
    createMediaStreamSource() { return { connect() {} } }
    createScriptProcessor() { return this.createGain() }
    createBuffer(_, count, rate) {
      const samples = new Float32Array(count)
      return { duration: count / rate, getChannelData: () => samples }
    }
    createBufferSource() {
      return { start(when) { playback.push([when, ...this.buffer.getChannelData()]) },
        stop() { playback.push('stop') }, connect() {} }
    }
  }
  const sandbox = {
    __ModuleLoader__: { load(value) { registered = value } },
    AudioContext,
    navigator: { mediaDevices: { getUserMedia: async () => ({
      getTracks: () => [{ stop: () => lifecycle.push('mic-stop') }], getAudioTracks: () => [{}],
    }) } },
  }
  const fetch = async (path, options) => {
    if (path.endsWith('/health')) return Response.json({ ok: true, panelRequired })
    if (path.endsWith('/call')) {
      lifecycle.push('call')
      assert.equal(JSON.parse(options.body).sessionId, 'A')
      return Response.json({ id: 'test-id', floating: true })
    }
    if (path.endsWith('/events')) return new Response(new ReadableStream({
      start(c) { events = c; c.enqueue(new TextEncoder().encode(': connected\n\n')) },
    }))
    if (path.endsWith('/panel')) panel.push(JSON.parse(options.body))
    if (path.endsWith('/say')) {
      // HTTP 刻意从一个采样中间分包，验证客户端不会丢字节。
      return new Response(new ReadableStream({ start(c) {
        for (const bytes of [[0], [64, 0], [192]]) c.enqueue(Uint8Array.from(bytes))
        c.close()
      } }))
    }
    return Response.json({})
  }
  new Function('window', 'globalThis', 'fetch', 'console', source)(
    sandbox, sandbox, fetch, { info() {} })
  assert.equal(registered.id, '@local/dsh-voice')
  const plugin = registered.factory(name => { assert.equal(name, 'react'); return react })
  assert.deepEqual(plugin.inject, ['slots', 'sessions'])
  plugin.apply({
    get: name => name === 'uiWorkspace' ? { openSession: id => lifecycle.push('open-' + id) } : { pendingInteractions: {
      getSnapshot: () => pending, subscribe(fn) { update = fn; return () => { update = null } },
    } },
    slots: {
      inject: (_, run) => run(),
      register({ name }, render) { slots[name] = render },
    },
    sessions: {
      list: { getSnapshot: () => ({ byId }), subscribe },
      retain(id, options) {
        assert.notEqual(options.connection, false)
        lifecycle.push('retain-' + id)
        return { release() { lifecycle.push('release-' + id) } }
      },
      binding: id => id === 'A' ? binding : undefined,
    },
    effect(fn) { cleanup = fn() },
  })
  const phone = (sessionId = 'A') => slots['conversation.input.right']({ sessionId })
  const bar = (sessionId = 'A') => slots['conversation.input.overlay']({ sessionId })
  return {
    actions, state, playback, phone, bar, cleanup, slots, panel, lifecycle, debug: sandbox.__DSH_VOICE__,
    switchPage() {
      // 模拟 React 将旧页面的电话按钮卸载，执行它注册的全部清理函数。
      const effects = []
      react.useEffect = fn => effects.push(fn())
      phone()
      for (const dispose of effects) dispose?.()
      react.useEffect = () => {}
      return phone('B')
    },
    change(title) { byId.A.title = title; listeners.forEach(fn => fn()) },
    approval(on) { if (on) pending.set('A', {}); else pending.delete('A'); update() },
    replace() { binding = { session: { ...session } } },
    async start() {
      phone().props.onClick()
      await tick()
      assert.equal(sandbox.__DSH_VOICE__.summary().state, 'listening')
    },
    emit(value) {
      const bytes = new TextEncoder().encode('data: ' + JSON.stringify(value) + '\n\n')
      events.enqueue(bytes.slice(0, -5))
      events.enqueue(bytes.slice(-5))
    },
    say(text, definite = true) { this.emit({ type: 'transcript', text, definite }) },
  }
}

test('切到 B 后仍向 A 提交和播报，浮窗标题同步，返回和挂断均指向 A', async () => {
  const ui = fixture()
  await ui.start()
  const other = ui.switchPage()
  assert.match(other.props.title, /返回语音对话/)
  assert.equal(ui.bar('B'), null)
  ui.change('新的对话标题')
  assert.equal(ui.panel.at(-1).title, '新的对话标题')
  ui.say('继续操作')
  await tick()
  assert.deepEqual(ui.actions, [['queue', '继续操作']])
  ui.emit({ type: 'result', reason: 'completed', text: '已完成', turn: 1 })
  ui.emit({ type: 'panel', action: 'return' })
  await tick()
  assert.equal(ui.playback.length, 2)
  assert.deepEqual(ui.lifecycle, ['retain-A', 'call', 'open-A'])
  ui.emit({ type: 'panel', action: 'hangup' })
  await tick()
  assert.deepEqual(ui.playback.slice(2), ['stop', 'stop'])
  assert.equal(ui.debug.summary().state, 'idle')
  assert.doesNotMatch(JSON.stringify(ui.debug.log()), /新的对话标题/)
  ui.cleanup()
  assert.deepEqual(ui.lifecycle.slice(3), ['mic-stop', 'release-A'])
})

test('原对话被删除时不等下一句就释放麦克风和会话', async () => {
  const ui = fixture()
  await ui.start()
  ui.switchPage()
  ui.state.removed = true
  ui.change('')
  assert.deepEqual(ui.lifecycle.slice(-2), ['mic-stop', 'release-A'])
  assert.equal(ui.phone('B').props.title, '开始语音通话')
  ui.cleanup()
})

test('旧 Host 不能保证浮窗常驻时，拒绝开始通话', async () => {
  const ui = fixture({ panelRequired: false })
  ui.phone().props.onClick()
  await tick()
  assert.equal(ui.debug.summary().state, 'error')
  assert.deepEqual(ui.lifecycle, ['retain-A', 'release-A'])
  ui.cleanup()
})

test('电话按钮和通话条只服务开麦时的会话，挂断后不再接收旧字幕', async () => {
  const ui = fixture()
  assert.equal(ui.bar(), null)
  await ui.start()
  assert.ok(ui.bar())
  assert.equal(ui.bar('B'), null)
  ui.phone().props.onClick()
  ui.say('迟到的识别')
  await tick()
  assert.deepEqual(ui.actions, [])
  assert.equal(ui.bar(), null)
  ui.cleanup()
})

test('中间稿不执行，终稿空闲时 queue、执行时 steer，独立停词才取消', async () => {
  const ui = fixture()
  await ui.start()
  ui.say('打开', false)
  assert.deepEqual(ui.actions, [])
  ui.say('打开日历')
  await tick()
  ui.state.running = true
  ui.say('只看今天')
  await tick()
  ui.say('停止操作。')
  await tick()
  assert.deepEqual(ui.actions, [['queue', '打开日历'], ['steer', '只看今天'], ['cancel']])
  assert.doesNotMatch(JSON.stringify(ui.debug.log()), /日历|今天/)
  ui.cleanup()
})

test('会话对象被替换后，禁止向新对象发送原来的语音', async () => {
  const ui = fixture()
  await ui.start()
  ui.replace()
  ui.say('打开日历')
  await tick()
  assert.equal(ui.debug.summary().state, 'error')
  assert.deepEqual(ui.actions, [])
  ui.cleanup()
})

test('PCM 分包连续播放，插话只停音频，不取消电脑操作', async () => {
  const ui = fixture()
  await ui.start()
  ui.emit({ type: 'result', reason: 'completed', text: '结果', turn: 1 })
  await tick()
  assert.deepEqual(ui.playback, [[0, 0.5], [1 / 24000, -0.5]])
  ui.say('等等', false)
  await tick()
  assert.deepEqual(ui.playback.slice(2), ['stop', 'stop'])
  assert.deepEqual(ui.actions, [])
  ui.cleanup()
})

test('授权卡片出现时拒绝语音提交，确认结束后恢复', async () => {
  const ui = fixture()
  await ui.start()
  ui.approval(true)
  ui.say('同意')
  await tick()
  assert.deepEqual(ui.actions, [])
  ui.approval(false)
  ui.say('继续查看')
  await tick()
  assert.deepEqual(ui.actions, [['queue', '继续查看']])
  ui.cleanup()
})

test('侧栏面板、桌面字幕、静音、停止和挂断均复用同一通话', async () => {
  const ui = fixture()
  assert.equal(typeof ui.slots['sidebar.panellist'], 'function')
  assert.equal(typeof ui.slots.main, 'function')
  await ui.start()
  ui.say('请打开', false)
  await tick()
  assert.equal(ui.panel.at(-1).caption, '请打开')
  ui.emit({ type: 'panel', action: 'mute' })
  await tick()
  assert.equal(ui.panel.at(-1).muted, true)
  ui.emit({ type: 'panel', action: 'cancel' })
  await tick()
  assert.deepEqual(ui.actions, [['cancel']])
  ui.emit({ type: 'panel', action: 'hangup' })
  await tick()
  assert.equal(ui.debug.summary().state, 'idle')
  ui.cleanup()
})

test('侧栏设置能从共用切换到独立密钥并保存，提交后清空输入', async () => {
  let plugin, render, cursor, state = [], sent
  const sandbox = { __ModuleLoader__: { load(p) { plugin = p } } }
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState(initial) {
      const i = cursor++
      if (!(i in state)) state[i] = initial
      return [state[i], v => { state[i] = typeof v === 'function' ? v(state[i]) : v }]
    },
    useEffect(fn) { if (!state[3]) { state[3] = true; fn() } },
  }
  const fetch = async (url, options) => {
    assert.equal(url, '/voice-api/settings')
    if (options.body) sent = JSON.parse(options.body)
    return Response.json({ mac: true, writable: true, shared: !sent, floating: true, speaker: 'demo', speed: 0, ready: !!sent })
  }
  new Function('window', 'globalThis', 'fetch', 'console', source)(sandbox, sandbox, fetch, { info() {} })
  plugin.factory(() => react).apply({
    slots: { inject: (_, f) => f(), register: (options, f) => { if (options.key === 'dsh-voice-settings') render = f } },
    effect() {},
  })
  function elements() {
    cursor = 0
    const all = []
    function visit(node) {
      if (!node?.type) return
      all.push(node)
      node.children.forEach(visit)
    }
    visit(render())
    return all
  }
  const keys = () => elements().filter(n => n.props?.type === 'password')
  elements()
  await tick()
  assert.equal(keys().length, 1)
  assert.equal(elements().filter(n => n.props?.type === 'checkbox').length, 1)
  elements().find(n => n.props?.type === 'checkbox').props.onChange({ target: { checked: false } })
  assert.equal(keys().length, 2)
  keys().forEach((n, i) => n.props.onChange({ target: { value: 'fixture' + i } }))
  await elements().find(n => n.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.deepEqual([sent.shared, sent.asrKey, sent.ttsKey], [false, 'fixture0', 'fixture1'])
  assert.deepEqual(keys().map(n => n.props.value), ['', ''])
})
