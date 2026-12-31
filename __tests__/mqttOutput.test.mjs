// The settings of the MQTT output: what the check accepts, refuses and warns about, and what
// happens to its password. Needs no package; the output itself against a real server is in
// local/mqttOutput.test.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkConfig, fromFirstCollector } from '../src/config.mjs'
import { redact, restore, withoutSecrets, isKeep } from '../src/pageSecrets.mjs'

const kit = join(dirname(fileURLToPath(import.meta.url)), '..')
const example = () => JSON.parse(readFileSync(join(kit, 'config.example.json'), 'utf8'))
const withPublish = (publish = {}) => ({ ...example(), publish: { enabled: true, url: 'mqtts://mqtt.example.com:8883', ...publish } })

test('the output is off unless a settings file asks for it', () => {
  const c = example()
  assert.equal(checkConfig(c).config.publish.enabled, false, 'the example names a server and leaves it off')
  delete c.publish
  const r = checkConfig(c)
  assert.deepEqual(r.errors, [])
  assert.equal(r.config.publish.enabled, false)
  const first = { soap: { host: 'h', port: 1, path: '/p', action: 'a', ns: 'n', param: 'p' }, api: { url: 'https://x', token: 't' }, factoryId: 'f', machines: [{ id: 'm', workcenterRef: 'w' }] }
  assert.ok(fromFirstCollector(first))
  assert.equal(checkConfig(first).config.publish.enabled, false, 'a first collector connects out to nothing new')
})

test('the address, the prefix and the sign-in are checked', () => {
  const errs = p => checkConfig(withPublish(p)).errors.join('\n')
  assert.equal(errs(), '')
  for (const url of ['mqtt://10.0.0.5:1883', 'ws://10.0.0.5:9001/mqtt', 'wss://mqtt.example.com/mqtt']) assert.equal(errs({ url }), '', url)
  for (const url of ['', 'mqtt.example.com', 'https://mqtt.example.com', 'opc.tcp://10.0.0.5:4840']) assert.match(errs({ url }), /publish\.url: mqtt:\/\//, url)
  assert.match(errs({ url: 'mqtts://kullanici:sifre@mqtt.example.com:8883' }), /publish\.url: Adreste kullanıcı adı ya da şifre yazılmaz/)
  assert.doesNotMatch(errs({ url: 'mqtts://kullanici:sifre@mqtt.example.com:8883' }), /sifre@/, 'the password is not said back')
  assert.match(errs({ password: 'x' }), /publish\.username/)
  assert.equal(errs({ username: 'connect', password: 'x' }), '')
  for (const prefix of ['a b', 'a/', '/a', 'a/#', 'a/+/b']) assert.match(errs({ prefix }), /publish\.prefix/, prefix)
  assert.equal(errs({ prefix: 'fabrika/hat-1' }), '')
  assert.equal(checkConfig(withPublish({ prefix: '' })).config.publish.prefix, 'onotwin', 'an emptied box is the default')
  assert.match(errs({ qos: 2 }), /publish\.qos/)
  assert.equal(errs({ qos: 1 }), '')
  assert.match(errs({ clientId: 'iki kelime' }), /publish\.clientId/)
  assert.match(errs({ retain: 'no' }), /publish\.retain/)
  assert.equal(checkConfig(withPublish({ retain: false })).config.publish.retain, false)
})

test('an address that is not encrypted, or a certificate that is not checked, is a warning', () => {
  const warns = p => checkConfig(withPublish(p)).warnings.join('\n')
  assert.equal(warns(), '')
  assert.match(warns({ url: 'mqtt://10.0.0.5:1883' }), /^Dış MQTT sunucusu: .*Değerler ağda açık gider/)
  assert.match(warns({ url: 'mqtt://10.0.0.5:1883', username: 'u', password: 'p' }), /^Dış MQTT sunucusu: .*Kullanıcı adı, şifre ve değerler ağda açık gider/)
  assert.equal(warns({ url: 'mqtt://127.0.0.1:1883' }), '', 'this computer is not the network')
  assert.match(warns({ allowSelfSigned: true }), /^Dış MQTT sunucusu: Sunucunun sertifikası denetlenmiyor/)
})

test('Connect never reads back what it publishes', () => {
  const own = withPublish({ url: 'mqtt://localhost:18883' })
  assert.match(checkConfig(own).errors.join('\n'), /publish\.url: Connect'in kendi yerleşik sunucusunu gösteriyor/)
  own.local.enabled = false
  assert.deepEqual(checkConfig(own).errors, [], 'with the built-in server off, something else may sit at that port')

  // a source on the same server: its tags may not sit under the prefix the output writes with
  const c = withPublish({ url: 'mqtt://10.0.0.5:1883' })
  c.sources = [{ id: 'hat', type: 'mqtt', url: 'mqtt://10.0.0.5' }]
  c.tags = [{ id: 'sayac', source: 'hat', topic: 'hat1/pres1', field: 'count' }]
  c.ono = { enabled: false }
  assert.deepEqual(checkConfig(c).errors, [])
  c.tags[0].topic = 'onotwin/sayac'
  assert.match(checkConfig(c).errors.join('\n'), /tags\[0\]\.topic: .*"onotwin\/" ön ekinin altında/)
  c.publish.prefix = 'cikis'
  assert.deepEqual(checkConfig(c).errors, [], 'another prefix on the same server is fine')
  c.publish.prefix = 'onotwin'; c.publish.url = 'mqtt://10.0.0.6:1883'
  assert.deepEqual(checkConfig(c).errors, [], 'so is the same prefix on another server')
})

test('the password never reaches the page and is kept only for the address it was typed for', () => {
  const saved = withPublish({ username: 'connect', password: 'cok-gizli-sifre' })
  const page = redact(saved)
  assert.ok(isKeep(page.publish.password))
  assert.doesNotMatch(JSON.stringify(page), /cok-gizli-sifre/)

  const back = restore(page, saved)
  assert.deepEqual(back.errors, [])
  assert.equal(back.config.publish.password, 'cok-gizli-sifre')

  for (const change of [{ url: 'mqtts://baska.example.com:8883' }, { username: 'baskasi' }]) {
    const moved = structuredClone(page); Object.assign(moved.publish, change)
    const r = restore(moved, saved)
    assert.equal(r.errors.length, 1, JSON.stringify(change))
    assert.doesNotMatch(JSON.stringify(r.config), /cok-gizli-sifre/, 'a changed address is not handed the saved password')
  }
  assert.equal(withoutSecrets(saved).publish.password, '')
})
