// The values over HTTP (src/valuesApi.mjs), really opened on this computer, and its settings.
// No package needed.
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startValuesApi } from '../src/valuesApi.mjs'
import { checkConfig } from '../src/config.mjs'
import { redact, restore, withoutSecrets, isKeep } from '../src/pageSecrets.mjs'

const kit = join(dirname(fileURLToPath(import.meta.url)), '..')
const example = () => JSON.parse(readFileSync(join(kit, 'config.example.json'), 'utf8'))
const KEY = 'bir-deneme-anahtari-0123'
const AT = '2026-12-08T10:15:00.000Z'

/** One request, with the headers as given (fetch would not let a test write Host). */
function ask(port, path, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, res => {
      const chunks = []
      res.on('data', d => chunks.push(d))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let body = null
        try { body = JSON.parse(text) } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, body, text })
      })
    })
    req.on('error', reject)
    req.end()
  })
}
const start = (api = {}, latest = new Map()) => startValuesApi({ api: { host: '127.0.0.1', port: 0, key: null, ...api }, tagIds: ['pres1.sayac', 'pres1.durum'], latest, version: '0.0.0' })

test('every tag and one tag are read as they are now; a tag with no reading is empty, an unknown one is not there', async () => {
  const latest = new Map([['pres1.sayac', { value: 41, at: AT }]])
  const api = await start({}, latest)
  try {
    const all = await ask(api.port, '/values')
    assert.equal(all.status, 200)
    assert.match(all.headers['content-type'], /^application\/json/)
    assert.deepEqual(all.body, { values: [{ tag: 'pres1.sayac', value: 41, at: AT }, { tag: 'pres1.durum', value: null, at: null }] })
    assert.deepEqual((await ask(api.port, '/values/pres1.sayac')).body, { tag: 'pres1.sayac', value: 41, at: AT })
    assert.deepEqual((await ask(api.port, '/values/pres1.durum')).body, { tag: 'pres1.durum', value: null, at: null })
    assert.equal((await ask(api.port, '/values/yok')).status, 404)
    assert.equal((await ask(api.port, '/values/%E0%A4%A')).status, 404, 'an address that cannot be read is no tag')
    assert.equal((await ask(api.port, '/config')).status, 404)
    assert.equal((await ask(api.port, '/')).body.values, '/values')

    // the map is read at each request: a new reading shows, a dropped source's value goes
    latest.set('pres1.durum', { value: 'Üretimde', at: AT })
    latest.delete('pres1.sayac')
    assert.deepEqual((await ask(api.port, '/values/')).body, { values: [{ tag: 'pres1.sayac', value: null, at: null }, { tag: 'pres1.durum', value: 'Üretimde', at: AT }] })
  } finally { await api.stop() }
})

test('nothing but GET is taken, and no answer can be read by a page of another site', async () => {
  const api = await start()
  try {
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
      const r = await ask(api.port, '/values', { method })
      assert.equal(r.status, 405, method)
      assert.equal(r.headers.allow, 'GET')
    }
    const r = await ask(api.port, '/values', { headers: { Origin: 'https://baska.example' } })
    assert.equal(r.status, 200)
    for (const name of Object.keys(r.headers)) assert.doesNotMatch(name, /^access-control-/i)
    assert.equal(r.headers['cache-control'], 'no-store')
    // another site's name pointed at this computer
    assert.equal((await ask(api.port, '/values', { headers: { Host: `baska.example:${api.port}` } })).status, 403)
    assert.equal((await ask(api.port, '/values', { headers: { Host: `localhost:${api.port}` } })).status, 200)
  } finally { await api.stop() }
})

test('with a key every request must carry it, in a header', async () => {
  const lines = []
  const api = await startValuesApi({ api: { host: '127.0.0.1', port: 0, key: KEY }, tagIds: ['a'], latest: new Map(), version: '0.0.0', log: (ctx, msg) => lines.push(msg) })
  try {
    const none = await ask(api.port, '/values')
    assert.equal(none.status, 401)
    assert.equal(none.headers['www-authenticate'], 'Bearer')
    assert.ok(!none.text.includes(KEY))
    assert.equal((await ask(api.port, '/values', { headers: { Authorization: 'Bearer yanlis-anahtar-0123456' } })).status, 401)
    assert.equal((await ask(api.port, `/values?key=${KEY}`)).status, 401, 'never from the address')
    assert.equal((await ask(api.port, '/', { headers: { Authorization: `Bearer ${KEY.slice(0, -1)}` } })).status, 401)
    assert.equal((await ask(api.port, '/values', { headers: { Authorization: `Bearer ${KEY}` } })).status, 200)
    assert.equal((await ask(api.port, '/values/a', { headers: { 'X-API-Key': KEY } })).status, 200)
    assert.equal(lines.length, 1, 'refusals are written once a minute, not once a request')
    assert.ok(!lines.join('').includes(KEY))
  } finally { await api.stop() }
})

test('a taken port is said with the setting to change, and stop closes the port', async () => {
  const api = await start()
  await assert.rejects(start({ port: api.port }), /api\.port/)
  await api.stop()
  await assert.rejects(ask(api.port, '/values'), /ECONNREFUSED/)
})

test('settings: off unless asked for, a port of its own, and a key before it opens to the network', () => {
  const errs = change => { const c = example(); change(c); return checkConfig(c).errors.join('\n') }
  const { config, errors } = checkConfig(example())
  assert.deepEqual(errors, [])
  assert.deepEqual(config.api, { enabled: true, host: '127.0.0.1', port: 18884, key: null })
  // a file written before the API existed opens no new port
  const old = example(); delete old.api
  assert.equal(checkConfig(old).config.api.enabled, false)
  assert.deepEqual(checkConfig(old).errors, [])
  // the first collector's file has an "api" block of its own (the server's address): not this one
  const first = { factoryId: 'f1', api: { url: 'https://sunucu.example', token: 't', enabled: true }, soap: { host: '10.0.0.1', port: 80 }, machines: [] }
  assert.equal(checkConfig(first).config.api.enabled, false)

  assert.match(errs(c => { c.api.port = 70000 }), /api\.port/)
  assert.match(errs(c => { c.api.port = c.local.port }), /api\.port: Yerleşik MQTT/)
  assert.match(errs(c => { c.api.port = 18880 }), /api\.port: Kurulum ekranı/)
  assert.equal(errs(c => { c.api.port = 18880; c.ui = { enabled: false } }), '')
  assert.match(errs(c => { c.api.port = 9000; c.ui = { port: 9000 } }), /api\.port: Kurulum ekranı/)
  assert.match(errs(c => { c.api.host = '0.0.0.0' }), /api\.host: "0\.0\.0\.0".*api\.key/)
  assert.equal(errs(c => { c.api.host = '0.0.0.0'; c.api.key = KEY }), '')
  assert.match(errs(c => { c.api.key = 'kisa' }), /api\.key/)
  assert.match(errs(c => { c.api.key = 'bir anahtar bosluklu 0123' }), /api\.key/)
  // off: nothing about it is checked
  assert.equal(errs(c => { c.api = { enabled: false, port: 70000, host: '0.0.0.0' } }), '')
  // an HTTP source must not read the API back
  assert.match(errs(c => { c.sources.push({ id: 'kendi', type: 'http', url: 'http://localhost:18884/values' }) }), /sources\[2\]\.url: Connect'in kendi HTTP API/)
})

test('the key never goes to the page or into a file given away, and comes back when saved', () => {
  const raw = example(); raw.api.key = KEY
  const shown = redact(raw)
  assert.ok(isKeep(shown.api.key))
  assert.ok(!JSON.stringify(shown).includes(KEY))
  assert.equal(withoutSecrets(raw).api.key, '')
  const back = restore(shown, raw)
  assert.deepEqual(back.errors, [])
  assert.equal(back.config.api.key, KEY)
})
