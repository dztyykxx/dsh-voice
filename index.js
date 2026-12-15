/**
 * dsh-voice 的 Host 半边（运行在 DSH 主进程里）。
 *
 * 两件事：
 * 1. 注册 `voice_status` 工具（模型可读的通话状态）；
 * 2. 注册通话传输：一条 HTTP 路由 `/voice-api`，负责
 *    「浏览器音频上行 → 豆包流式识别 → 字幕下行 → 助手文本 → 豆包合成 → 音频回传」。
 *    插件和探针共用 src/doubao/protocol.mjs 的编解码器。
 *
 * Cordis 约定：`inject` 让本插件等到依赖服务出现再激活；所有注册都放在
 * `ctx.effect` 里，卸载（或热重载失败）时路由会一并撤销、活动通话会被关闭，
 * 不留下泄漏。
 *
 * 日志约定：所有日志前缀 `[dsh-voice]`，中文描述 + 关键数值，方便直接 grep：
 *   grep '\[dsh-voice\]' ~/Library/Logs/... 或 控制台
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

import { createVoiceStatusTool } from './src/tools/voice-status.mjs'
import { callCredentials, loadDotEnv } from './src/env.mjs'
import { openPanel } from './src/mac/panel.mjs'
import { voiceSettings } from './src/settings.mjs'
import { createCallService } from './src/call/service.mjs'

const require = createRequire(import.meta.url)
const pkg = require('./package.json')
const packageDir = dirname(fileURLToPath(import.meta.url))

export const name = 'dsh-voice'
export const inject = ['tools']

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} [config] - Loader 行里的 config。
 */
export function apply(ctx, config = {}) {
  // Host 进程是桌面 App 启动的，拿不到开发者的 shell 环境，所以自己读同目录的 .env。
  // 已导出的环境变量优先（打包安装时根本没有这个文件）。
  const added = loadDotEnv(join(packageDir, '.env'), process.env, (file) => readFileSync(file, 'utf8'))
  ctx.logger?.info?.(
    '[dsh-voice] 读取 .env：新增 %d 个变量，环境变量凭据%s',
    Object.keys(added).length,
    callCredentials(process.env) ? '齐备' : '未设置（开麦时另查凭据库）',
  )

  const settings = voiceSettings(() => ctx.get('credentials'), process.env)
  const service = createCallService({
    settings, openPanel,
    credentials: async () => (await settings.read()).config,
    origin: () => ctx.get('webServer')?.getOrigin(),
    log: (line, ...args) => ctx.logger?.info?.(`[dsh-voice] ${line}`, ...args),
  })

  const tool = createVoiceStatusTool({
    pkg,
    config,
    env: process.env,
    getState: () => service.state(),
    configured: async () => (await settings.read()).view.ready,
  })

  ctx.effect(() => ctx.tools.register(tool))

  // 用已提交的会话事件区分模型步骤和整轮任务；global 让根插件也收到 Agent 子作用域的事件。
  // service 内必须用 session.id 过滤，其他对话即便也在操作电脑，文字也不能串进电话。
  ctx.on('session/event', (session, event) => service.onSessionEvent(session.id, event), { global: true })
  ctx.effect(() => () => service.dispose(), 'dsh-voice: close live call')

  ctx.inject(['webServer'], (scoped) => {
    scoped.effect(() => {
      const disposeRoute = scoped.webServer.register({
        kind: 'prefix',
        path: service.prefix,
        handler: (req, res, peer) => service.handle(req, res, peer),
      })
      return () => {
        disposeRoute()
        service.dispose()
      }
    }, 'dsh-voice: call transport')

    // 页面可能不是 http 页面（桌面壳用自定义协议），此时客户端的 location.origin
    // 不是 Host 的地址。这里把真实来源注入成全局变量，客户端优先用它，
    // 顺便解决"端口每次重启都会变"的问题（之前写死端口就是这么挂的）。
    scoped.effect(() => {
      const listener = (table) => {
        let origin = ''
        try {
          origin = scoped.webServer.getOrigin()
        } catch (error) {
          scoped.logger?.warn?.('[dsh-voice] 读取 Host origin 失败：%s', error.message)
        }
        if (origin.length === 0) return
        table.push({ kind: 'global', name: '__DSH_VOICE_ORIGIN__', value: origin })
      }
      const off = scoped.on('webserver/index-inject', listener)
      scoped.logger?.info?.('[dsh-voice] 已向页面注入 __DSH_VOICE_ORIGIN__（路由 %s）', service.prefix)
      return () => { if (typeof off === 'function') off() }
    }, 'dsh-voice: origin injection')
  })

  ctx.logger?.info?.('[dsh-voice] 已加载 v%s（工具 %s）', pkg.version, tool.name)
}
