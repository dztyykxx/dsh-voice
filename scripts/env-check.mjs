#!/usr/bin/env node
/**
 * Read-only report on this machine's plugin development environment.
 *
 * Run through the Harness runtime so it can read the packaged installation:
 *   node scripts/run-harness.mjs scripts/env-check.mjs
 *
 * It answers the questions that decide how you iterate: which DSH and Cordis
 * versions are running, which profile will receive the bundle, whether this
 * package is already installed there, and whether the client half is servable.
 */

import { createRequire } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const install = process.env.DSH_INSTALL_DIR
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

const ok = (value) => (value ? '✓' : '✗')
const lines = []
const notes = []

if (!install) {
  console.error('env-check: DSH_INSTALL_DIR is not set. Run it through scripts/run-harness.mjs.')
  process.exit(2)
}

let requireFromInstall
try {
  requireFromInstall = createRequire(join(install, 'package.json'))
} catch (error) {
  console.error(`env-check: cannot resolve packages from ${install}: ${error.message}`)
  process.exit(2)
}

const versionOf = (specifier) => {
  try {
    return JSON.parse(readFileSync(requireFromInstall.resolve(`${specifier}/package.json`), 'utf8')).version
  } catch {
    return null
  }
}

lines.push('dsh-voice 环境自检')
lines.push(`  node                 ${process.version}${process.versions.electron ? ' (Electron-as-Node)' : ''}`)
lines.push(`  DSH 安装              ${install}${install.includes('.asar') ? '  [app.asar]' : ''}`)
lines.push(`  @deepseek-ai/dsh     ${versionOf('@deepseek-ai/dsh') ?? '?'}`)
lines.push(`  @deepseek-ai/cordis  ${versionOf('@deepseek-ai/cordis') ?? '?'}`)
lines.push(`  @deepseek-ai/dsh-tools ${versionOf('@deepseek-ai/dsh-tools') ?? '(不可解析)'}`)

// Compatibility, evaluated exactly the way the loader does it: a prerelease
// runtime such as 0.2.2-rc.3 is BELOW 0.2.2, so a `>=0.2.2` range rejects it.
// Ranges must name a prerelease floor (`-0`) to accept release candidates.
let compatible = true
const runtimeVersion = versionOf('@deepseek-ai/dsh')
const enginesDsh = pkg.engines?.dsh
if (enginesDsh) {
  try {
    const semver = requireFromInstall('semver')
    compatible = semver.satisfies(runtimeVersion, enginesDsh, { includePrerelease: true })
    lines.push(`  engines.dsh          ${ok(compatible)} ${enginesDsh} · 运行时 ${runtimeVersion}`)
    if (!compatible) {
      notes.push(`engines.dsh 不接受 ${runtimeVersion}：安装器会直接拒绝（incompatible-version）。预发布版需要把下界写成 -0，例如 ">=0.2.2-0 <0.3.0-0"。`)
    }
  } catch (error) {
    compatible = false
    lines.push('  engines.dsh          ? 无法校验（semver 不可解析）')
    notes.push(`无法校验 engines.dsh：${error.message}`)
  }
} else {
  lines.push('  engines.dsh          · 未声明（安装器会改查 @deepseek-ai/dsh* peer 范围）')
}

// Profile
const profileName = process.env.DSH_PROFILE ?? 'desktop'
const profileDir = process.env.DSH_PROFILE_DIR ?? join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'profiles', profileName)
let profilePkg = null
if (existsSync(join(profileDir, 'package.json'))) {
  try {
    profilePkg = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
  } catch (error) {
    notes.push(`profile package.json 无法解析：${error.message}`)
  }
}
lines.push('')
lines.push(`  profile              ${profileName} · ${profileDir}`)
if (!profilePkg) {
  lines.push('  profile 清单           ✗ 不存在（尚未初始化）')
} else {
  const dependency = profilePkg.dependencies?.[pkg.name]
  const bundles = profilePkg.dsh?.profile?.bundles ?? []
  const linked = existsSync(join(profileDir, 'node_modules', pkg.name))
  lines.push(`  ${pkg.name} 依赖     ${ok(dependency)} ${dependency ?? '(未安装)'}`)
  lines.push(`  在 dsh.profile.bundles ${ok(bundles.includes(pkg.name))}`)
  lines.push(`  node_modules 链接      ${ok(linked)}`)
  if (bundles.includes(pkg.name) && linked) {
    notes.push('已安装：改 Host 代码需要重启 DSH；改 client.js 需要刷新页面（本机没有 dev:web 监听器）。')
  } else {
    notes.push(`尚未安装：在 Plugins → Add plugin 选择 ${root}，或让 agent 调用 plugin_manager install_bundle。`)
  }
}

// Bundle self-check
lines.push('')
lines.push('  本包')
for (const file of ['index.js', 'client.js', pkg.dsh?.bundle?.patch, 'icon.svg', 'docs/DETAIL.md']) {
  if (typeof file === 'string') lines.push(`    ${ok(existsSync(join(root, file)))} ${file}`)
}
const clientExport = pkg.exports?.['./client']
if (typeof clientExport === 'string') {
  const exists = existsSync(join(root, clientExport))
  lines.push(`    ${ok(exists)} ${clientExport}（dsh.client 由 Host 通过 /plugins 提供）`)
}
lines.push(`    ${ok(compatible)} engines.dsh 接受当前运行时`)

console.log(lines.join('\n'))
if (notes.length > 0) {
  console.log('')
  for (const note of notes) console.log(`· ${note}`)
}
if (!compatible) process.exitCode = 1
