// The built-in MQTT server's port is taken: everything else runs, and when the port is free again it
// opens with the values read meanwhile. Needs the packages.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import mqtt from 'mqtt'
import { checkConfig } from '../../src/config.mjs'
import { startEngine } from '../../src/engine.mjs'
import { freePort, until } from './pageHarness.mjs'

test('the built-in server\'s port is taken: the HTTP API gives the values, and the server opens with them later', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ports-'))
  const other = createServer()
  await new Promise(r => other.listen(0, '127.0.0.1', r))
  const port = other.address().port, apiPort = await freePort()
  writeFileSync(join(dir, 'x.csv'), 'sayac\n41\n')
  const { config, errors } = checkConfig({
    sources: [{ id: 'dosya', type: 'file', path: join(dir, 'x.csv'), pollMs: 1000 }],
    tags: [{ id: 'sayac', source: 'dosya', column: 'sayac' }],
    local: { enabled: true, port }, api: { enabled: true, port: apiPort },
  })
  assert.deepEqual(errors, [])
  const logs = []
  const engine = await startEngine({ config, dataDir: dir, version: '1.0.0', log: (ctx, m) => logs.push(`${ctx} ${m}`), say: () => {}, retryMs: 100 })
  let client = null, held = true
  try {
    assert.deepEqual([engine.status().local.open, engine.status().api.open], [false, true])
    await until(async () => (await fetch(`http://127.0.0.1:${apiPort}/values/sayac`).then(r => r.json())).value === 41, 10000, 'the value over HTTP')
    assert.equal(logs.filter(l => l.startsWith('LOCAL')).length, 1, 'the reason is written once')
    await new Promise(r => other.close(r)); held = false
    await until(() => engine.status().local.open, 10000, 'the built-in server')
    assert.equal(engine.status().local.port, port)
    // at once, from what was read before it opened: an unchanged value is not read out again for a while
    client = mqtt.connect(`mqtt://127.0.0.1:${port}`)
    const got = []
    client.on('connect', () => client.subscribe('onotwin/#'))
    client.on('message', (topic, body, packet) => got.push([topic, JSON.parse(body.toString()).value, packet.retain]))
    await until(() => got.length, 3000, 'the kept value')
    assert.deepEqual(got[0], ['onotwin/sayac', 41, true])
  } finally {
    client?.end(true)
    await engine.stop()
    if (held) await new Promise(r => other.close(r))
    rmSync(dir, { recursive: true, force: true })
  }
  // and the port is given back
  const again = createServer()
  await new Promise((resolve, reject) => { again.once('error', reject); again.listen(port, '127.0.0.1', resolve) })
  await new Promise(r => again.close(r))
})
