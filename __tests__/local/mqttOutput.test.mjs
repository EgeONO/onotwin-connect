// The MQTT output (src/mqttOutput.mjs) against a real MQTT server opened on this computer
// (needs npm install here). Its settings are checked in ../mqttOutput.test.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { createServer as createTlsServer } from 'node:tls'
import { execFileSync } from 'node:child_process'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { Aedes } from 'aedes'
import mqtt from 'mqtt'
import { startMqttOutput } from '../../src/mqttOutput.mjs'

const AT = '2026-12-08T10:15:00.000Z'
const TAGS = ['pres1.sayac', 'pres1.durum']

/** A server somewhere else: takes messages from anyone, or only from one user. */
async function outsideServer({ user = null, port = 0, tls = null } = {}) {
  let signIns = 0
  const broker = await Aedes.createBroker({
    authenticate: (client, username, password, done) => { signIns++; done(null, !user || (username === user.name && password?.toString() === user.password)) },
  })
  const sockets = new Set()
  const onSocket = s => { sockets.add(s); s.on('close', () => sockets.delete(s)); s.on('error', () => {}); broker.handle(s) }
  const server = tls ? createTlsServer(tls, onSocket) : createServer(onSocket)
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve))
  return {
    port: server.address().port,
    signIns: () => signIns,
    /** The network going away: every connection is cut, nothing says goodbye. */
    cut: () => { for (const s of sockets) s.destroy() },
    /** The same for the connection that came first alone. */
    cutFirst: () => { for (const s of sockets) { s.destroy(); break } },
    stop: async () => { await new Promise(resolve => broker.close(resolve)); await new Promise(resolve => server.close(resolve)) },
  }
}

/** Someone reading that server: every message as it comes, and what is kept on a topic now. */
async function reader(port, auth = {}) {
  const client = mqtt.connect(`mqtt://127.0.0.1:${port}`, { ...auth, reconnectPeriod: 0 })
  const seen = []
  const kept = new Map()
  client.on('message', (topic, body, packet) => {
    const text = body.toString()
    seen.push({ topic, text, retain: packet.retain })
    if (text === '') kept.delete(topic); else kept.set(topic, JSON.parse(text))
  })
  await new Promise((resolve, reject) => { client.once('connect', resolve); client.once('error', reject) })
  await new Promise(resolve => client.subscribe('#', resolve))
  return { seen, kept, stop: () => new Promise(resolve => client.end(true, {}, resolve)) }
}

async function until(check, what, ms = 4000) {
  const end = Date.now() + ms
  while (Date.now() < end) { if (check()) return; await wait(20) }
  assert.fail(`waited ${ms} ms for: ${what}`)
}

const start = (port, { publish = {}, latest = new Map(), ...rest } = {}) => startMqttOutput({
  publish: { url: `mqtt://127.0.0.1:${port}`, username: null, password: null, prefix: 'onotwin', retain: true, qos: 0, clientId: null, allowSelfSigned: false, ...publish },
  tagIds: TAGS, latest, reconnectMs: 150, ...rest,
})

// ── the output itself ──
test('each tag goes out on its own topic with the message of the built-in server, and is kept there', async t => {
  const server = await outsideServer()
  const latest = new Map([['pres1.sayac', { value: 41, at: AT }]])
  const out = start(server.port, { latest })
  const r = await reader(server.port)
  try {
    await until(() => r.kept.has('onotwin/pres1.sayac'), 'the last reading')
    assert.deepEqual(r.kept.get('onotwin/pres1.sayac'), { value: 41, at: AT })
    assert.equal(r.kept.get('onotwin/_connect/state').online, true)
    assert.equal(r.kept.has('onotwin/pres1.durum'), false, 'a tag with no reading has nothing kept')
    assert.equal(out.status().connected, true)

    out.publish('pres1.durum', 'Çalışıyor', AT)
    out.publish('pres1.sayac', undefined, AT)
    await until(() => r.kept.has('onotwin/pres1.durum') && r.kept.get('onotwin/pres1.sayac').value === null, 'two new readings')
    assert.deepEqual(r.kept.get('onotwin/pres1.durum'), { value: 'Çalışıyor', at: AT })

    out.clear('pres1.durum')
    await until(() => !r.kept.has('onotwin/pres1.durum'), 'the kept message to go')

    // someone who comes later gets what is kept, and nothing for the tag that was taken away
    const late = await reader(server.port)
    t.after(() => late.stop())
    await until(() => late.kept.has('onotwin/pres1.sayac'), 'the kept message for a late reader')
    assert.equal(late.kept.has('onotwin/pres1.durum'), false)
    await out.stop()
    await until(() => r.kept.get('onotwin/_connect/state')?.online === false, 'the state after a stop')
    await wait(150)   // time for a last will, if the server were to send one over it
    assert.match(String(r.kept.get('onotwin/_connect/state').at), /^\d{4}-/, 'a stop that is meant carries its time')
  } finally { await out.stop(); await r.stop(); await server.stop() }
})

for (const qos of [0, 1]) test(`a server that was away gets what Connect holds now: new values come, dropped ones go (QoS ${qos})`, async () => {
  const server = await outsideServer()
  const latest = new Map([['pres1.sayac', { value: 1, at: AT }], ['pres1.durum', { value: 'Duruşta', at: AT }]])
  const lines = []
  const out = start(server.port, { latest, publish: { qos }, log: (ctx, msg) => lines.push(`${ctx} ${msg}`) })
  let r = await reader(server.port)
  try {
    await until(() => r.kept.has('onotwin/pres1.durum'), 'the first readings')
    await r.stop()
    server.cut()
    await until(() => !out.status().connected, 'the drop to be seen')
    assert.ok(out.status().error, 'the page is told why')

    // read while the server is away: neither is sent, neither is kept in memory for later
    latest.set('pres1.sayac', { value: 7, at: AT })
    out.publish('pres1.sayac', 5, AT)
    out.publish('pres1.sayac', 7, AT)
    latest.delete('pres1.durum')
    out.clear('pres1.durum')

    r = await reader(server.port)
    // the server itself said Connect is gone (the last will)
    await until(() => r.kept.get('onotwin/_connect/state')?.online === true, 'the connection to come back')
    await until(() => r.kept.get('onotwin/pres1.sayac')?.value === 7 && !r.kept.has('onotwin/pres1.durum'), 'the server to hold what Connect holds')
    assert.equal(r.seen.some(m => m.topic === 'onotwin/pres1.sayac' && m.text.includes('"value":5')), false, 'a value that could not go is not sent later')
    assert.equal(lines.length, 1, `the drop is said once: ${lines.join(' | ')}`)
  } finally { await out.stop(); await r.stop(); await server.stop() }
})

test('the server says Connect is gone when the connection is lost without a goodbye', async () => {
  const server = await outsideServer()
  const out = start(server.port, { reconnectMs: 60000 })
  await until(() => out.status().connected, 'the connection')
  const r = await reader(server.port)
  try {
    await until(() => r.kept.get('onotwin/_connect/state')?.online === true, 'the kept state')
    // only Connect's own connection is cut: the reader's stays to hear the last will
    const before = r.seen.length
    server.cutFirst()
    await until(() => r.seen.slice(before).some(m => m.topic === 'onotwin/_connect/state'), 'the last will')
    assert.deepEqual(r.kept.get('onotwin/_connect/state'), { online: false })
  } finally { await out.stop(); await r.stop(); await server.stop() }
})

test('without kept messages nothing is kept and nothing is taken away', async t => {
  const server = await outsideServer()
  const latest = new Map([['pres1.sayac', { value: 41, at: AT }]])
  const r = await reader(server.port)
  const out = start(server.port, { latest, publish: { retain: false, prefix: 'fabrika/hat1' } })
  try {
    await until(() => r.seen.some(m => m.topic === 'fabrika/hat1/pres1.sayac'), 'the reading')
    out.clear('pres1.sayac')
    await wait(150)
    assert.equal(r.seen.some(m => m.text === ''), false)
    const late = await reader(server.port)
    t.after(() => late.stop())
    await wait(150)
    assert.deepEqual(late.seen, [])
  } finally { await out.stop(); await r.stop(); await server.stop() }
})

test('a wrong password stops nothing: it is said once, tried again, and the stop still ends', async () => {
  const server = await outsideServer({ user: { name: 'connect', password: 'dogru-sifre' } })
  const lines = []
  const out = start(server.port, { publish: { username: 'connect', password: 'yanlis-sifre' }, log: (ctx, msg) => lines.push(msg) })
  try {
    await wait(700)   // several tries
    assert.equal(out.status().connected, false)
    assert.ok(out.status().error)
    assert.equal(lines.length, 1, `said once: ${lines.join(' | ')}`)
    assert.ok(server.signIns() >= 2, `tried again (${server.signIns()} tries): the password may be put right on the server`)
    assert.doesNotMatch(lines.join(' '), /yanlis-sifre/)
    out.publish('pres1.sayac', 1, AT)   // no throw, nowhere to go
  } finally { await out.stop(); await server.stop() }
})

test('an address nothing answers at stops nothing either', async () => {
  const gone = await outsideServer()
  const port = gone.port
  await gone.stop()
  const lines = []
  const out = start(port, { log: (ctx, msg) => lines.push(msg) })
  try {
    await wait(500)
    assert.equal(out.status().connected, false)
    assert.equal(lines.length, 1, `said once: ${lines.join(' | ')}`)
  } finally { await out.stop() }
})

// A certificate signed by no one, made for this run. Without openssl the test is skipped.
function ownCertificate() {
  const dir = mkdtempSync(join(tmpdir(), 'connect-tls-'))
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost'], { stdio: 'ignore' })
    return { key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) }
  } catch { return null } finally { rmSync(dir, { recursive: true, force: true }) }
}
const tls = ownCertificate()

test('an encrypted address checks the certificate of the server unless the settings say not to', { skip: tls ? false : 'openssl is not on this computer' }, async () => {
  const server = await outsideServer({ tls })
  const latest = new Map([['pres1.sayac', { value: 41, at: AT }]])
  const lines = []
  const strict = start(server.port, { latest, publish: { url: `mqtts://127.0.0.1:${server.port}` }, log: (ctx, msg) => lines.push(msg) })
  let open = null
  try {
    await wait(600)
    assert.equal(strict.status().connected, false, 'a certificate signed by no one is not trusted')
    assert.match(String(strict.status().error), /self.signed/i)
    assert.equal(lines.length, 1, `said once: ${lines.join(' | ')}`)
    assert.equal(server.signIns(), 0, 'nothing was sent to a server that is not trusted')

    open = start(server.port, { latest, publish: { url: `mqtts://127.0.0.1:${server.port}`, allowSelfSigned: true } })
    await until(() => open.status().connected, 'the connection with the check off')
  } finally { await strict.stop(); await open?.stop(); await server.stop() }
})
