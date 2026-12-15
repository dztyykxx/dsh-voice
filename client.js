/**
 * 通话入口与通话条都由 DSH 的会话槽位挂载。开麦时固定 Session 对象，
 * 后续不读取“当前焦点”，防止用户切换标签后把操作发给另一台 Agent。
 * 链路：麦克风 → Host/豆包 → SSE 终稿 → DSH → SSE 最终回复 → PCM 播放。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-voice',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const TARGET_RATE = 16000
    const CHUNK_MS = 200
    const logs = []
    let base = ''

    function url(path) {
      return base + '/voice-api' + path
    }

    function post(path, data, signal) {
      return fetch(url(path), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(data), signal,
      })
    }

    // 诊断只用固定事件名、短编号和计数；不要把字幕、工具输入或页面 URL 复制进日志。
    function trace(event, metrics = {}) {
      const entry = { at: new Date().toISOString(), event, call: call.id.slice(0, 8), ...metrics }
      logs.push(entry)
      if (logs.length > 150) logs.shift()
      console.info('[dsh-voice]', entry)
      if (call.id) void post('/diag', { ...entry, callId: call.id }).catch(() => {})
    }

    async function openCall(sessionId, title, signal) {
      // 0.3 Desktop 通过同源路径自动携带 Host 身份；仅旧版回退到注入的端口。
      const injected = globalThis.__DSH_VOICE_ORIGIN__?.replace(/\/$/, '')
      for (const candidate of new Set(['', injected])) {
        if (candidate === undefined) continue
        base = candidate
        let health
        try {
          const response = await fetch(url('/health'), { signal: AbortSignal.timeout(3000) })
          trace('host-probe', { status: response.status })
          if (!response.ok) continue
          health = await response.json()
        } catch { continue }
        if (!health?.ok) continue
        // 开发链接可能只热更新页面，旧 Host 允许隐藏浮窗，不能用它做后台通话。
        if (!health.panelRequired) throw new Error('请完全退出并重启 DSH，加载支持常驻通话窗的语音服务')
        const response = await post('/call', { sessionId, title }, signal)
        const body = await response.json()
        if (body.error === 'hangup') return null
        if (!response.ok || !body.id) throw new Error(body.hint || '建连失败 HTTP ' + response.status)
        return body
      }
      throw new Error('无法连接语音 Host，请完全退出并重启 DSH')
    }

    class Call {
      listeners = new Set()
      version = 0
      state = 'idle'
      id = ''
      session = null
      muted = false
      level = 0
      startedAt = 0
      generation = 0
      sources = new Set()

      set(patch) {
        Object.assign(this, patch)
        this.version++
        for (const notify of this.listeners) notify()
        if (!this.id || !this.audioContext) return
        // 电平每秒刷新数十次，只有字幕或控制状态变化时才同步给原生浮窗。
        const snapshot = {
          title: this.title,
          state: this.awaitingUser ? '等待确认' : this.muted ? '已静音' : STATE_LABEL[this.state],
          caption: captionFor(this).replace(/\s+/g, ' ').slice(0, 120),
          muted: this.muted,
        }
        const key = JSON.stringify(snapshot)
        if (key === this.panelSnapshot) return
        this.panelSnapshot = key
        void post('/call/' + this.id + '/panel', { ...snapshot, seq: ++this.panelSeq }).catch(() => {})
      }

      get active() { return this.state !== 'idle' }
      get elapsedSeconds() { return this.startedAt ? Math.floor((Date.now() - this.startedAt) / 1000) : 0 }

      async start(sessionId) {
        if (this.state === 'error') this.stop()
        if (this.active) return
        const generation = ++this.generation
        this.set({ sessionId, state: 'connecting', error: '', said: '', partial: '', reply: '', notice: '' })
        try {
          const session = this.sessions.binding(sessionId)?.session
          if (!session || session.getSnapshot().subagent || session.getSnapshot().removed) throw new Error('请在主对话中开麦')
          this.session = session
          // 主界面只暂存最近浏览的会话。由通话自己持有连接，连续切页也不会丢失原对象。
          this.reference = this.sessions.retain(sessionId, { source: 'dsh-voice' })
          const list = this.sessions.list
          const syncSession = () => {
            if (this.session !== session || !this.currentSession()) return
            const title = list.getSnapshot().byId[sessionId]?.title?.trim() || '未命名对话'
            if (title !== this.title) this.set({ title })
          }
          this.unwatchSession = session.subscribe(syncSession)
          this.unwatchList = list.subscribe(syncSession)
          syncSession()
          if (generation !== this.generation) return
          this.awaitingUser = false
          this.sentChunks = 0
          this.pending = new Int16Array()
          this.inflight = false
          this.admission = Promise.resolve()
          this.input = new AbortController()
          this.commands = 0
          trace('connecting')
          const opened = await openCall(sessionId, this.title, this.input.signal)
          if (!opened) {
            if (generation === this.generation) this.stop()
            return
          }
          const { id } = opened
          // 建连或权限弹窗期间也能挂断，迟到的结果不能复活旧通话。
          if (generation !== this.generation) return void post('/call/' + id + '/end', {}).catch(() => {})
          this.id = id
          this.panelSeq = 0
          this.panelSnapshot = null
          this.startedAt = Date.now()
          await this.openEvents()
          if (generation !== this.generation) return
          await this.openMicrophone(generation)
          if (generation !== this.generation) return
          this.set({ state: session.getSnapshot().running ? 'thinking' : 'listening' })
          trace('mic-ready', { rate: this.audioContext.sampleRate })
          this.observePrompts(sessionId)
        } catch (error) {
          if (generation === this.generation) {
            trace(error.name === 'NotAllowedError' ? 'mic-denied' : this.audioContext ? 'audio-init-failed' :
              this.events ? 'events-or-mic-failed' : 'open-failed')
            this.fail(error.name === 'NotAllowedError' ? '麦克风权限被拒，请检查系统设置' : error.message)
          }
        }
      }

      observePrompts(sessionId) {
        // DSH 的确认卡片由人处理。卡片打开时继续送静音帧，不能把口头回复当作审批。
        const prompts = this.pendingInteractions
        if (!prompts) return
        const update = () => {
          const pending = prompts.getSnapshot().has(sessionId)
          if (pending === this.awaitingUser) return
          this.pending = new Int16Array()
          if (pending) this.stopPlayback()
          this.set({ awaitingUser: pending, partial: '' })
          trace(pending ? 'needs-user' : 'user-resumed')
        }
        this.unwatch = prompts.subscribe(update)
        update()
      }

      async openEvents() {
        // 用与音频相同的 fetch 路径穿过 Desktop 的协议代理。先完成订阅，再允许上传音频。
        const events = new AbortController()
        this.events = events
        const response = await fetch(url('/call/' + this.id + '/events'), { signal: events.signal })
        if (!response.ok || !response.body) throw new Error('事件流连接失败 HTTP ' + response.status)
        trace('events-ready')
        void this.readEvents(response.body, events).catch(() => {
          // SSE 没有重放机制。断开后停麦，避免用户把没有送达的指令误认为已执行。
          if (events === this.events) this.fail('事件流断开，请重试')
        })
      }

      async readEvents(body, events) {
        const reader = body.getReader()
        const decoder = new TextDecoder()
        let pending = ''
        while (this.events === events) {
          const { value, done } = await reader.read()
          if (done) throw new Error('事件流已关闭')
          // 中文字符和 SSE 事件都可能跨 HTTP 分块，先增量解码再按完整事件处理。
          const blocks = (pending + decoder.decode(value, { stream: true })).split('\n\n')
          pending = blocks.pop()
          for (const block of blocks) {
            if (this.events !== events) return
            if (block.startsWith('data: ')) this.receive(JSON.parse(block.slice(6)))
          }
        }
      }

      receive(event) {
        if (event.type === 'panel') {
          if (event.action === 'hangup') return this.stop()
          if (event.action === 'return' && this.currentSession()) {
            this.openSession(this.sessionId)
            return
          }
          if (event.action === 'mute') return this.toggleMute()
          if (event.action === 'cancel' && this.audioContext && this.state !== 'connecting') return void this.cancel()
          return
        }
        if (event.type === 'error') return this.fail(event.message)
        if (event.type === 'transcript') {
          if (this.muted || this.awaitingUser) return
          const text = event.text.trim()
          if (!text) return
          // partial 只更新字幕和停播，不判句、不取消电脑任务。终稿才有资格触发操作。
          if (this.speech) this.stopPlayback()
          if (!event.definite) return this.set({ partial: text })
          const index = ++this.commands
          trace('final', { index, chars: text.length })
          this.set({ partial: '', said: text, reply: '', notice: '' })
          if (/^(停|停下|停止|停止操作|停止任务|取消任务|别操作了)[。！!，,、.？?\s]*$/.test(text)) {
            return void this.cancel()
          }
          // 只串行等待 DSH 的接收回执，不等整轮完成。第二句话才有机会在工具执行中插入。
          const generation = this.generation
          this.admission = this.admission.then(() => {
            if (generation === this.generation) return this.submit(text, index)
          })
        } else if (event.type === 'working') {
          if (this.speech) this.stopPlayback()
          this.set({ state: this.audioContext ? 'thinking' : 'connecting', notice: '' })
          trace('working', { turn: event.turn, step: event.step })
        } else if (event.type === 'result') {
          trace('result-' + event.reason, { turn: event.turn, chars: event.text.length })
          const notice = event.reason === 'aborted' ? '本轮已取消' :
            event.reason !== 'completed' ? '本轮未完成，请查看对话' : event.text ? '' : '本轮无可朗读文本'
          this.set({ state: this.audioContext ? 'listening' : 'connecting', reply: event.text, notice })
          if (event.text && !this.partial && !this.awaitingUser) void this.speak(event.text)
        }
      }

      currentSession() {
        const session = this.sessions.binding(this.sessionId)?.session
        if (!session || session !== this.session || session.getSnapshot().removed) {
          this.fail('原会话已关闭，请重新开麦')
          return null
        }
        return session
      }

      async submit(text, index) {
        if (this.muted || this.awaitingUser) return
        const session = this.currentSession()
        if (!session) return
        const signal = this.input.signal
        const mode = session.getSnapshot().running || this.state === 'thinking' ? 'steer' : 'queue'
        this.set({ state: 'thinking', notice: '' })
        trace('submit-' + mode, { index })
        const start = performance.now()
        try {
          const result = await session.prompt([{ type: 'text', text }], mode, signal)
          if (signal.aborted) return
          if (!result.ok) throw result.error
          trace('accepted', { index, ms: Math.round(performance.now() - start) })
        } catch {
          if (signal.aborted) return
          trace('submit-failed', { index })
          this.set({ state: 'listening', notice: '提交失败，请检查对话后再试' })
        }
      }

      async cancel() {
        this.stopPlayback()
        const session = this.currentSession()
        if (!session) return
        // 取消请求不会撤回已执行的点击，也不会清掉 DSH 已接收的排队任务。
        this.input.abort()
        this.input = new AbortController()
        this.generation++
        this.admission = Promise.resolve()
        const generation = this.generation
        trace('cancel-request')
        this.set({ notice: '已请求停止', state: 'listening', partial: '' })
        try {
          const result = await session.cancel()
          if (generation !== this.generation) return
          if (!result.ok) throw result.error
          trace('cancel-accepted')
        } catch {
          if (generation !== this.generation) return
          trace('cancel-failed')
          this.set({ notice: '停止失败，请在 DSH 中确认' })
        }
      }

      /** 采集采用设备原生采样率，降低回声，避免把麦克风直接接到扬声器。 */
      async openMicrophone(generation) {
        const media = globalThis.navigator?.mediaDevices
        if (!media?.getUserMedia) throw new Error('这个页面拿不到麦克风（不是安全上下文）')
        const stream = await media.getUserMedia({
          audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        })
        if (generation !== this.generation) {
          stream.getTracks().forEach(track => track.stop())
          return
        }
        this.stream = stream
        const track = stream.getAudioTracks()[0]
        track.onended = () => { if (this.stream === stream) this.fail('麦克风已断开') }

        const context = new (globalThis.AudioContext ?? globalThis.webkitAudioContext)()
        this.audioContext = context
        await context.resume()
        if (generation !== this.generation) return

        const source = context.createMediaStreamSource(stream)
        const processor = context.createScriptProcessor(2048, 1, 1)
        this.processor = processor
        processor.onaudioprocess = (event) => this.onAudio(event.inputBuffer.getChannelData(0))
        // ScriptProcessor 只有连到 destination 才会回调；直连麦克风会啸叫，
        // 所以中间串一个 0 增益的 GainNode 当哑终端。
        const sink = context.createGain()
        sink.gain.value = 0
        source.connect(processor)
        processor.connect(sink)
        sink.connect(context.destination)
        this.sink = sink
      }

      /** 每个音频块：算电平（仅驱动波形）→ 降采样 → 攒够一包就上传。 */
      onAudio(frame) {
        if (!this.id || !this.audioContext) return

        let sum = 0
        for (let i = 0; i < frame.length; i += 1) sum += frame[i] * frame[i]
        const level = Math.min(1, Math.sqrt(sum / frame.length) * 6)
        if (Math.abs(level - this.level) > 0.01) {
          this.set({ level })
        }

        // 静音时只传零值，既不发送麦克风内容，也让服务端的静音判停继续走。
        const chunk = downsample(frame, this.audioContext.sampleRate)
        if (this.muted || this.awaitingUser) chunk.fill(0)
        this.pending = concatInt16(this.pending, chunk)
        const samples = TARGET_RATE * CHUNK_MS / 1000
        if (this.pending.length > TARGET_RATE * 3) return this.fail('音频积压超过 3 秒，已暂停通话')
        if (this.inflight || this.pending.length < samples) return
        const id = this.id
        const body = this.pending.slice(0, samples).buffer
        this.pending = this.pending.slice(samples)
        this.inflight = true
        this.sentChunks++
        fetch(url('/call/' + id + '/audio'), { method: 'POST', body }).then(response => {
          if (!response.ok && this.id === id) this.fail('音频上传失败 HTTP ' + response.status)
        }).catch(() => {
          if (this.id === id) this.fail('音频连接断开')
        }).finally(() => { if (this.id === id) this.inflight = false })
      }

      toggleMute() {
        this.pending = new Int16Array()
        this.set({ muted: !this.muted, partial: '' })
        trace(this.muted ? 'mute' : 'unmute')
      }

      async speak(text) {
        // 避免逐字念代码和超长 URL。完整回复仍在原对话，原型单次最多朗读 400 字。
        const clean = text.replace(/```[\s\S]*?```/g, '代码见对话。')
          .replace(/https?:\/\/\S+/g, '链接见对话').replace(/[*#`]/g, '').trim().slice(0, 400)
        const context = this.audioContext
        if (!clean || !context) return
        this.stopPlayback()
        const controller = new AbortController()
        this.speech = controller
        this.pcmFinished = false
        const start = performance.now()
        this.set({ state: 'speaking' })
        trace('speak-start', { chars: clean.length })
        try {
          const response = await post('/say', { text: clean, callId: this.id, stream: true }, controller.signal)
          if (!response.ok) throw new Error('TTS HTTP ' + response.status)
          const reader = response.body.getReader()
          let end = 0
          let tail = null
          let bytes = 0
          // HTTP 分块不保证在 16 位采样边界切开。留下奇数字节，下一包和它拼成一个采样。
          while (true) {
            const { done, value } = await reader.read()
            if (controller.signal.aborted) return
            if (done) break
            const pcm = tail === null ? value : new Uint8Array(value.length + 1)
            if (tail !== null) {
              pcm[0] = tail
              pcm.set(value, 1)
            }
            tail = pcm.length % 2 ? pcm.at(-1) : null
            const count = Math.floor(pcm.length / 2)
            if (!count) continue
            const buffer = context.createBuffer(1, count, 24000)
            const samples = buffer.getChannelData(0)
            const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.length)
            for (let i = 0; i < count; i++) samples[i] = view.getInt16(i * 2, true) / 32768
            const source = context.createBufferSource()
            source.buffer = buffer
            source.connect(context.destination)
            this.sources.add(source)
            source.onended = () => {
              this.sources.delete(source)
              if (this.pcmFinished && !this.sources.size && this.speech === controller) this.stopPlayback()
            }
            // AudioContext 时钟保证不同网络分片首尾相接，不用 setTimeout 猜播放时长。
            const when = Math.max(context.currentTime, end)
            source.start(when)
            end = when + buffer.duration
            if (bytes === 0) trace('play-first', { ms: Math.round(performance.now() - start) })
            bytes += count * 2
          }
          if (!bytes || tail !== null) throw new Error('PCM 数据不完整')
          this.pcmFinished = true
          trace('pcm-received', { bytes })
          if (!this.sources.size) this.stopPlayback()
        } catch {
          if (controller.signal.aborted) return
          trace('speak-error')
          this.stopPlayback()
          this.set({ notice: '播报失败，请查看对话' })
        }
      }

      stopPlayback() {
        if (!this.speech) return
        trace(this.sources.size || !this.pcmFinished ? 'play-stop' : 'play-end')
        this.speech.abort()
        this.speech = null
        for (const source of this.sources) source.stop()
        this.sources.clear()
        if (this.state === 'speaking') this.set({ state: 'listening' })
      }

      fail(message) {
        trace('call-error', { status: Number(message?.match(/\d+/)?.[0] ?? 0) })
        this.stop(message)
      }

      stop(error = '') {
        this.generation++
        this.unwatchSession?.()
        this.unwatchList?.()
        this.unwatchSession = this.unwatchList = null
        this.unwatch?.()
        this.unwatch = null
        this.awaitingUser = false
        this.input?.abort()
        this.stopPlayback()
        const id = this.id
        if (id) trace('hangup', { index: this.sentChunks })
        this.id = ''
        this.events?.abort()
        this.events = null
        if (id) void post('/call/' + id + '/end', {}).catch(() => {})
        if (this.processor) this.processor.onaudioprocess = null
        this.processor?.disconnect()
        this.sink?.disconnect()
        this.stream?.getTracks().forEach(track => track.stop())
        this.stream = null
        void this.audioContext?.close().catch(() => {})
        this.audioContext = null
        this.session = null
        this.reference?.release()
        this.reference = null
        this.set({ state: error ? 'error' : 'idle', error, level: 0, muted: false, startedAt: 0,
          partial: '', said: '', reply: '', notice: '', sessionId: error ? this.sessionId : null })
      }
    }

    /**
     * 把一帧浮点音频降采样成 16 kHz 的 Int16。
     * @param {Float32Array} frame
     * @param {number} inputRate
     * @returns {Int16Array}
     */
    function downsample(frame, inputRate) {
      const ratio = inputRate / TARGET_RATE
      const length = Math.floor(frame.length / ratio)
      const out = new Int16Array(length)
      for (let i = 0; i < length; i += 1) {
        const start = Math.floor(i * ratio)
        const end = Math.min(frame.length, Math.floor((i + 1) * ratio))
        let sum = 0
        for (let j = start; j < end; j += 1) sum += frame[j]
        const value = end > start ? sum / (end - start) : 0
        out[i] = Math.max(-32768, Math.min(32767, Math.round(value * 32767)))
      }
      return out
    }

    /**
     * @param {Int16Array} a
     * @param {Int16Array} b
     * @returns {Int16Array}
     */
    function concatInt16(a, b) {
      if (a.length === 0) return b
      const out = new Int16Array(a.length + b.length)
      out.set(a, 0)
      out.set(b, a.length)
      return out
    }

    // -------------------------------------------------------------------- 视图

    const styles = {
      phone: {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: '28px',
        height: '28px',
        padding: '0',
        margin: '0 2px',
        border: 'none',
        borderRadius: '999px',
        background: 'transparent',
        color: 'inherit',
        cursor: 'pointer',
        opacity: 0.72,
      },
      phoneLive: {
        opacity: 1,
        color: '#16a34a',
        background: 'rgba(22, 163, 74, 0.12)',
      },
      bar: {
        position: 'absolute',
        left: '50%',
        bottom: '100%',
        transform: 'translate(-50%, -6px)',
        display: 'flex',
        alignItems: 'center',
        gap: '10px',
        padding: '8px 12px',
        borderRadius: '14px',
        background: 'rgba(24, 24, 27, 0.92)',
        color: '#fafafa',
        font: '12px/1.4 ui-sans-serif, system-ui, sans-serif',
        boxShadow: '0 8px 24px rgba(0, 0, 0, 0.28)',
        backdropFilter: 'blur(8px)',
        whiteSpace: 'nowrap',
        zIndex: 6,
        maxWidth: 'min(720px, 92vw)',
        width: 'max-content',
        flexWrap: 'wrap',
        justifyContent: 'center',
        pointerEvents: 'auto',
      },
      dot: { width: '7px', height: '7px', borderRadius: '999px', background: '#22c55e', flex: '0 0 auto' },
      meter: { width: '54px', height: '18px', display: 'flex', alignItems: 'flex-end', gap: '2px', flex: '0 0 auto' },
      text: { opacity: 0.78, maxWidth: '320px', overflow: 'hidden', textOverflow: 'ellipsis' },
      error: { color: '#fca5a5', maxWidth: '360px', overflow: 'hidden', textOverflow: 'ellipsis' },
      action: {
        border: '1px solid rgba(250, 250, 250, 0.28)',
        background: 'transparent',
        color: 'inherit',
        borderRadius: '999px',
        padding: '2px 10px',
        cursor: 'pointer',
        font: 'inherit',
        flex: '0 0 auto',
      },
    }

    const STATE_LABEL = {
      connecting: '连接中',
      listening: '在听',
      thinking: '它在想',
      speaking: '它在说',
      error: '出错',
      idle: '待机',
    }

    function PhoneIcon({ live }) {
      return h('svg', {
        viewBox: '0 0 24 24',
        width: 18,
        height: 18,
        'aria-hidden': true,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: live ? 2.2 : 1.9,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      }, h('path', {
        d: 'M6.6 3.5h2.2l1.4 3.4-1.7 1.5a12 12 0 0 0 5.6 5.6l1.5-1.7 3.4 1.4v2.2a2.6 2.6 0 0 1-2.8 2.6A16.6 16.6 0 0 1 4 6.3 2.6 2.6 0 0 1 6.6 3.5Z',
      }))
    }

    function Meter({ level }) {
      const bars = [0, 1, 2, 3, 4, 5]
      return h('span', { style: styles.meter }, bars.map((index) => {
        const height = Math.max(3, Math.round((level * 18) * ((index + 1) / bars.length)))
        return h('span', {
          key: index,
          style: {
            width: '6px',
            height: `${Math.min(18, height)}px`,
            borderRadius: '2px',
            background: level > 0.25 ? '#22c55e' : '#4ade80',
            opacity: 0.45 + index * 0.09,
          },
        })
      }))
    }

    const call = new Call()
    const subscribe = notify => {
      call.listeners.add(notify)
      return () => call.listeners.delete(notify)
    }
    const useCall = () => React.useSyncExternalStore(subscribe, () => call.version)

    async function diagnostics() {
      const client = logs.slice()
      try {
        const response = await fetch(url('/diag'))
        const host = (await response.json()).entries
        return { client, host }
      } catch { return { client, host: 'Host 日志不可用' } }
    }

    function PhoneButton({ sessionId }) {
      useCall()
      const live = call.active && call.sessionId === sessionId
      const elsewhere = call.active && !live && call.state !== 'error'
      const label = elsewhere ? '返回语音对话 · ' + call.title : live ? '结束语音通话' : '开始语音通话'
      return h('button', {
        type: 'button', title: label, 'aria-label': label,
        disabled: !sessionId,
        style: live ? { ...styles.phone, ...styles.phoneLive } : styles.phone,
        onClick: () => elsewhere ? call.openSession(call.sessionId) : live ? call.stop() : void call.start(sessionId),
      }, h(PhoneIcon, { live }))
    }

    function captionFor(call) {
      return call.error || (call.awaitingUser ? '请在 DSH 中确认，收音已暂停' : '') || call.notice || (call.muted ? '已静音' : call.partial || call.reply || call.said || '说话试试…')
    }

    function CallBar({ sessionId }) {
      useCall()
      const [, tick] = React.useState(0)
      const [copyLabel, setCopyLabel] = React.useState('复制日志')
      const visible = call.active && call.sessionId === sessionId
      React.useEffect(() => {
        if (!visible) return
        setCopyLabel('复制日志')
        const timer = setInterval(() => tick(value => value + 1), 1000)
        return () => clearInterval(timer)
      }, [visible])
      if (!visible) return null
      const seconds = call.elapsedSeconds
      const clock = [Math.floor(seconds / 60), seconds % 60].map(v => String(v).padStart(2, '0')).join(':')
      const failed = call.state === 'error'
      const ready = !failed && call.state !== 'connecting'
      const caption = captionFor(call)
      const action = (label, onClick) => h('button', { type: 'button', style: styles.action, onClick }, label)
      return h('div', { style: styles.bar, 'data-dsh-voice-call': call.state },
        h('span', { style: { ...styles.dot, background: failed ? '#ef4444' : '#22c55e' } }),
        h('span', null, STATE_LABEL[call.state] + ' ' + clock),
        ready && h(Meter, { level: call.muted ? 0 : call.level }),
        h('span', { role: 'status', title: caption, style: failed ? styles.error : styles.text }, caption),
        ready && action(call.muted ? '取消静音' : '静音', () => call.toggleMute()),
        ready && action('停止任务', () => void call.cancel()),
        failed && action('重试', () => { call.stop(); void call.start(sessionId) }),
        action(copyLabel, async () => {
          try {
            await navigator.clipboard.writeText(JSON.stringify(await diagnostics(), null, 2))
            setCopyLabel('已复制')
          } catch { setCopyLabel('复制失败') }
        }),
        action('挂断', () => call.stop()),
      )
    }

    // 设置只在面板打开时取一次快照。浏览器不保存密钥，修改音色时留空即沿用原密钥。
    const voices = {
      zh_female_gaolengyujie_uranus_bigtts: '高冷御姐',
      zh_female_tianmeixiaoyuan_uranus_bigtts: '甜美小源',
      zh_female_wenroushunv_uranus_bigtts: '温柔淑女',
      zh_male_fanjuanqingnian_uranus_bigtts: '反卷青年',
      zh_male_aojiaobazong_uranus_bigtts: '傲娇霸总',
    }

    function VoiceSettings() {
      const [form, setForm] = React.useState(null)
      const [message, setMessage] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const reset = data => setForm({ ...data, asrKey: '', ttsKey: '', removeAsr: false, removeTts: false,
        custom: !Object.hasOwn(voices, data.speaker) })
      React.useEffect(() => {
        let ignore = false
        fetch('/voice-api/settings', { cache: 'no-store' }).then(async response => {
          if (!response.ok) throw new Error()
          const data = await response.json()
          if (!ignore) reset(data)
        }).catch(() => { if (!ignore) setMessage('无法读取设置，请确认使用本机 DSH 0.3.0-rc.2 或兼容版本，并完全退出后重启。') })
        return () => { ignore = true }
      }, [])
      function edit(patch) {
        setMessage('')
        setForm(old => ({ ...old, ...patch }))
      }
      async function save(event) {
        event.preventDefault()
        if (busy) return
        setBusy(true)
        try {
          const response = await fetch('/voice-api/settings', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              asrKey: form.asrKey.trim(), ttsKey: form.shared ? '' : form.ttsKey.trim(),
              removeAsr: form.removeAsr, removeTts: form.removeTts,
              shared: form.shared, speaker: form.speaker.trim(), speed: form.speed,
            }),
          })
          if (response.status === 400) return setMessage('请检查密钥和音色 ID，不能包含空格或中文。')
          if (!response.ok) throw new Error()
          const saved = await response.json()
          reset(saved)
          setMessage(saved.ready ? '已保存，下次开麦生效。' : '已保存，请补全密钥后再开麦。')
        } catch { setMessage('保存失败，请检查 DSH 本地凭据库是否可写。') }
        finally { setBusy(false) }
      }

      const border = '1px solid color-mix(in srgb, currentColor 15%, transparent)'
      const field = { display: 'grid', gap: 7, fontSize: 13, fontWeight: 500 }
      const inputStyle = { background: 'transparent', color: 'inherit', font: 'inherit', boxSizing: 'border-box',
        border, borderRadius: 9, width: '100%', minWidth: 0, padding: '10px 12px' }
      const row = { display: 'flex', alignItems: 'center', gap: 9, fontSize: 13, cursor: 'pointer' }
      const note = { fontSize: 13, opacity: 0.7, lineHeight: 1.65, margin: 0 }
      const check = (key, label) => h('label', { style: row },
        h('input', { type: 'checkbox', checked: form[key], onChange: e => edit({ [key]: e.target.checked }) }), label)
      function keyField(type, label, remove) {
        const key = type + 'Key'
        const saved = form[type + 'Saved']
        const placeholder = saved ? '已保存 · 留空保持不变' : form[type + 'Set'] && !(type === 'tts' && !form.ttsSaved)
          ? '已配置环境变量 · 可填写新密钥覆盖' : '粘贴豆包语音 API Key'
        return h('div', { style: field },
          h('label', { style: field }, label, h('input', {
            style: inputStyle, type: 'password', autoComplete: 'new-password', spellCheck: false,
            placeholder, value: form[key], disabled: form[remove], maxLength: 512,
            onChange: e => edit({ [key]: e.target.value }),
          })), saved && check(remove, '保存时移除此密钥'))
      }
      const section = (title, ...items) => h('section', { style: { display: 'grid', gap: 16, borderTop: border, padding: '22px 0' } },
        h('h2', { style: { fontSize: 16, fontWeight: 600, margin: 0 } }, title), ...items)
      return h('div', { style: { width: '100%', height: '100%', overflow: 'auto', color: 'inherit' } },
        h('form', { onSubmit: save, style: { margin: '0 auto', maxWidth: 630, padding: '48px 28px 80px' } },
          h('h1', { style: { fontSize: 25, fontWeight: 600, margin: '0 0 8px' } }, '语音设置'),
          h('p', { style: { ...note, marginBottom: 24 } }, '回复模型和思考强度跟随开麦时的对话。豆包负责识别和朗读，设置在下次开麦时生效。'),
          !form ? h('p', null, message || '正在读取设置…') :
          h('fieldset', { disabled: busy || !form.writable, style: { border: 0, margin: 0, padding: 0, minWidth: 0 } },
            section('豆包语音 · API Key',
              check('shared', '语音识别与合成共用一个 API Key'),
              keyField('asr', form.shared ? 'ASR 与 TTS 共用密钥' : '语音识别 ASR', 'removeAsr'),
              !form.shared && keyField('tts', '语音合成 TTS', 'removeTts'),
              form.shared && form.ttsSaved && check('removeTts', '移除原来单独保存的 TTS 密钥'),
              h('p', { style: note }, '在豆包语音新版控制台的「API 管理」创建密钥。密钥保存在 DSH 本机凭据库，清除后将回退到环境变量。')),
            section('声音',
              h('label', { style: field }, '音色 · 豆包语音合成 2.0',
                h('select', { style: inputStyle, value: form.custom ? '' : form.speaker,
                  onChange: e => edit({ speaker: e.target.value, custom: !e.target.value }) },
                  ...Object.entries(voices).map(([value, name]) => h('option', { key: value, value }, name)),
                  h('option', { value: '' }, '自定义音色 ID'))),
              form.custom && h('input', { style: inputStyle, value: form.speaker, required: true, 'aria-label': '自定义音色 ID',
                placeholder: '填写支持双向流式合成的音色 ID', onChange: e => edit({ speaker: e.target.value }) }),
              h('label', { style: field }, '语速  ' + (form.speed > 0 ? '+' : '') + form.speed + '%',
                h('input', { type: 'range', min: -30, max: 30, step: 5, value: form.speed, onChange: e => edit({ speed: Number(e.target.value) }) }))),
            section('桌面通话窗', h('p', { style: note }, form.mac
              ? '通话时浮窗始终开启。切换对话后语音仍发给原对话，点浮窗标题可返回。静音仍可能计费，用完请点「挂断」。'
              : '语音通话需要 macOS 桌面浮窗。')),
            h('div', { style: row },
              h('button', { type: 'submit', style: { border: 0, borderRadius: 10, background: '#2563eb', color: 'white',
                fontSize: 14, fontWeight: 500, padding: '10px 20px', cursor: 'pointer' } }, busy ? '保存中…' : '保存设置'),
              h('span', { role: 'status', style: note }, !form.writable ? '凭据库不可用' : message || (form.ready ? '密钥已配置' : '密钥未配齐'))))))
    }

    return {
      inject: ['slots', 'sessions'],
      apply(ctx) {
        call.sessions = ctx.sessions
        call.openSession = id => ctx.get('uiWorkspace').openSession(id)
        call.pendingInteractions = ctx.get?.('uiSession')?.pendingInteractions
        trace('loaded')
        globalThis.__DSH_VOICE__ = {
          summary: () => ({ state: call.state, call: call.id.slice(0, 8), muted: call.muted, sentChunks: call.sentChunks }),
          log: () => logs.slice(),
          diagnostics,
        }
        // 使用 list 槽，不覆盖官方听写按钮，也无需查找 DOM 或模拟键盘输入。
        for (const [name, id, component] of [
          ['conversation.input.right', 'dsh-voice-phone', PhoneButton],
          ['conversation.input.overlay', 'dsh-voice-call-bar', CallBar],
        ]) {
          ctx.slots.inject(name, () => ctx.slots.register({ name, id, order: 20 }, component))
        }
        const panelId = 'dsh-voice-settings'
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: panelId }, VoiceSettings))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: panelId, order: 22, label: () => '语音设置',
        }, ({ size }) => h('svg', { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' },
          h('path', { d: 'M3 10v4m4-8v12m5-15v18m5-14v10m4-7v4' }))))
        ctx.effect(() => () => {
          call.stop()
          delete globalThis.__DSH_VOICE__
        }, 'dsh-voice: call UI')
      },
    }
  },
})
