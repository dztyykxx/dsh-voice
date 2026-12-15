#!/usr/bin/env node
/**
 * Run a script or a test file inside the installed Harness runtime.
 *
 * The Desktop installation ships everything inside `app.asar`, which only an
 * Electron process can read, and its packages resolve from the installation
 * rather than from this directory. This runner finds that runtime, sets
 * `ELECTRON_RUN_AS_NODE=1`, and forwards the remaining arguments.
 *
 * Usage:
 *   node scripts/run-harness.mjs scripts/env-check.mjs
 *   node scripts/run-harness.mjs --test test/assemble/plugin.test.mjs
 *
 * Overrides: `DSH_NODE_EXECUTABLE`, `DSH_INSTALL_DIR`, or `--electron/--install`.
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

// 默认安装位置按平台不同：macOS 是 .app 包，Windows 是 Electron 的
// `%LOCALAPPDATA%\Programs\<app>\` 目录。写死 mac 路径会让 Windows 上直接跑不起来。
function defaults() {
  if (process.platform === 'darwin') {
    const app = '/Applications/DeepSeek Harness.app'
    return {
      app,
      electron: join(app, 'Contents/MacOS/DeepSeek Harness'),
      install: join(app, 'Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh'),
    }
  }
  if (process.platform === 'win32') {
    const app = join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness')
    return {
      app,
      electron: join(app, 'DeepSeek Harness.exe'),
      install: join(app, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'),
    }
  }
  return { app: '', electron: '', install: '' }
}

const DEFAULTS = defaults()
const DEFAULT_ELECTRON = DEFAULTS.electron
const DEFAULT_INSTALL = DEFAULTS.install

const forwarded = []
let electron = process.env.DSH_NODE_EXECUTABLE ?? ''
let install = process.env.DSH_INSTALL_DIR ?? ''

for (let index = 0; index < process.argv.length - 2; index += 1) {
  const arg = process.argv[index + 2]
  if (arg === '--electron') {
    electron = process.argv[index + 3] ?? ''
    index += 1
  } else if (arg === '--install') {
    install = process.argv[index + 3] ?? ''
    index += 1
  } else {
    forwarded.push(arg)
  }
}

if (forwarded.length === 0) {
  console.error('usage: node scripts/run-harness.mjs [--electron <path>] [--install <dir>] <script|--test file> [...args]')
  process.exit(2)
}

// Plain Node cannot stat inside app.asar, so an archive-internal install path is
// validated by checking the archive file itself.
function plausibleInstall(dir) {
  // 不能用 indexOf('.asar/')：Windows 的分隔符是反斜杠，那样永远找不到标记，
  // 会把合法安装判成不存在。
  const at = dir.search(/\.asar(?=[\\/]|$)/)
  if (at === -1) return existsSync(join(dir, 'package.json'))
  return existsSync(dir.slice(0, at + '.asar'.length))
}

electron = [electron, DEFAULT_ELECTRON].filter((candidate) => candidate && existsSync(candidate))[0] ?? ''
if (!electron) {
  console.error(`run-harness: no Electron executable found.
Checked: ${[process.env.DSH_NODE_EXECUTABLE, DEFAULT_ELECTRON].filter(Boolean).join(', ')}
Set DSH_NODE_EXECUTABLE or pass --electron <path>.`)
  process.exit(2)
}

install = install || DEFAULT_INSTALL
if (!plausibleInstall(install)) {
  console.error(`run-harness: no Harness installation at ${install}
Set DSH_INSTALL_DIR or pass --install <dir> (the @deepseek-ai/dsh package directory).`)
  process.exit(2)
}

const child = spawn(electron, forwarded, {
  stdio: 'inherit',
  env: {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    DSH_NODE_EXECUTABLE: electron,
    DSH_INSTALL_DIR: install,
  },
})

child.on('error', (error) => {
  console.error(`run-harness: failed to start ${electron}: ${error.message}`)
  process.exit(1)
})

child.on('exit', (code, signal) => {
  if (signal) {
    console.error(`run-harness: child terminated by ${signal}`)
    process.exit(1)
  }
  process.exit(code ?? 0)
})
