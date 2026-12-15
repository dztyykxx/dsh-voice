/**
 * Static checks for this bundle. No dependencies, no network.
 *
 * Run with `node scripts/check.mjs` (also `npm run check`). It fails loudly
 * rather than skipping: a missing export or a locale key that only exists in
 * one language shows up here, not as a silent fallback in the Plugins page.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const failures = []
const notes = []

/** @param {string} message */
function fail(message) {
  failures.push(message)
}

/** @param {string} message */
function note(message) {
  notes.push(message)
}

/** @param {string} file @returns {any} */
function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    fail(`${file}: invalid JSON — ${error.message}`)
    return undefined
  }
}

// 1. Manifest
const pkgPath = join(root, 'package.json')
const pkg = readJson(pkgPath) ?? {}

if (!pkg.name) fail('package.json: missing name')
if (pkg.type !== 'module') fail('package.json: "type" must be "module" (ESM plugins only)')
if (!pkg.exports?.['.']) fail('package.json: exports["."] must point at the Host entry')
if (!pkg.exports?.['./client']) fail('package.json: exports["./client"] must point at the browser bundle')
if (!pkg.exports?.['./locale/*.json']) fail('package.json: exports["./locale/*.json"] is required for display metadata')
if (!pkg.exports?.['./icon']) fail('package.json: exports["./icon"] is required for the plugin icon')
if (!pkg.dsh?.bundle?.patch) fail('package.json: missing dsh.bundle.patch')
if (pkg.dsh?.client?.platform !== 'web') fail('package.json: dsh.client.platform must be "web"')
if (!Array.isArray(pkg.dsh?.client?.inject)) fail('package.json: dsh.client.inject must be an array')
if (!pkg.engines?.dsh) note('package.json: no engines.dsh range; installation will fall back to peer ranges')

// 2. Files the manifest promises
const required = [
  'cordis.patch.yml',
  'index.js',
  'client.js',
  'icon.svg',
  'locale/en.json',
  'locale/zh.json',
  'docs/DETAIL.md',
]
for (const file of required) {
  if (!existsSync(join(root, file))) fail(`missing file: ${file}`)
}

const entry = pkg.exports?.['.']
const client = pkg.exports?.['./client']
for (const [label, file] of [['exports["."]', entry], ['exports["./client"]', client]]) {
  if (typeof file === 'string' && !existsSync(join(root, file))) fail(`${label} points at a missing file: ${file}`)
}

if (Array.isArray(pkg.files)) {
  for (const file of ['index.js', 'client.js', 'src', 'cordis.patch.yml', 'docs/DETAIL.md', 'docs/DOUBAO.md', 'icon.svg']) {
    if (!pkg.files.includes(file)) fail(`package.json files[] must include ${file}`)
  }
}

// 3. Patch: one row, named after the package
const patchPath = join(root, pkg.dsh?.bundle?.patch ?? 'cordis.patch.yml')
if (existsSync(patchPath)) {
  const patch = readFileSync(patchPath, 'utf8')
  if (!/^- insert:/m.test(patch)) fail('cordis.patch.yml: expected a top-level "- insert:" list')
  if (!/^\s*-\s+id:\s*\S+/m.test(patch)) fail('cordis.patch.yml: a row needs an id')
  if (!patch.includes(pkg.name ?? '')) fail(`cordis.patch.yml: no row references ${pkg.name}`)
  const rows = patch.match(/^\s+-\s+id:/gm)?.length ?? 0
  if (rows === 0) fail('cordis.patch.yml: no rows found')
  if (rows > 1) note(`cordis.patch.yml: ${rows} rows; the Client half must not get its own row`)
}

// 4. Locale parity and display metadata
/** @type {Map<string, any>} */
const locales = new Map()
for (const lang of ['en', 'zh']) {
  const file = join(root, 'locale', `${lang}.json`)
  if (!existsSync(file)) continue
  const data = readJson(file)
  if (!data) continue
  locales.set(lang, data)
  for (const field of ['title', 'description']) {
    const value = data.meta?.[field]
    if (typeof value !== 'string' || value.trim().length === 0) {
      fail(`locale/${lang}.json: meta.${field} must be a non-empty string`)
    }
  }
  const detail = data.meta?.detail
  if (typeof detail === 'string') {
    if (!existsSync(join(root, detail))) fail(`locale/${lang}.json: meta.detail points at a missing file: ${detail}`)
  } else {
    note(`locale/${lang}.json: no meta.detail; the Plugins page will show the README`)
  }
}

const keySet = (value, prefix = '') => Object.entries(value ?? {}).flatMap(([key, child]) => {
  const path = prefix ? `${prefix}.${key}` : key
  return child && typeof child === 'object' && !Array.isArray(child) ? keySet(child, path) : [path]
})
const [firstLang, firstData] = [...locales.entries()][0] ?? []
if (firstLang) {
  const reference = new Set(keySet(firstData))
  for (const [lang, data] of locales) {
    const keys = new Set(keySet(data))
    for (const key of reference) if (!keys.has(key)) fail(`locale/${lang}.json: missing key "${key}" present in ${firstLang}.json`)
    for (const key of keys) if (!reference.has(key)) fail(`locale/${lang}.json: extra key "${key}" absent from ${firstLang}.json`)
  }
}

// 5. Icon
const iconPath = join(root, 'icon.svg')
if (existsSync(iconPath)) {
  const size = statSync(iconPath).size
  if (size > 256 * 1024) fail(`icon.svg: ${size} bytes exceeds the 256 KiB limit`)
  const head = readFileSync(iconPath, 'utf8').trimStart().slice(0, 120)
  if (!head.startsWith('<svg')) fail('icon.svg: not an SVG document')
  const svg = readFileSync(iconPath, 'utf8')
  // The SVG namespace URI is not an external reference; href/src/url() are.
  if (/(?:href|src)\s*=\s*["']https?:|url\(\s*["']?https?:/.test(svg)) {
    fail('icon.svg: external references are not allowed in icons')
  }
}

// 6. Module syntax. `.js`/`.mjs` are parsed with `node --check`; `.ts` files are
// imported instead, because `--check` does not strip type annotations while a
// real import does. Every checked module must be side-effect free at top level
// (CLI entries guard their body with `import.meta.main`).
const sources = [
  'index.js',
  'client.js',
  ...listSources(join(root, 'src')).map((file) => join('src', file)),
  ...['probe', 'bench'].flatMap((dir) => listSources(join(root, dir)).map((file) => join(dir, file))),
].filter((file) => /\.(?:m?js|ts)$/.test(file))

for (const file of sources) {
  const full = join(root, file)
  try {
    if (file.endsWith('.ts')) {
      await import(pathToFileURL(full).href)
    } else {
      execFileSync(process.execPath, ['--check', full], { stdio: 'pipe' })
    }
  } catch (error) {
    fail(`${file}: syntax error — ${String(error.stderr ?? error.message).split('\n')[0]}`)
  }
}

/** @param {string} dir @returns {string[]} */
function listSources(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry)
    return statSync(full).isDirectory() ? listSources(full).map((child) => join(entry, child)) : [entry]
  })
}

// 7. Tool schemas stay inside the enforced JSON Schema subset.
// The registry rejects anything else at registration time, which would surface
// as a failed plugin rather than an error here. Keep this list in sync with
// @deepseek-ai/dsh-tools/src/json-schema.ts.
const ALLOWED_KEYWORDS = new Set([
  'type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items',
  'enum', 'const', 'description', 'title', 'default', 'examples',
])
const SCALAR_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'null'])
const JSON_TYPES = new Set([...SCALAR_TYPES, 'object', 'array'])

/**
 * @param {unknown} node
 * @param {string} where
 */
function checkSchemaNode(node, where) {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    fail(`${where}: a schema node must be an object`)
    return
  }
  const schema = /** @type {Record<string, any>} */ (node)
  for (const key of Object.keys(schema)) {
    if (!ALLOWED_KEYWORDS.has(key)) fail(`${where}: unsupported JSON Schema keyword "${key}"`)
  }
  if ('type' in schema && !JSON_TYPES.has(schema.type)) fail(`${where}: unsupported type ${JSON.stringify(schema.type)}`)
  if ('type' in schema && 'oneOf' in schema) fail(`${where}: "type" and "oneOf" are mutually exclusive`)

  if ('oneOf' in schema) {
    if (!Array.isArray(schema.oneOf) || schema.oneOf.length < 2) fail(`${where}: oneOf needs at least two branches`)
    else schema.oneOf.forEach((branch, index) => checkSchemaNode(branch, `${where}.oneOf[${index}]`))
  }
  if ('properties' in schema) {
    if (schema.type !== 'object') fail(`${where}: properties requires type "object"`)
    for (const [key, child] of Object.entries(schema.properties)) checkSchemaNode(child, `${where}.properties.${key}`)
  }
  if ('required' in schema) {
    if (!Array.isArray(schema.required)) fail(`${where}: required must be an array`)
    else {
      if (schema.type !== 'object') fail(`${where}: required requires type "object"`)
      const declared = new Set(Object.keys(schema.properties ?? {}))
      for (const key of schema.required) {
        if (!declared.has(key)) fail(`${where}: required "${key}" is not declared in properties`)
      }
    }
  }
  if ('additionalProperties' in schema && typeof schema.additionalProperties !== 'boolean') {
    fail(`${where}: additionalProperties must be a boolean`)
  }
  if ('items' in schema) {
    if (schema.type !== 'array') fail(`${where}: items requires type "array"`)
    checkSchemaNode(schema.items, `${where}.items`)
  }
  if ('enum' in schema) {
    if (!SCALAR_TYPES.has(schema.type)) fail(`${where}: enum requires a scalar type`)
    if (!Array.isArray(schema.enum) || schema.enum.length === 0) fail(`${where}: enum must be a non-empty array`)
  }
  if ('const' in schema && !SCALAR_TYPES.has(schema.type)) fail(`${where}: const requires a scalar type`)
}

try {
  // 必须转成 file:// URL：Windows 下 `E:\...` 会被 ESM 加载器当成协议 `e:` 而报错。
  const { createVoiceStatusTool } = await import(pathToFileURL(join(root, 'src/tools/voice-status.mjs')).href)
  const tool = createVoiceStatusTool({ pkg, config: {}, env: {}, getState: () => 'idle' })
  if (tool.parameters?.type !== 'object') fail('voice_status: tool parameters must be an object schema')
  checkSchemaNode(tool.parameters, 'voice_status.parameters')
  checkSchemaNode(tool.output?.schema, 'voice_status.output.schema')
  if (typeof tool.output?.render !== 'function') fail('voice_status: output.render must be a function')
  if (typeof tool.execute !== 'function') fail('voice_status: execute must be a function')
} catch (error) {
  fail(`voice-status.mjs: could not build the tool definition — ${error.message}`)
}

// Report
for (const message of notes) console.log(`note: ${message}`)
if (failures.length > 0) {
  for (const message of failures) console.error(`FAIL ${message}`)
  console.error(`\n${failures.length} check(s) failed`)
  process.exit(1)
}
console.log(`ok — ${pkg.name}@${pkg.version}: manifest, patch, files, locale, icon, syntax`)
