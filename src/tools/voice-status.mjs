/**
 * The `voice_status` Model-facing tool.
 *
 * Built as a literal `ToolDefinition` (JSON Schema `parameters` and `output`)
 * instead of `defineTool()` so this module — and the test suite — needs no
 * harness import. `defineTool()` is only sugar over this same shape: it
 * converts a parameter spec to JSON Schema and validates arguments.
 *
 * Contract notes that matter when editing:
 * - `parameters` and `output.schema` use the enforced JSON Schema subset:
 *   object properties/required/additionalProperties, array items, scalar
 *   enum/const, annotations. No `$ref`, `allOf`, `format`, or `pattern`.
 * - `execute` receives frozen, losslessly-snapshotted arguments.
 * - `output.render` converts the canonical value into model-facing content.
 *
 * @module dsh-voice/tools/voice-status
 */

import { upstreamCredentials } from '../env.mjs'
import { INITIAL_STATE } from '../call-machine.mjs'

const PARAMETERS = {
  type: 'object',
  properties: {},
  required: [],
  additionalProperties: false,
}

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    version: { type: 'string' },
    callState: { type: 'string', enum: ['idle', 'listening', 'thinking', 'speaking'] },
    upstream: { type: 'string' },
    credentialsEnv: { type: 'string' },
    credentialsConfigured: { type: 'boolean' },
    notes: { type: 'array', items: { type: 'string' } },
  },
  required: [
    'ok', 'version', 'callState', 'upstream',
    'credentialsEnv', 'credentialsConfigured', 'notes',
  ],
  additionalProperties: false,
}

/**
 * @param {object} options
 * @param {{ version: string }} options.pkg - the plugin package manifest.
 * @param {Record<string, unknown>} options.config - the Loader row config.
 * @param {NodeJS.ProcessEnv} options.env - the Host environment.
 * @param {() => string} [options.getState] - current call state reader.
 * @returns {import('@deepseek-ai/dsh-tools').ToolDefinition}
 */
export function createVoiceStatusTool({ pkg, config = {}, env = process.env, getState = () => INITIAL_STATE, configured }) {
  const credentials = upstreamCredentials(env, config)
  const upstream = typeof config.upstream === 'string' && config.upstream.length > 0
    ? config.upstream
    : 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async'

  /** @type {string[]} */
  const notes = []
  if (!credentials.configured) {
    notes.push(`Set ${credentials.variable} in the Host environment before starting a real call.`)
  }
  return {
    name: 'voice_status',
    description:
      'Report whether the dsh-voice plugin is loaded and wired: version, call state, '
      + 'configured upstream endpoint, and whether its credentials are present. '
      + 'Call this to check the voice plugin instead of asking the user.',
    parameters: PARAMETERS,
    output: {
      schema: OUTPUT_SCHEMA,
      render(_args, value) {
        const v = /** @type {Record<string, any>} */ (value)
        const lines = [
          `dsh-voice ${v.version} — call state: ${v.callState}`,
          `upstream: ${v.upstream}`,
          `credentials (${v.credentialsEnv}): ${v.credentialsConfigured ? 'present' : 'missing'}`,
        ]
        for (const note of v.notes) lines.push(`note: ${note}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute() {
      const ready = configured ? await configured() : credentials.configured
      return {
        ok: true,
        version: pkg.version,
        callState: getState(),
        upstream,
        credentialsEnv: credentials.variable,
        credentialsConfigured: ready,
        notes: ready ? [] : configured ? ['请到侧栏的语音设置填写豆包密钥。'] : notes,
      }
    },
  }
}
