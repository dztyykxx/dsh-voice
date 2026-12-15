import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'

// 使用系统自带 AppKit，不要求安装 Xcode。只用父子进程管道，不传入用户环境或写字幕文件。
export function openPanel(action, trace) {
  if (process.platform !== 'darwin') throw new Error('macOS required')
  const script = fileURLToPath(new URL('./panel.jxa', import.meta.url))
  const child = spawn('/usr/bin/osascript', ['-l', 'JavaScript', script], {
    stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: '/usr/bin:/bin' },
  })
  let closed = false
  const { promise: ready, resolve, reject } = Promise.withResolvers()
  // 进程启动不代表窗口已经显示。用同一个计时器检查首次就绪和后续主循环。
  const timeout = setTimeout(failed, 15000)
  const lines = createInterface({ input: child.stdout })
  lines.on('line', value => {
    if (closed) return
    if (value === 'ready' || value === 'alive') timeout.refresh()
    if (value === 'ready') {
      trace('panel-ready')
      resolve()
    }
    if (['mute', 'cancel', 'hangup', 'return'].includes(value)) action(value)
  })
  function close() {
    if (closed) return
    closed = true
    clearTimeout(timeout)
    reject(new Error('panel closed'))
    child.stdin.end()
    if (child.exitCode === null) child.kill()
  }
  function failed() {
    if (closed) return
    close()
    action('unavailable')
  }
  child.once('error', failed)
  child.once('exit', failed)
  lines.once('close', failed)
  child.stdin.on('error', failed)
  let seq = -1
  return {
    ready, close,
    update(data) {
      // HTTP 请求可能乱序完成，旧字幕不得覆盖新的通话状态。
      if (closed || !Number.isSafeInteger(data.seq) || data.seq <= seq) return
      seq = data.seq
      const snapshot = {
        connected: seq > 0,
        state: String(data.state).slice(0, 26), caption: String(data.caption).slice(0, 120), muted: !!data.muted,
        title: String(data.title || '原对话').replace(/\s+/g, ' ').slice(0, 80),
      }
      child.stdin.write(Buffer.from(JSON.stringify(snapshot)).toString('base64') + '\n')
    },
  }
}
