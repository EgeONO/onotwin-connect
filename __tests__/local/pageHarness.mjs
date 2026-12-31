// A collector started as its own program with nothing but a page port, for the tests that set a
// source up through the page from nothing. Not a test file itself.
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import mqtt from 'mqtt'

const here = dirname(fileURLToPath(import.meta.url))
export const wait = ms => new Promise(r => setTimeout(r, ms))
export const freePort = () => new Promise(resolve => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) })
export async function until(check, ms = 20000, what = 'condition') {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) { if (await check()) return; await wait(100) }
  throw new Error(`timed out waiting for ${what}`)
}

export async function collectorWithPage() {
  const pagePort = await freePort(), localPort = await freePort()
  const work = mkdtempSync(join(tmpdir(), 'onotwin-setup-'))
  const cfgPath = join(work, 'config.json')
  writeFileSync(cfgPath, JSON.stringify({ ui: { port: pagePort } }))     // only where the page listens: not yet a setup
  const out = []
  const child = spawn(process.execPath, [join(here, '..', '..', 'collector.mjs'), cfgPath], { env: { ...process.env, NODE_NO_WARNINGS: '1' } })
  child.stdout.on('data', d => out.push(String(d)))
  child.stderr.on('data', d => out.push(String(d)))
  const base = `http://127.0.0.1:${pagePort}`
  let html = null
  for (let i = 0; i < 100 && !html; i++) { html = await fetch(base).then(r => r.text()).catch(() => null); if (!html) await wait(100) }
  if (!html) { child.kill(); throw new Error(`the page did not come up\n${out.join('')}`) }
  const token = /name="collector-token" content="([^"]+)"/.exec(html)[1]
  const api = (path, body) => fetch(base + path, body === undefined ? { headers: { 'X-Collector-Token': token } } : { method: 'POST', headers: { 'X-Collector-Token': token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json())

  /** Every message the built-in broker sends on the tags' topics: [{ topic, value, at }] (an emptied topic has value undefined). */
  function listen() {
    const got = []
    const client = mqtt.connect(`mqtt://127.0.0.1:${localPort}`, { reconnectPeriod: 500 })
    client.on('connect', () => client.subscribe('onotwin/#'))
    client.on('message', (topic, body) => got.push(body.length ? { topic, ...JSON.parse(body.toString()) } : { topic, cleared: true }))
    return { got, last: topic => got.filter(m => m.topic === `onotwin/${topic}`).at(-1), end: () => client.end(true) }
  }

  return {
    api, localPort, out,
    local: { enabled: true, host: '127.0.0.1', port: localPort, prefix: 'onotwin' },
    file: () => JSON.parse(readFileSync(cfgPath, 'utf8')),
    listen,
    stop: async () => {
      child.kill()
      await new Promise(r => child.once('exit', r))
      rmSync(work, { recursive: true, force: true })
    },
  }
}
