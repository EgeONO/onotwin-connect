// The collector's page: what it may be told, what it may tell, and that changing the settings
// from it never leaves two collectors running. No package needed.
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { redact, restore, withoutSecrets, maskUrl, isKeep } from '../src/pageSecrets.mjs'
import { createController, pageSettings, DEFAULT_PAGE_PORT } from '../src/controller.mjs'
import { startPage } from '../src/pageServer.mjs'
import { fieldsOf } from '../src/pageDiscover.mjs'
import { loop } from '../src/plant.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const wait = ms => new Promise(r => setTimeout(r, ms))
const KEY = 'ock_' + 'k'.repeat(43)
const KEEP = { $keep: true }
const tmp = () => mkdtempSync(join(tmpdir(), 'page-'))

const settings = (over = {}) => ({
  sources: [{ id: 'hat1', type: 'mqtt', url: 'mqtt://10.0.0.7:1883', username: 'okuyucu', password: 'kaynak-sifresi' }],
  tags: [{ id: 'pres1.durum', source: 'hat1', topic: 'fabrika/pres1/durum', field: 'status' }, { id: 'pres1.sayac', source: 'hat1', topic: 'fabrika/pres1/durum', field: 'count' }, { id: 'pres1.is', source: 'hat1', topic: 'fabrika/pres1/is' }],
  local: { enabled: true, host: '127.0.0.1', port: 18883, prefix: 'onotwin' },
  ono: {
    enabled: true, url: 'https://api.example', token: KEY, factoryId: 'plant-b', intervalMs: 60000,
    machines: [{ id: 'PRES1', fields: { status: { tag: 'pres1.durum', map: { running: 'Üretimde', stopped: 'Duruşta (Belirsiz Duruş)' } }, cycleCount: { tag: 'pres1.sayac' }, cycleTime: { value: 12 }, productionStart: { tag: 'pres1.is' } } }],
  },
  app: { url: 'https://app.example/functions/v1/collector-config', key: KEY, factoryId: 'uuid-1' },
  ...over,
})

// ── secrets ──
test('no password, key or token goes to the page', () => {
  const raw = settings({ local: { enabled: true, host: '0.0.0.0', port: 18883, prefix: 'onotwin', username: 'studio', password: 'yerel-sifre' } })
  raw.sources.push({ id: 'broker2', type: 'mqtt', url: 'mqtt://kullanici:adres-sifresi@10.0.0.8:1883' })
  raw.sources.push({ id: 'enerji', type: 'energy-rest', url: 'http://10.0.0.9/api', auth: { tokenUrl: 'http://10.0.0.9/token', username: 'u', password: 'enerji-sifresi' }, tagSource: { url: 'https://app.example/x', key: KEY } })
  const shown = JSON.stringify(redact(raw))
  for (const secret of ['kaynak-sifresi', 'yerel-sifre', 'adres-sifresi', 'enerji-sifresi', KEY]) assert.equal(shown.includes(secret), false, secret)
  const r = redact(raw)
  assert.ok(isKeep(r.sources[0].password) && isKeep(r.ono.token) && isKeep(r.app.key) && isKeep(r.local.password) && isKeep(r.sources[2].auth.password) && isKeep(r.sources[2].tagSource.key))
  assert.equal(r.sources[1].url, 'mqtt://kullanici:***@10.0.0.8:1883')
  assert.equal(r.sources[0].username, 'okuyucu')                      // a user name is not a secret
  assert.equal(raw.sources[0].password, 'kaynak-sifresi')              // the settings themselves are untouched
  // the file for someone else: empty where a secret was
  const out = withoutSecrets(raw)
  assert.equal(out.sources[0].password, '')
  assert.equal(out.ono.token, '')
  assert.equal(JSON.stringify(out).includes('sifre'), false)
  assert.equal(maskUrl('mqtt://10.0.0.7:1883'), null)
  assert.equal(maskUrl('mqtt://user@10.0.0.7:1883'), null)
})

test('what the page sends back unchanged becomes the saved settings again', () => {
  const raw = settings()
  raw.sources.push({ id: 'broker2', type: 'mqtt', url: 'mqtt://kullanici:adres-sifresi@10.0.0.8:1883' })
  const { config, errors } = restore(redact(raw), raw)
  assert.deepEqual(errors, [])
  assert.deepEqual(config, raw)
})

test('a kept secret is never handed to a changed address', () => {
  const raw = settings()
  raw.sources.push({ id: 'broker2', type: 'mqtt', url: 'mqtt://kullanici:adres-sifresi@10.0.0.8:1883' })
  // the source's address changes, its password is left "as saved"
  let page = redact(raw); page.sources[0].url = 'mqtt://baska-yer.example:1883'
  let r = restore(page, raw)
  assert.ok(r.errors.some(e => /hat1.*adres değişti/i.test(e)))
  assert.equal(JSON.stringify(r.config).includes('kaynak-sifresi'), false)
  // the server's address changes, the key is left "as saved"
  page = redact(raw); page.ono.url = 'https://baska-yer.example'
  r = restore(page, raw)
  assert.ok(r.errors.some(e => /OnoTwin sunucusu/.test(e)))
  assert.notEqual(r.config.ono.token, KEY)
  // the app's address
  page = redact(raw); page.app.url = 'https://baska-yer.example/x'
  assert.ok(restore(page, raw).errors.some(e => /Uygulamadaki ayarlar/.test(e)))
  // an address with a masked password, pointed elsewhere
  page = redact(raw); page.sources[1].url = 'mqtt://kullanici:***@baska-yer.example:1883'
  r = restore(page, raw)
  assert.ok(r.errors.some(e => /broker2/.test(e)))
  assert.equal(JSON.stringify(r.config).includes('adres-sifresi'), false)
  // a renamed source has nothing saved under its new name
  page = redact(raw); page.sources[0].id = 'yeni-ad'
  assert.ok(restore(page, raw).errors.some(e => /Kayıtlı bir değer yok/.test(e)))
  // a trailing slash on the server address is the same address
  page = redact(raw); page.ono.url = 'https://api.example/'
  assert.deepEqual(restore(page, raw).errors, [])
  // a marker where no secret lives is refused
  page = redact(raw); page.tags[0].topic = KEEP
  assert.ok(restore(page, raw).errors.some(e => /saklı bir değer olamaz/.test(e)))
  // with nothing saved at all (a first setup) a marker fills nothing in
  assert.ok(restore(redact(raw), null).errors.length >= 3)
})

test('a newly typed secret replaces the saved one', () => {
  const raw = settings()
  const page = redact(raw)
  page.sources[0].password = 'yeni-sifre'
  page.sources[0].url = 'mqtt://10.0.0.99:1883'      // with a new password the address may change
  const { config, errors } = restore(page, raw)
  assert.deepEqual(errors, [])
  assert.equal(config.sources[0].password, 'yeni-sifre')
  assert.equal(config.ono.token, KEY)
})

// ── the page's own settings ──
test('the page is on unless turned off; its port is checked', () => {
  assert.deepEqual(pageSettings(null), { enabled: true, port: DEFAULT_PAGE_PORT, errors: [] })
  assert.equal(pageSettings({ ui: { enabled: false } }).enabled, false)
  assert.equal(pageSettings({ ui: { port: 19000 } }).port, 19000)
  assert.equal(pageSettings({ ui: { port: '80' } }).errors.length, 1)
})

// ── changing the settings ──
function fakeEngines() {
  const events = []
  let n = 0, failNext = null, live = 0
  const startEngine = async ({ config }) => {
    const id = ++n
    if (failNext) { const e = failNext; failNext = null; events.push(`fail ${id}`); throw new Error(e) }
    assert.equal(live, 0, 'an engine starts only when none is running')
    live++
    events.push(`start ${id} (${config.tags.length} tags)`)
    return { status: () => ({ engine: id }), latest: new Map([['pres1.durum', { value: 'running', at: 'now' }], ['pres1.sayac', { value: 7, at: 'now' }], ['pres1.is', { value: '2026-12-08T06:00:00Z', at: 'now' }]]), stop: async () => { await wait(20); live--; events.push(`stop ${id}`) } }
  }
  return { events, startEngine, failNextWith: msg => { failNext = msg } }
}
const quiet = { log: () => {}, say: () => {} }

test('with no file the collector waits to be set up; the first save writes the file and starts it', async () => {
  const dir = tmp(), cfgPath = join(dir, 'config.json'), f = fakeEngines()
  try {
    const c = createController({ cfgPath, version: '3.0.0', ...quiet, startEngine: f.startEngine })
    assert.equal(await c.boot(), 'setup')
    assert.deepEqual(c.settings().config, null)
    assert.equal(c.snapshot().status, null)
    // a wrong draft changes nothing
    const bad = await c.apply({ sources: [], tags: [] })
    assert.equal(bad.ok, false)
    assert.ok(bad.errors.length > 0)
    assert.equal(existsSync(cfgPath), false)
    assert.deepEqual(f.events, [])
    const ok = await c.apply(settings())
    assert.deepEqual([ok.ok, ok.errors], [true, []])
    assert.deepEqual(JSON.parse(readFileSync(cfgPath, 'utf8')), settings())
    assert.equal(c.snapshot().phase, 'running')
    assert.deepEqual(f.events, ['start 1 (3 tags)'])
    assert.equal(existsSync(join(dir, 'config.backup.json')), false)   // there was nothing to keep
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a save stops the running collector before the new one starts, keeps the secrets and the old file', async () => {
  const dir = tmp(), cfgPath = join(dir, 'config.json'), f = fakeEngines()
  try {
    writeFileSync(cfgPath, JSON.stringify(settings()))
    const c = createController({ cfgPath, version: '3.0.0', ...quiet, startEngine: f.startEngine })
    assert.equal(await c.boot(), 'running')
    const draft = c.settings().config
    assert.equal(JSON.stringify(draft).includes(KEY), false)
    draft.tags.push({ id: 'firin1.sicaklik', source: 'hat1', topic: 'fabrika/firin1/sicaklik' })
    draft.futureKey = { kept: true }                                    // something this version does not know
    assert.deepEqual(c.check(draft).errors, [])
    const r = await c.apply(draft)
    assert.equal(r.ok, true)
    assert.deepEqual(f.events, ['start 1 (3 tags)', 'stop 1', 'start 2 (4 tags)'])
    const written = JSON.parse(readFileSync(cfgPath, 'utf8'))
    assert.equal(written.sources[0].password, 'kaynak-sifresi')
    assert.equal(written.ono.token, KEY)
    assert.equal(written.tags.length, 4)
    assert.deepEqual(written.futureKey, { kept: true })
    assert.equal('plant' in written || 'tagSources' in written, false)  // the file form, not the checked one
    assert.equal(written.ono.machines[0].missing, undefined)
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'config.backup.json'), 'utf8')), settings())
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('settings that cannot start: the old ones run again and the file is untouched', async () => {
  const dir = tmp(), cfgPath = join(dir, 'config.json'), f = fakeEngines()
  try {
    writeFileSync(cfgPath, JSON.stringify(settings()))
    const before = readFileSync(cfgPath, 'utf8')
    const c = createController({ cfgPath, version: '3.0.0', ...quiet, startEngine: f.startEngine })
    await c.boot()
    const draft = c.settings().config
    draft.local.port = 18999
    f.failNextWith('yerleşik sunucu açılamadı: 127.0.0.1:18999 başka bir program tarafından kullanılıyor')
    const r = await c.apply(draft)
    assert.equal(r.ok, false)
    assert.equal(r.restored, true)
    assert.match(r.errors[0], /18999/)
    assert.deepEqual(f.events, ['start 1 (3 tags)', 'stop 1', 'fail 2', 'start 3 (3 tags)'])
    assert.equal(readFileSync(cfgPath, 'utf8'), before)
    assert.equal(c.snapshot().phase, 'running')
    assert.equal(c.settings().config.local.port, 18883)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('two saves at once run one after the other', async () => {
  const dir = tmp(), cfgPath = join(dir, 'config.json'), f = fakeEngines()
  try {
    writeFileSync(cfgPath, JSON.stringify(settings()))
    const c = createController({ cfgPath, version: '3.0.0', ...quiet, startEngine: f.startEngine })
    await c.boot()
    const a = c.settings().config, b = c.settings().config
    a.local.prefix = 'bir'; b.local.prefix = 'iki'
    const [ra, rb] = await Promise.all([c.apply(a), c.apply(b)])
    assert.deepEqual([ra.ok, rb.ok], [true, true])
    assert.deepEqual(f.events, ['start 1 (3 tags)', 'stop 1', 'start 2 (3 tags)', 'stop 2', 'start 3 (3 tags)'])   // fakeEngines asserts none overlap
    assert.equal(JSON.parse(readFileSync(cfgPath, 'utf8')).local.prefix, 'iki')
    await c.stop()
    assert.equal(f.events.at(-1), 'stop 3')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('the first collector\'s file is shown, never rewritten; only a whole new file may take its place', async () => {
  const dir = tmp(), cfgPath = join(dir, 'config.json'), f = fakeEngines()
  const first = {
    soap: { host: '10.0.0.5', port: 4024, path: '/Service.svc', action: 'http://mes.example/Op', ns: 'http://mes.example/', param: 'MachineCode' },
    api: { url: 'https://api.example', token: 'server-token' }, factoryId: 'plant-x', machines: [{ id: 'PRES1', workcenterRef: 'WC1' }],
  }
  try {
    writeFileSync(cfgPath, JSON.stringify(first))
    const before = readFileSync(cfgPath, 'utf8')
    const c = createController({ cfgPath, version: '3.0.0', ...quiet, startEngine: f.startEngine })
    assert.equal(await c.boot(), 'running')
    assert.deepEqual([c.settings().readOnly, c.settings().config], [true, null])   // nothing of it goes to the page
    assert.equal(c.snapshot().readOnly, true)
    const r = await c.apply(settings())
    assert.equal(r.ok, false)
    assert.equal(readFileSync(cfgPath, 'utf8'), before)
    assert.deepEqual(f.events, ['start 1 (0 tags)'])
    // a whole file loaded by the user replaces it; the old one is kept beside it
    const again = await c.apply(settings(), { replace: true })
    assert.equal(again.ok, true)
    assert.equal(readFileSync(join(dir, 'config.backup.json'), 'utf8'), before)
    assert.equal(c.settings().readOnly, false)
    // and a first collector's file can be loaded as it is, into an empty collector
    const dir2 = tmp()
    try {
      const c2 = createController({ cfgPath: join(dir2, 'config.json'), version: '3.0.0', ...quiet, startEngine: fakeEngines().startEngine })
      await c2.boot()
      assert.equal((await c2.apply(first, { replace: true })).ok, true)
      assert.deepEqual(JSON.parse(readFileSync(join(dir2, 'config.json'), 'utf8')), first)
    } finally { rmSync(dir2, { recursive: true, force: true }) }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a file with errors: the collector does not start, and says why', async () => {
  const dir = tmp(), cfgPath = join(dir, 'config.json'), f = fakeEngines()
  try {
    writeFileSync(cfgPath, '{ not json')
    let c = createController({ cfgPath, version: '3.0.0', ...quiet, startEngine: f.startEngine })
    assert.equal(await c.boot(), 'invalid')
    assert.match(c.snapshot().errors[0], /okunamadı/)
    writeFileSync(cfgPath, JSON.stringify(settings({ tags: [] })))
    c = createController({ cfgPath, version: '3.0.0', ...quiet, startEngine: f.startEngine })
    assert.equal(await c.boot(), 'invalid')
    assert.ok(c.snapshot().errors.length > 0)
    assert.deepEqual(f.events, [])
    // it can be put right from the page
    const draft = c.settings().config
    draft.tags = settings().tags
    assert.equal((await c.apply(draft)).ok, true)
    f.failNextWith('port dolu')
    writeFileSync(cfgPath, JSON.stringify(settings()))
    c = createController({ cfgPath, version: '3.0.0', ...quiet, startEngine: f.startEngine })
    assert.equal(await c.boot(), 'failed')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('the row a machine would send now, from what is being read', async () => {
  const dir = tmp(), cfgPath = join(dir, 'config.json'), f = fakeEngines()
  try {
    writeFileSync(cfgPath, JSON.stringify(settings()))
    const c = createController({ cfgPath, version: '3.0.0', ...quiet, startEngine: f.startEngine })
    await c.boot()
    const m = settings().ono.machines[0]
    const { row } = c.previewRow(m)
    assert.deepEqual([row.status, row.cycleCount, row.cycleTime, row.productionStart], ['Üretimde', 7, 12, '2026-12-08T06:00:00.000Z'])
    assert.match(c.previewRow({ id: 'X', fields: { status: { tag: 'pres1.durum', map: { other: 'Boşta' } } } }).problem, /eşlemede yok/)
    assert.match(c.previewRow({ id: 'X', fields: { cycleCount: { tag: 'yok' } } }).problem, /henüz değer gelmedi/)
    assert.deepEqual(Object.keys(c.previewRow({ id: 'X', fields: { bogus: { tag: 'pres1.sayac' }, cycleCount: 'x' } }).row).includes('bogus'), false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a status sent as it is: saved without a map, and previewed as the source gave it', async () => {
  const dir = tmp(), cfgPath = join(dir, 'config.json'), f = fakeEngines()
  try {
    writeFileSync(cfgPath, JSON.stringify(settings()))
    const c = createController({ cfgPath, version: '3.3.0', ...quiet, startEngine: f.startEngine })
    await c.boot()
    const draft = c.settings().config
    delete draft.ono.machines[0].fields.status.map
    assert.deepEqual(c.check(draft).errors, [])
    assert.equal((await c.apply(draft)).ok, true)
    const saved = JSON.parse(readFileSync(cfgPath, 'utf8')).ono.machines[0]
    assert.equal('map' in saved.fields.status, false)
    assert.equal('map' in c.settings().config.ono.machines[0].fields.status, false)
    assert.equal(c.previewRow(saved).row.status, 'running')
    // a map that is there and empty is still refused, and the file keeps what it had
    const empty = c.settings().config
    empty.ono.machines[0].fields.status.map = {}
    assert.match(c.check(empty).errors.join('\n'), /status\.map: Eşleme boş/)
    assert.equal((await c.apply(empty)).ok, false)
    assert.equal('map' in JSON.parse(readFileSync(cfgPath, 'utf8')).ono.machines[0].fields.status, false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// ── the page's server ──
function call(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body)
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: { Host: `127.0.0.1:${port}`, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers } }, res => {
      const chunks = []
      res.on('data', d => chunks.push(d))
      res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let json = null; try { json = JSON.parse(text) } catch { /* not JSON */ } resolve({ status: res.statusCode, headers: res.headers, text, json }) })
    })
    req.on('error', reject)
    req.end(data ?? undefined)
  })
}
async function pageOver(raw) {
  const dir = tmp(), cfgPath = join(dir, 'config.json'), f = fakeEngines()
  if (raw) writeFileSync(cfgPath, JSON.stringify(raw))
  const controller = createController({ cfgPath, version: '3.0.0', ...quiet, startEngine: f.startEngine })
  await controller.boot()
  const looks = []
  const discover = {
    listenMqtt: async (source, o) => { looks.push({ kind: 'mqtt', source, o }); return { topics: [{ topic: 'a/b', sample: '1', fields: [], count: 1 }], seconds: 6 } },
    browseOpcua: async (source, o) => { looks.push({ kind: 'opcua', source, o }); return { nodes: [] } },
    testSource: async (source, o) => { looks.push({ kind: 'test', source, o }); if (source.host === '10.0.0.99') throw new Error('connect ECONNREFUSED 10.0.0.99:502'); return { detail: 'Bağlandı' } },
  }
  const page = await startPage({ controller, port: 0, staticDir: join(here, '..', 'page'), recentLog: () => [{ at: 'now', msg: 'bir satır' }], discover })
  return { dir, cfgPath, controller, page, looks, events: f.events, close: async () => { await page.stop(); await controller.stop(); rmSync(dir, { recursive: true, force: true }) } }
}

test('the page is served to this computer only, with nothing another site could use', async () => {
  const t = await pageOver(settings())
  try {
    assert.equal(t.page.url, `http://127.0.0.1:${t.page.port}`)
    const home = await call(t.page.port)
    assert.equal(home.status, 200)
    assert.ok(home.text.includes(`content="${t.page.token}"`))
    assert.equal(home.text.includes('__TOKEN__'), false)
    assert.match(home.headers['content-security-policy'], /default-src 'self'/)
    assert.match(home.headers['content-security-policy'], /frame-ancestors 'none'/)
    assert.equal(home.headers['cache-control'], 'no-store')
    assert.equal(home.headers['access-control-allow-origin'], undefined)
    assert.equal((await call(t.page.port, { path: '/app.js' })).status, 200)
    assert.equal((await call(t.page.port, { path: '/app.css' })).status, 200)
    assert.equal((await call(t.page.port, { path: '/../collector.mjs' })).status, 404)
    assert.equal((await call(t.page.port, { path: '/config.json' })).status, 404)
    // another name pointed at this computer (DNS rebinding)
    assert.equal((await call(t.page.port, { headers: { Host: `evil.example:${t.page.port}` } })).status, 403)
    assert.equal((await call(t.page.port, { headers: { Host: '127.0.0.1' } })).status, 403)
    assert.equal((await call(t.page.port, { headers: { Host: `localhost:${t.page.port}` } })).status, 200)
    // the page has no inline script or style, and asks for nothing from outside
    assert.equal(/<script(?![^>]*\bsrc=)/.test(home.text), false)
    assert.equal(/\sstyle=/.test(home.text), false)
    assert.equal(/https?:\/\/(?!127\.0\.0\.1)/.test(home.text + readFileSync(join(here, '..', 'page', 'app.css'), 'utf8')), false)
  } finally { await t.close() }
})

test('every /api call needs the token, from this page only', async () => {
  const t = await pageOver(settings())
  const tok = { 'X-Collector-Token': t.page.token }
  try {
    assert.equal((await call(t.page.port, { path: '/api/state' })).status, 401)
    assert.equal((await call(t.page.port, { path: '/api/state', headers: { 'X-Collector-Token': 'x'.repeat(t.page.token.length) } })).status, 401)
    assert.equal((await call(t.page.port, { path: '/api/config', headers: { 'X-Collector-Token': '' } })).status, 401)
    const ok = await call(t.page.port, { path: '/api/state', headers: tok })
    assert.equal(ok.status, 200)
    assert.deepEqual([ok.json.phase, ok.json.version, ok.json.log.length], ['running', '3.0.0', 1])
    // the token alone is not enough from another origin
    assert.equal((await call(t.page.port, { path: '/api/state', headers: { ...tok, Origin: 'https://evil.example' } })).status, 403)
    assert.equal((await call(t.page.port, { path: '/api/state', headers: { ...tok, 'Sec-Fetch-Site': 'cross-site' } })).status, 403)
    assert.equal((await call(t.page.port, { path: '/api/state', headers: { ...tok, Origin: `http://127.0.0.1:${t.page.port}`, 'Sec-Fetch-Site': 'same-origin' } })).status, 200)
    // a form post cannot change anything: JSON only
    assert.equal((await call(t.page.port, { method: 'POST', path: '/api/apply', headers: { ...tok, 'Content-Type': 'text/plain' }, body: '{}' })).status, 415)
    assert.equal((await call(t.page.port, { method: 'POST', path: '/api/apply', headers: tok, body: '{ not json' })).status, 400)
    assert.equal((await call(t.page.port, { method: 'POST', path: '/api/apply', headers: tok, body: JSON.stringify({ config: { pad: 'x'.repeat(1100 * 1024) } }) }).catch(() => ({ status: 413 }))).status, 413)
    assert.equal((await call(t.page.port, { method: 'DELETE', path: '/api/config', headers: tok })).status, 405)
    assert.equal((await call(t.page.port, { path: '/api/nowhere', headers: tok })).status, 404)
    assert.deepEqual(t.events, ['start 1 (3 tags)'])   // none of it restarted anything
  } finally { await t.close() }
})

test('through the page: the settings without secrets, a check, a save', async () => {
  const t = await pageOver(settings())
  const tok = { 'X-Collector-Token': t.page.token }
  try {
    const got = await call(t.page.port, { path: '/api/config', headers: tok })
    assert.equal(got.text.includes(KEY) || got.text.includes('kaynak-sifresi'), false)
    assert.deepEqual(got.json.meta.required, ['status', 'cycleCount', 'cycleTime', 'productionStart'])
    assert.ok(got.json.meta.noConstant.includes('status'))
    const draft = got.json.config
    draft.tags[0].topic = 'a/+/b'
    const bad = await call(t.page.port, { method: 'POST', path: '/api/check', headers: tok, body: { config: draft } })
    assert.ok(bad.json.errors.some(e => /"\+" ve "#"/.test(e)))
    draft.tags[0].topic = 'fabrika/pres1/yeni'
    const saved = await call(t.page.port, { method: 'POST', path: '/api/apply', headers: tok, body: { config: draft } })
    assert.equal(saved.json.ok, true)
    const file = JSON.parse(readFileSync(t.cfgPath, 'utf8'))
    assert.equal(file.tags[0].topic, 'fabrika/pres1/yeni')
    assert.equal(file.ono.token, KEY)
    const row = await call(t.page.port, { method: 'POST', path: '/api/preview-row', headers: tok, body: { machine: draft.ono.machines[0] } })
    assert.equal(row.json.row.status, 'Üretimde')
    assert.equal((await call(t.page.port, { path: '/api/state', headers: tok })).text.includes(KEY), false)
  } finally { await t.close() }
})

test('a connection test of a source: what is on the page, checked first, with its saved password only at its saved address', async () => {
  const t = await pageOver(settings())
  const tok = { 'X-Collector-Token': t.page.token }
  const test = source => call(t.page.port, { method: 'POST', path: '/api/test-source', headers: tok, body: { source } })
  try {
    const saved = (await call(t.page.port, { path: '/api/config', headers: tok })).json.config.sources[0]
    const ok = await test(saved)
    assert.deepEqual(ok.json, { ok: true, detail: 'Bağlandı' })
    assert.deepEqual([t.looks[0].kind, t.looks[0].source.password, t.looks[0].o.dataDir], ['test', 'kaynak-sifresi', t.dir])
    assert.equal(ok.text.includes('kaynak-sifresi'), false)
    // pointed somewhere else, the saved password does not go along and nothing is tried
    assert.match((await test({ ...saved, url: 'mqtt://evil.example:1883' })).json.error, /adres değişti/i)
    // a source not saved yet is tested with what was typed
    assert.equal((await test({ id: 'yeni', type: 'modbus', host: '10.0.0.40', port: 502 })).json.ok, true)
    assert.equal(t.looks.length, 2)
    // what the check finds wrong is said without a try, and without the settings file's own names
    const wrong = (await test({ id: 'yeni', type: 'modbus', host: '', port: 502 })).json.error
    assert.match(wrong, /IP adresi/)
    assert.equal(/sources\[|host:/.test(wrong), false)
    assert.match((await test({ id: 'x', type: 'mqtt', url: 'file:///etc/passwd' })).json.error, /mqtt:\/\//)
    assert.match((await test({ id: 'x', type: 'energy-rest', url: 'https://a.example' })).json.error, /denenmez/)
    assert.equal(t.looks.length, 2)
    // a source that cannot be reached: its own error, as an answer the page can show
    assert.match((await test({ id: 'yeni', type: 'modbus', host: '10.0.0.99', port: 502 })).json.error, /ECONNREFUSED/)
    // no token, no test
    assert.equal((await call(t.page.port, { method: 'POST', path: '/api/test-source', headers: { 'X-Collector-Token': 'wrong' }, body: { source: saved } })).status, 401)
    assert.match(readFileSync(join(here, '..', 'page', 'app.js'), 'utf8'), /'\/api\/test-source'/)
  } finally { await t.close() }
})

test('a look at a source: with its saved password only at its saved address, one at a time', async () => {
  const t = await pageOver(settings())
  const tok = { 'X-Collector-Token': t.page.token }
  try {
    const source = (await call(t.page.port, { path: '/api/config', headers: tok })).json.config.sources[0]
    const ok = await call(t.page.port, { method: 'POST', path: '/api/discover/mqtt', headers: tok, body: { source, seconds: 4 } })
    assert.equal(ok.json.topics[0].topic, 'a/b')
    assert.equal(t.looks[0].source.password, 'kaynak-sifresi')
    assert.equal(ok.text.includes('kaynak-sifresi'), false)
    // pointed somewhere else, the saved password does not go along
    const moved = await call(t.page.port, { method: 'POST', path: '/api/discover/mqtt', headers: tok, body: { source: { ...source, url: 'mqtt://evil.example:1883' } } })
    assert.match(moved.json.error, /adres değişti/i)
    assert.equal(t.looks.length, 1)
    // the wrong kind of address, or the wrong kind of source
    assert.match((await call(t.page.port, { method: 'POST', path: '/api/discover/opcua', headers: tok, body: { source } })).json.error, /geçerli değil/)
    assert.match((await call(t.page.port, { method: 'POST', path: '/api/discover/mqtt', headers: tok, body: { source: { id: 'x', type: 'mqtt', url: 'file:///etc/passwd' } } })).json.error, /geçerli değil/)
    assert.match((await call(t.page.port, { method: 'POST', path: '/api/discover/mqtt', headers: tok, body: { source: { id: 'x', type: 'mqtt', url: 'http://10.0.0.1/' } } })).json.error, /geçerli değil/)
    assert.equal(t.looks.length, 1)
    // a source not saved yet can be looked at with what was typed
    const fresh = await call(t.page.port, { method: 'POST', path: '/api/discover/opcua', headers: tok, body: { source: { id: 'plc9', type: 'opcua', url: 'opc.tcp://10.0.0.30:4840', username: 'u', password: 'p' }, nodeId: 'ns=2;s=Hat' } })
    assert.deepEqual(fresh.json.nodes, [])
    assert.deepEqual([t.looks[1].kind, t.looks[1].source.password, t.looks[1].o.nodeId], ['opcua', 'p', 'ns=2;s=Hat'])
  } finally { await t.close() }
})

test('with no settings yet the page still answers, in its setup state', async () => {
  const t = await pageOver(null)
  const tok = { 'X-Collector-Token': t.page.token }
  try {
    const st = (await call(t.page.port, { path: '/api/state', headers: tok })).json
    assert.deepEqual([st.phase, st.status, st.readOnly], ['setup', null, false])
    assert.deepEqual((await call(t.page.port, { path: '/api/config', headers: tok })).json.exists, false)
    const first = settings(); delete first.app
    assert.equal((await call(t.page.port, { method: 'POST', path: '/api/apply', headers: tok, body: { config: first } })).json.ok, true)
    assert.equal((await call(t.page.port, { path: '/api/state', headers: tok })).json.phase, 'running')
  } finally { await t.close() }
})

test('a port already taken is said in plain words', async () => {
  const t = await pageOver(null)
  try {
    await assert.rejects(startPage({ controller: t.controller, port: t.page.port, staticDir: join(here, '..', 'page') }), /başka bir program tarafından kullanılıyor.*ui\.port/)
  } finally { await t.close() }
})

// ── stopping: nothing may still be sending when the next collector starts ──
test('a stopped loop lets its round end, starts no other, and says when it has ended', async () => {
  let rounds = 0, ended = 0
  const stop = loop('T', () => 1000, async () => { rounds++; await wait(150); ended++ }, () => {})
  await wait(30)
  const done = stop()
  assert.equal(ended, 0)                 // the round is still in flight
  await done
  assert.equal(ended, 1)
  await wait(1300)
  assert.equal(rounds, 1)
})

// ── what a look at a source shows ──
test('the fields inside a JSON message, a few levels deep', () => {
  assert.deepEqual(fieldsOf({ status: 'running', count: 5, spindle: { speed: 1450, load: { pct: 40 } }, values: [3, 4] }), [
    { field: 'status', value: 'running' }, { field: 'count', value: 5 }, { field: 'spindle.speed', value: 1450 }, { field: 'spindle.load.pct', value: 40 }, { field: 'values.0', value: 3 }, { field: 'values.1', value: 4 },
  ])
  assert.deepEqual(fieldsOf(42), [])
  assert.equal(fieldsOf(Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`k${i}`, i]))).length, 40)
})
