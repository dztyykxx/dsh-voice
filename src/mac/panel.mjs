import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'

// 使用系统自带 AppKit，不要求安装 Xcode。只用父子进程管道，不传入用户环境或写字幕文件。
export function openPanel(action, trace) {
  if (process.platform !== 'darwin') return
  const script = fileURLToPath(new URL('./panel.jxa', import.meta.url))
  const child = spawn('/usr/bin/osascript', ['-l', 'JavaScript', script], {
    stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: '/usr/bin:/bin' },
  })
  let closed = false
  const lines = createInterface({ input: child.stdout })
  lines.on('line', value => {
    if (closed) return
    if (value === 'ready') trace('panel-ready')
    if (['mute', 'cancel', 'hangup'].includes(value)) action(value)
  })
  function failed() {
    if (closed) return
    closed = true
    trace('panel-unavailable')
    child.kill()
  }
  child.once('error', failed)
  child.once('exit', failed)
  child.stdin.on('error', failed)
  let seq = 0
  return {
    update(data) {
      // HTTP 请求可能乱序完成，旧字幕不得覆盖新的通话状态。
      if (closed || !Number.isSafeInteger(data.seq) || data.seq <= seq) return
      seq = data.seq
      const snapshot = { state: String(data.state).slice(0, 26), caption: String(data.caption).slice(0, 120), muted: !!data.muted }
      child.stdin.write(Buffer.from(JSON.stringify(snapshot)).toString('base64') + '\n')
    },
    close() {
      closed = true
      child.stdin.end()
      if (child.exitCode === null) child.kill()
    },
  }
}
