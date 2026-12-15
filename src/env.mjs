/**
 * Environment reads for the Host half.
 *
 * The plugin never logs or echoes a secret: it only reports whether a variable
 * is present. Credentials are read at call time, never at module load, so a
 * credential file change does not require restarting the Host.
 *
 * @module dsh-voice/env
 */

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {string} name
 * @returns {boolean} true when the variable is set to a non-empty value.
 */
export function hasEnv(env, name) {
  if (typeof name !== 'string' || name.length === 0) return false
  const value = env?.[name]
  return typeof value === 'string' && value.trim().length > 0
}

/**
 * Report presence for several variables at once.
 * @param {NodeJS.ProcessEnv} env
 * @param {string[]} names
 * @returns {Record<string, boolean>}
 */
export function presence(env, names) {
  /** @type {Record<string, boolean>} */
  const result = {}
  for (const name of names) result[name] = hasEnv(env, name)
  return result
}

/**
 * Whether the Host looks configured enough to open an upstream connection.
 * A missing value is a note for the user, not an error: M0 must stay callable.
 * @param {NodeJS.ProcessEnv} env
 * @param {{ credentialsEnv?: string }} config
 * @returns {{ configured: boolean, variable: string }}
 */
export function upstreamCredentials(env, config = {}) {
  const variable = typeof config.credentialsEnv === 'string' && config.credentialsEnv.length > 0
    ? config.credentialsEnv
    : 'DOUBAO_API_KEY'
  return { configured: hasEnv(env, variable), variable }
}

import { readFileSync } from 'node:fs'

/**
 * Read a `.env` file without adding a dependency.
 *
 * The Host process starts without the developer's shell environment, so the
 * plugin loads its own credential file. Real environment variables win: a
 * value already exported by the launcher is never overwritten, which keeps a
 * packaged install free of this file entirely.
 *
 * @param {string} file absolute path to the dotenv file
 * @param {NodeJS.ProcessEnv} [env] target map, default `process.env`
 * @param {(path: string) => string} [read] injectable reader, for tests
 * @returns {Record<string, string>} only the variables this call added
 */
export function loadDotEnv(file, env = process.env, read) {
  const reader = read ?? ((path) => readFileSync(path, 'utf8'))
  let text
  try {
    text = reader(file)
  } catch {
    return {}
  }
  /** @type {Record<string, string>} */
  const added = {}
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    let value = trimmed.slice(eq + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    if (hasEnv(env, key)) continue
    env[key] = value
    added[key] = value
  }
  return added
}

/**
 * The five values the call path needs, read at call time.
 *
 * @param {NodeJS.ProcessEnv} env
 * @returns {{
 *   apiKey: string, asrUrl: string, asrResourceId: string,
 *   ttsUrl: string, ttsResourceId: string, speaker: string,
 * } | null} null when the API key is absent, so the route can answer 503
 */
export function callCredentials(env) {
  const apiKey = env.DOUBAO_API_KEY ?? ''
  if (!hasEnv(env, 'DOUBAO_API_KEY')) return null
  return {
    apiKey,
    asrUrl: env.DOUBAO_ASR_URL ?? 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async',
    asrResourceId: env.DOUBAO_ASR_RESOURCE_ID ?? 'volc.seedasr.sauc.duration',
    ttsUrl: env.DOUBAO_TTS_URL ?? 'wss://openspeech.bytedance.com/api/v3/tts/bidirection',
    ttsResourceId: env.DOUBAO_TTS_RESOURCE_ID ?? 'seed-tts-2.0',
    speaker: env.DOUBAO_SPEAKER ?? 'zh_female_gaolengyujie_uranus_bigtts',
  }
}
