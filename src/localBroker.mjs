// The built-in MQTT broker: the collector's local output. Each tag has one exact, retained topic
// (<prefix>/<tag id>) carrying {"value": …, "at": "<ISO time>"}. Only the collector publishes;
// a client that tries is refused. On this computer only unless config.local.host says otherwise,
// and then only with a user name and password (checked in config.mjs).
import { L } from './lang.mjs'
import { createServer } from 'node:net'
import { timingSafeEqual } from 'node:crypto'
import { Aedes } from 'aedes'
import { localTopic } from './config.mjs'
import { isTaken } from './pagePort.mjs'

const same = (a, b) => {
  const x = Buffer.from(String(a ?? '')), y = Buffer.from(String(b ?? ''))
  return x.length === y.length && timingSafeEqual(x, y)
}

export async function startLocalBroker({ local, log = () => {} }) {
  const broker = await Aedes.createBroker({
    authenticate: (client, username, password, done) => {
      if (!local.username) return done(null, true)
      const ok = same(username, local.username) && same(password?.toString(), local.password)
      if (!ok) log('LOCAL', L(`istemci reddedildi: ${client?.id ?? ''} (kullanıcı adı ya da şifre yanlış)`, `client refused: ${client?.id ?? ''} (wrong user name or password)`))
      done(null, ok)
    },
    // read-only for every client: values come from the collector alone
    authorizePublish: (client, packet, done) => done(new Error(L('yalnız Connect yayınlar', 'only Connect publishes'))),
  })
  const server = createServer(broker.handle)
  try {
    await new Promise((resolve, reject) => {
      server.once('error', e => reject(Object.assign(new Error(isTaken(e)
        ? L(`yerleşik sunucu açılamadı: ${local.host}:${local.port} başka bir program tarafından kullanılıyor; Çıkışlar bölümünden başka bir port seçin (local.port)`, `the built-in server could not open: ${local.host}:${local.port} is used by another program; choose another port under Outputs (local.port)`)
        : L(`yerleşik sunucu açılamadı: ${e.message}`, `the built-in server could not open: ${e.message}`)), { code: e.code })))
      server.listen(local.port, local.host, resolve)
    })
  } catch (e) {
    await new Promise(resolve => broker.close(resolve))   // nothing stays open behind a failed start
    throw e
  }

  function publish(tagId, value, at) {
    broker.publish({
      topic: localTopic(local.prefix, tagId),
      payload: Buffer.from(JSON.stringify({ value: value ?? null, at })),
      qos: 0, retain: true,
    }, () => {})
  }

  /** Takes a tag's kept value away (an empty retained message): a client that connects later gets nothing. */
  function clear(tagId) {
    broker.publish({ topic: localTopic(local.prefix, tagId), payload: Buffer.alloc(0), qos: 0, retain: true }, () => {})
  }

  async function stop() {
    await new Promise(resolve => broker.close(resolve))
    await new Promise(resolve => server.close(resolve))
  }

  return { publish, clear, stop, port: server.address().port }
}
