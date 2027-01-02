// A port another program already holds: the page moves to a free one and the shortcuts' file follows
// it; an output that cannot open is down alone and comes back by itself. No package needed (the
// built-in MQTT server's side of it is in local/ports.test.mjs).
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createServer } from 'node:net'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { isTaken, openPage, pagePorts, readMoved } from '../src/pagePort.mjs'
import { linkHtml, writeLink } from '../src/pageLink.mjs'
import { keepOutput } from '../src/keepOutput.mjs'
import { checkConfig } from '../src/config.mjs'
import { createController } from '../src/controller.mjs'
import { startEngine } from '../src/engine.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const tmp = () => mkdtempSync(join(tmpdir(), 'ports-'))
const wait = ms => new Promise(r => setTimeout(r, ms))
async function until(check, what, ms = 15000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) { const r = await check(); if (r) return r; await wait(50) }
  throw new Error(`timed out waiting for ${what}`)
}
/** Another program on a port: one that answers nothing of ours. */
function hold(port = 0) {
  return new Promise((resolve, reject) => {
    const s = http.createServer((req, res) => res.end('another program'))
    s.once('error', reject)
    s.listen(port, '127.0.0.1', () => resolve({ port: s.address().port, free: () => new Promise(r => { s.closeAllConnections(); s.close(r) }) }))
  })
}
const freePort = () => new Promise(resolve => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) })
const taken = () => Object.assign(new Error('taken'), { code: 'EADDRINUSE' })

// ── which port ──
test('the ports tried: the usual one and the ones after it, never one of an output, any free one last', () => {
  const list = pagePorts({ wanted: 18880, asked: false, moved: null, raw: null })
  assert.deepEqual(list.slice(0, 5), [18880, 18881, 18882, 18885, 18886])   // 18883 and 18884 are the outputs' own
  assert.equal(list.at(-1), 0)
  const set = pagePorts({ wanted: 18880, asked: false, moved: null, raw: { local: { port: 18881 }, api: { port: 18882 } } })
  assert.deepEqual(set.slice(0, 3), [18880, 18885, 18886])
  assert.deepEqual(pagePorts({ wanted: 65535, asked: true, moved: null, raw: null }), [65535, 0])
})

test('where the page moved to is tried first, unless the settings name a port or an output has taken it', () => {
  const moved = { port: 18882, wanted: 18880 }
  assert.deepEqual(pagePorts({ wanted: 18880, asked: false, moved, raw: null }).slice(0, 3), [18882, 18880, 18881])
  assert.deepEqual(pagePorts({ wanted: 18880, asked: true, moved, raw: null }).slice(0, 3), [18880, 18882, 18881])
  assert.equal(pagePorts({ wanted: 19000, asked: true, moved, raw: null }).includes(18882), false, 'kept for another port')
  assert.equal(pagePorts({ wanted: 18880, asked: false, moved, raw: { local: { port: 18882 } } }).includes(18882), false)
})

test('the page moves past taken ports, stays where it moved to, and forgets it once the wanted port is its own again', async () => {
  const dir = tmp()
  const busy = new Set([18880, 18881]), tried = []
  const start = async port => { tried.push(port); if (busy.has(port)) throw taken(); return { port: port || 50000, url: `http://127.0.0.1:${port}` } }
  const open = asked => { tried.length = 0; return openPage({ start, wanted: 18880, asked, raw: null, dataDir: dir }) }
  try {
    assert.equal((await open(false)).port, 18882)
    assert.deepEqual(readMoved(dir), { port: 18882, wanted: 18880 })
    // the other program is slower at the next start: its port is not taken from it
    busy.clear()
    assert.equal((await open(false)).port, 18882)
    assert.deepEqual(tried, [18882])
    // a port written in the settings was asked for
    assert.equal((await open(true)).port, 18880)
    assert.equal(readMoved(dir), null)
    // everything nearby is taken: any free one
    for (let p = 18880; p < 18880 + 40; p++) busy.add(p)
    assert.equal((await open(false)).port, 50000)
    // another reason is not a taken port
    await assert.rejects(openPage({ start: async () => { throw new Error('something else') }, wanted: 18880, asked: false, raw: null, dataDir: dir }), /something else/)
    // a file that says nonsense is no memory
    writeFileSync(join(dir, 'collector-page.json'), '{"port":"x"}')
    assert.equal(readMoved(dir), null)
  } finally { rmSync(dir, { recursive: true, force: true }) }
  assert.ok(isTaken({ code: 'EACCES' }), 'a range kept by Windows says EACCES')
  assert.equal(isTaken(new Error('x')), false)
})

// ── the file the shortcuts open ──
test('the shortcuts\' file leads to the page, or says in both languages that Connect is not running', () => {
  const open = linkHtml('open', 18882)
  assert.match(open, /<meta http-equiv="refresh" content="0;url=http:\/\/127\.0\.0\.1:18882\/">/)
  const waiting = linkHtml('waiting')
  assert.match(waiting, /<meta http-equiv="refresh" content="3">/, 'it looks again by itself')
  assert.doesNotMatch(waiting, /http:\/\//)
  assert.match(waiting, /şu anda çalışmıyor/)
  assert.match(waiting, /is not running at the moment/)
  assert.doesNotMatch(linkHtml('off'), /http-equiv="refresh"|http:\/\//)
  for (const t of [open, waiting, linkHtml('off')]) assert.doesNotMatch(t, /<script|\u2014/)
  const dir = tmp()
  try {
    assert.equal(writeLink(dir, 'open', 18882), null)
    assert.equal(writeLink(dir, 'waiting'), null)
    assert.equal(readFileSync(join(dir, 'open', 'setup-page.html'), 'utf8'), waiting)
    assert.equal(existsSync(join(dir, 'open', 'setup-page.html.tmp')), false)
    writeFileSync(join(dir, 'file'), '')
    assert.ok(writeLink(join(dir, 'file'), 'waiting'), 'a folder that cannot be written is said, not thrown')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// ── an output on its own ──
test('an output that cannot open is tried again, says each reason once, and says when it opens', async () => {
  const logs = [], says = [], opened = []
  let left = 3, stops = 0
  const out = await keepOutput({
    ctx: 'X', name: 'Çıkış', retryMs: 10, log: (ctx, m) => logs.push(m), say: m => says.push(m), onOpen: it => opened.push(it),
    start: async () => { if (left-- > 0) throw taken(); return { port: 1, stop: async () => { stops++ } } },
  })
  assert.deepEqual([out.now(), out.status().open, out.status().error], [null, false, 'taken'])
  await until(() => out.now(), 'the output')
  assert.deepEqual([out.status().open, out.status().error, logs.length, says, opened.length], [true, null, 1, ['Çıkış: Açıldı'], 1])
  await out.stop()
  assert.deepEqual([stops, out.now()], [1, null])
})

test('a stop ends the trying, and closes what was opening at that moment', async () => {
  let tries = 0, stops = 0, release
  const out = await keepOutput({
    ctx: 'X', name: 'X', retryMs: 10,
    start: async () => { if (++tries === 1) throw taken(); await new Promise(r => { release = r }); return { stop: async () => { stops++ } } },
  })
  await until(() => release, 'the second try')
  const stopping = out.stop()
  release()
  await stopping
  assert.deepEqual([tries, stops, out.now()], [2, 1, null])
  const never = await keepOutput({ ctx: 'X', name: 'X', retryMs: 10, start: async () => { tries++; throw taken() } })
  await never.stop()
  const n = tries
  await wait(60)
  assert.equal(tries, n)
})

// ── the collector around it ──
const files = (dir, port, more = {}) => ({
  sources: [{ id: 'dosya', type: 'file', path: join(dir, 'x.csv'), pollMs: 1000 }],
  tags: [{ id: 'sayac', source: 'dosya', column: 'sayac' }],
  local: { enabled: false }, api: { enabled: true, port }, ...more,
})

test('the HTTP API\'s port is taken: the source is read, the settings are saved, and it opens when the port is free', async () => {
  const dir = tmp(), other = await hold(), cfgPath = join(dir, 'config.json')
  writeFileSync(join(dir, 'x.csv'), 'sayac\n41\n')
  const raw = files(dir, other.port)
  assert.deepEqual(checkConfig(raw).errors, [])
  const c = createController({ cfgPath, version: '1.0.0', log: () => {}, say: () => {}, startEngine: o => startEngine({ ...o, retryMs: 50 }) })
  try {
    assert.equal(await c.boot(), 'setup')
    const r = await c.apply(raw)
    assert.deepEqual([r.ok, r.down], [true, ['api']])
    assert.ok(existsSync(cfgPath))
    const api = () => c.snapshot().status.api
    assert.equal(c.snapshot().phase, 'running')
    assert.equal(api().open, false)
    assert.match(api().error, new RegExp(`:${other.port} başka bir program tarafından kullanılıyor; Çıkışlar`))
    await until(() => c.snapshot().status.tags[0].has, 'the reading')
    await other.free()
    await until(() => api().open, 'the API')
    assert.equal(api().error, null)
    assert.equal((await fetch(`http://127.0.0.1:${other.port}/values/sayac`).then(x => x.json())).value, 41)
  } finally { await c.stop(); await other.free().catch(() => {}); rmSync(dir, { recursive: true, force: true }) }
})

test('an output cannot be given the port the page is on', async () => {
  const dir = tmp()
  try {
    const c = createController({ cfgPath: join(dir, 'config.json'), version: '1.0.0', log: () => {}, say: () => {}, startEngine: null })
    c.setPage({ port: 18882, wanted: 18880, connect: false })
    assert.deepEqual(c.snapshot().page, { port: 18882, wanted: 18880, connect: false })
    assert.match(c.check(files(dir, 18882)).errors.join('\n'), /^api\.port: Kurulum ekranı bu portta açık/)
    assert.deepEqual(c.check(files(dir, 18885)).errors, [])
    c.setPage({ port: 18880, wanted: 18880, connect: false })
    assert.equal(c.check(files(dir, 18880)).errors.length, 1, 'said once')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

/** The program itself, with its settings in `dir`. */
function run(dir) {
  const out = []
  const child = spawn(process.execPath, [join(here, '..', 'collector.mjs'), join(dir, 'config.json')])
  child.stdout.on('data', d => out.push(String(d)))
  child.stderr.on('data', d => out.push(String(d)))
  const link = () => { try { return /url=(http:\/\/127\.0\.0\.1:(\d+)\/)/.exec(readFileSync(join(dir, 'open', 'setup-page.html'), 'utf8')) } catch { return null } }
  return { out, link, stop: async () => { if (child.exitCode === null) { child.kill(); await new Promise(r => child.once('exit', r)) } } }
}

test('the program: with its page port taken it opens another, and the shortcuts\' file leads to that one', async () => {
  const dir = tmp(), other = await hold()
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ ui: { port: other.port } }))   // not a setup yet
  const p = run(dir)
  try {
    const [, url, port] = await until(p.link, 'the link').catch(e => { throw new Error(`${e.message}\n${p.out.join('')}`) })
    assert.notEqual(Number(port), other.port)
    const html = await fetch(url).then(r => r.text())
    const token = /name="collector-token" content="([^"]+)"/.exec(html)[1]
    const st = await fetch(`${url}api/state`, { headers: { 'X-Collector-Token': token } }).then(r => r.json())
    assert.deepEqual(st.page, { port: Number(port), wanted: other.port, connect: false })
    assert.equal(readFileSync(join(dir, 'open', 'setup-page.html'), 'utf8').includes(token), false)
    // a second one beside it, wanting the first one's port: it is told that the other is a Connect
    const dir2 = tmp()
    writeFileSync(join(dir2, 'config.json'), JSON.stringify({ ui: { port: Number(port) } }))
    const q = run(dir2)
    try {
      const [, url2] = await until(q.link, 'the second link')
      const token2 = /name="collector-token" content="([^"]+)"/.exec(await fetch(url2).then(r => r.text()))[1]
      await until(async () => (await fetch(`${url2}api/state`, { headers: { 'X-Collector-Token': token2 } }).then(r => r.json())).page.connect, 'the warning')
    } finally { await q.stop(); rmSync(dir2, { recursive: true, force: true }) }
  } finally { await p.stop(); await other.free(); rmSync(dir, { recursive: true, force: true }) }
})
