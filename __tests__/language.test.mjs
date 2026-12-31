// Two languages: Turkish until one is chosen, English when it is, for the page, the problems the
// collector names and its log. No package needed. (node --test runs each file in its own process,
// so the language set here reaches no other test.)
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { L, getLanguage, setLanguage, loadLanguage, saveLanguage } from '../src/lang.mjs'
import { checkConfig } from '../src/config.mjs'
import { machineRow } from '../src/onoRow.mjs'
import { createController } from '../src/controller.mjs'
import { startPage } from '../src/pageServer.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const TURKISH = /[çğıöşüÇĞİÖŞÜ]/
const tmp = () => mkdtempSync(join(tmpdir(), 'lang-'))
const quiet = { log: () => {}, say: () => {} }
const engine = () => ({ status: () => ({ sources: [], tags: [], local: {}, ono: { machines: [], mesMachines: [] } }), latest: new Map(), stop: async () => {} })

// settings with something wrong in every part, so the check says as much as it can
const wrong = () => ({
  sources: [
    { id: 'a b', type: 'mqtt', url: 'http://x' },
    { id: 'plc', type: 'opcua', url: 'mqtt://x', securityMode: 'Sign', securityPolicy: 'None', samplingMs: 5, username: 'u' },
    { id: 'plc', type: 'opcua', url: 'opc.tcp://10.0.0.5:4840', securityMode: 'x', securityPolicy: 'y', username: 'u' },
    { id: 'q', type: 'other' },
  ],
  tags: [{ id: 't 1', source: 'nobody' }, { id: 'n', source: 'plc', nodeId: 'nsu=x;s=y', topic: 'a' }, { id: 'm', source: 'a b', topic: 'a/#', nodeId: 'i=1' }],
  local: { enabled: true, host: '0.0.0.0', port: 0, prefix: 'a b', username: 'u' },
  ono: { enabled: true, url: 'x', intervalMs: 5, machines: [{}, { id: 'M', fields: { nope: { tag: 't' }, status: { tag: 'zz', map: {} }, cycleCount: { value: 1 }, cycleTime: { tag: 'n', value: 2 } } }, { id: 'M' }, { id: 'N', fields: {} }] },
  app: { url: 'http://x' },
})
const good = () => ({
  sources: [{ id: 'line1', type: 'mqtt', url: 'mqtt://10.0.0.7:1883' }],
  tags: [{ id: 'press1.status', source: 'line1', topic: 'plant/press1/status' }],
  local: { enabled: true },
  ono: { enabled: true, url: 'https://api.example', token: 'k', factoryId: 'plant-x', machines: [{ id: 'PRESS1', fields: { status: { tag: 'press1.status' } } }] },
})

function call(port, { method = 'GET', path = '/', token, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body)
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: { Host: `127.0.0.1:${port}`, ...(token ? { 'X-Collector-Token': token } : {}), ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) } }, res => {
      const chunks = []
      res.on('data', d => chunks.push(d))
      res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let json = null; try { json = JSON.parse(text) } catch { /* not JSON */ } resolve({ status: res.statusCode, text, json }) })
    })
    req.on('error', reject)
    req.end(data ?? undefined)
  })
}

test('Turkish until a language is chosen', () => {
  assert.deepEqual(getLanguage(), { language: 'tr', chosen: false })
  assert.equal(L('bir', 'one'), 'bir')
  assert.equal(checkConfig({}).errors[0], 'sources: En az bir kaynak gerekli')
  assert.equal(loadLanguage(join(tmpdir(), 'no-such-folder-for-the-collector')), false)
  assert.equal(getLanguage().chosen, false)
})

test('a page opened before any choice is told no language, and its first word becomes the collector\'s', async () => {
  const dir = tmp(), cfgPath = join(dir, 'config.json')
  writeFileSync(cfgPath, JSON.stringify(good()))
  const controller = createController({ cfgPath, version: '3.4.0', ...quiet, startEngine: async () => engine() })
  await controller.boot()
  const page = await startPage({ controller, port: 0, staticDir: join(here, '..', 'page') })
  try {
    assert.match((await call(page.port)).text, /<meta name="collector-lang" content="">/)
    assert.match(controller.snapshot().warnings.join('\n'), /eşlenmemiş; bu makine/)
    // a request without the page's token changes nothing
    assert.equal((await call(page.port, { method: 'POST', path: '/api/language', body: { language: 'en' } })).status, 401)
    assert.equal(getLanguage().language, 'tr')
    const unknown = await call(page.port, { method: 'POST', path: '/api/language', token: page.token, body: { language: 'de' } })
    assert.equal(unknown.status, 400)
    assert.equal(existsSync(join(dir, 'collector-ui.json')), false)

    const chosen = await call(page.port, { method: 'POST', path: '/api/language', token: page.token, body: { language: 'en' } })
    assert.deepEqual([chosen.status, chosen.json], [200, { ok: true, language: 'en' }])
    assert.match((await call(page.port)).text, /<meta name="collector-lang" content="en">/)
    // kept beside the settings, and the settings file itself is untouched
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'collector-ui.json'), 'utf8')), { language: 'en' })
    assert.deepEqual(JSON.parse(readFileSync(cfgPath, 'utf8')), good())
    // what the check said at start is said again in the new language
    const warnings = controller.snapshot().warnings.join('\n')
    assert.match(warnings, /not mapped; this machine will not be sent/)
    assert.doesNotMatch(warnings, TURKISH)
    assert.equal((await call(page.port, { method: 'POST', path: '/api/apply', body: {} })).json.error, 'Unauthorized')
  } finally { await page.stop(); await controller.stop(); rmSync(dir, { recursive: true, force: true }) }
})

test('in English nothing the settings check says is left in Turkish', () => {
  assert.equal(setLanguage('en'), true)
  const { errors, warnings } = checkConfig(wrong())
  assert.ok(errors.length > 25, `only ${errors.length} errors`)
  assert.ok(warnings.length >= 2)
  for (const line of [...errors, ...warnings]) assert.doesNotMatch(line, TURKISH, line)
  assert.ok(errors.includes('sources[1].url: An address starting with opc.tcp:// is needed'))
  assert.ok(errors.includes('tags[1].nodeId: A node id is needed, for example "ns=2;s=Line1.Count" or "ns=3;i=1001"'))
  assert.ok(errors.includes('ono.machines[1].fields.status.tag: There is no tag named "zz"'))
  assert.equal(checkConfig({}).errors[0], 'sources: At least one source is needed')
  // the same settings say the same number of things in both
  setLanguage('tr')
  const tr = checkConfig(wrong())
  assert.deepEqual([tr.errors.length, tr.warnings.length], [errors.length, warnings.length])
  setLanguage('en')
})

test('a machine\'s problem is named in the chosen language', () => {
  const m = { id: 'P', fields: { status: { tag: 's', map: { run: 'Üretimde' } }, cycleCount: { tag: 'c' }, cycleTime: { value: 5 }, productionStart: { tag: 'p' } } }
  setLanguage('en')
  assert.equal(machineRow(m, new Map(), { factoryId: 'f' }).problem, 'no value yet from tag "s"')
  const latest = new Map([['s', { value: 'jam' }], ['c', { value: 1 }], ['p', { value: '2026-12-13T08:00:00Z' }]])
  assert.equal(machineRow(m, latest, { factoryId: 'f' }).problem, 'status value "jam" is not in the map')
  setLanguage('tr')
  assert.equal(machineRow(m, new Map(), { factoryId: 'f' }).problem, '"s" etiketinden henüz değer gelmedi')
})

test('the choice is read back at the next start, and an unknown one is ignored', () => {
  const dir = tmp()
  try {
    setLanguage('en'); saveLanguage(dir); setLanguage('tr')
    assert.equal(loadLanguage(dir), true)
    assert.equal(getLanguage().language, 'en')
    writeFileSync(join(dir, 'collector-ui.json'), JSON.stringify({ language: 'xx' }))
    assert.equal(loadLanguage(dir), false)
    assert.equal(getLanguage().language, 'en')
    assert.equal(setLanguage('TR'), false)
  } finally { setLanguage('tr'); rmSync(dir, { recursive: true, force: true }) }
})

// ── the files themselves ──
test('every text the page and the collector say has an English twin', () => {
  // A line with a Turkish letter in a string is either inside L(…) or one of these: the letters
  // a tag name is cleaned of, the status texts the server reads (data, not wording), the first
  // guess at a status value, and the language switch's own label.
  const allowed = /TR_MAP|const slug = |STATUS_TEXTS = |^\s*if \(\/\^\(|eşlenmemiş; bu makine\||'Türkçe'/
  const files = ['page/app.js', 'collector.mjs', ...['config', 'engine', 'controller', 'pageServer', 'pageDiscover', 'opcuaSource', 'mqttSource', 'localBroker', 'mqttOutput', 'onoOutput', 'onoRow', 'pageSecrets'].map(f => `src/${f}.mjs`)]
  let uses = 0
  for (const f of files) {
    const lines = readFileSync(join(here, '..', f), 'utf8').split('\n')
    for (const [i, line] of lines.entries()) {
      const code = line.replace(/\/\/.*$/, '')
      uses += (code.match(/\bL\(/g) ?? []).length
      if (/^\s*(\/\/|\*|\/\*)/.test(line) || !TURKISH.test(code) || allowed.test(code)) continue
      assert.match(code, /\bL\(/, `${f}:${i + 1} ${line.trim().slice(0, 90)}`)
    }
  }
  assert.ok(uses > 400, `only ${uses} texts`)
})

test('the page asks the collector which language it speaks, and falls back to the browser\'s', () => {
  const html = readFileSync(join(here, '..', 'page', 'index.html'), 'utf8')
  assert.match(html, /<meta name="collector-lang" content="__LANG__">/)
  const js = readFileSync(join(here, '..', 'page', 'app.js'), 'utf8')
  assert.match(js, /meta\[name="collector-lang"\]/)
  assert.match(js, /navigator\.language/)
  assert.match(js, /api\('\/api\/language', \{ language: LANG \}\)/)
})
