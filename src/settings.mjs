// DSH 本地凭据库按插件名隔离记录。不要把密钥塞进插件清单、前端持久化或诊断响应。
import { callCredentials } from './env.mjs'

const recordId = 'dsh-voice/doubao'
const defaults = callCredentials({ DOUBAO_API_KEY: 'defaults' })

export function voiceSettings(store, env) {
  function resolve(value = {}) {
    const shared = value.shared ?? !env.DOUBAO_TTS_API_KEY
    const fallback = env.DOUBAO_API_KEY?.trim() || ''
    const asrKey = value.asrKey || env.DOUBAO_ASR_API_KEY?.trim() || fallback
    const ttsKey = shared ? asrKey : value.ttsKey || env.DOUBAO_TTS_API_KEY?.trim() || fallback
    const speaker = value.speaker || env.DOUBAO_SPEAKER || defaults.speaker
    const speed = value.speed ?? 0
    const floating = value.floating ?? true
    const ready = Boolean(asrKey && ttsKey)
    return {
      // 明确列出允许展示的字段，防止将来扩展记录时意外回传明文。
      view: {
        shared, speaker, speed, floating, ready, mac: process.platform === 'darwin',
        asrSet: !!asrKey, ttsSet: !!ttsKey, asrSaved: !!value.asrKey, ttsSaved: !!value.ttsKey,
        writable: !!store()?.modifyRecord,
      },
      config: ready ? {
        ...callCredentials({ ...env, DOUBAO_API_KEY: asrKey }),
        asrKey, ttsKey, speaker, speed, floating,
      } : null,
    }
  }

  async function read() {
    const record = await store()?.readRecord?.(recordId)
    return resolve(record?.payload)
  }

  async function save(input) {
    const db = store()
    if (!db?.modifyRecord) throw new Error('credentials-unavailable')
    const { shared, speaker, speed, floating } = input
    if (typeof shared !== 'boolean' || typeof floating !== 'boolean' ||
        typeof speaker !== 'string' || !/^[a-zA-Z0-9_-]{3,120}$/.test(speaker) ||
        !Number.isInteger(speed) || speed < -30 || speed > 30) throw new RangeError('invalid-settings')
    for (const field of ['asrKey', 'ttsKey']) {
      if (typeof input[field] !== 'string' || !/^[\x21-\x7e]{0,512}$/.test(input[field])) throw new RangeError('invalid-key')
    }
    await db.modifyRecord(recordId, async current => {
      const old = current?.payload ?? {}
      // 空输入表示保留，只有勾选移除才清空。切换共用模式不会销毁单独保存的 TTS Key。
      const asrKey = input.removeAsr ? '' : input.asrKey || old.asrKey || ''
      const ttsKey = input.removeTts ? '' : input.ttsKey || old.ttsKey || ''
      return { kind: 'grant', payload: { asrKey, ttsKey, shared, speaker, speed, floating } }
    })
    return (await read()).view
  }
  return { save, read }
}
