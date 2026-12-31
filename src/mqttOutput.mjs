// The MQTT output: Connect connects out to an MQTT server somewhere else (in the plant, at the
// company, in the cloud) and publishes each tag there, on the same topics and with the same
// message as the built-in server: <prefix>/<tag id> carrying {"value": …, "at": "<ISO time>"}.
// It only publishes: it subscribes to nothing and takes no command from that server.
//
// The server may be away when Connect starts and may drop at any time. Nothing waits for it and
// nothing is kept in memory for it: on every connect the last reading of every tag is published
// again, and a tag with no reading has its kept message taken away, so what the server holds is
// what Connect holds.
//
// <prefix>/_connect/state says whether Connect itself is there: {"online": true, "at": …} while
// connected, {"online": false} left by the server when the connection is lost (a last will).
import mqtt from 'mqtt'
import { L } from './lang.mjs'
import { localTopic, stateTopic } from './config.mjs'

const stamp = () => new Date().toISOString()

/**
 * @param {object} o
 * @param {object} o.publish   config.publish (checked)
 * @param {string[]} o.tagIds  every tag, read or not
 * @param {Map} o.latest       tag id → { value, at }
 * @returns {{ publish, clear, status: () => object, stop: () => Promise<void> }}
 */
export function startMqttOutput({ publish: cfg, tagIds, latest, log = () => {}, say = () => {}, reconnectMs = 5000 }) {
  const { prefix, retain, qos } = cfg
  const state = stateTopic(prefix)
  const body = (value, at) => JSON.stringify({ value: value ?? null, at })
  let lastError = null
  let stopping = false
  let since = stamp()

  const client = mqtt.connect(cfg.url, {
    username: cfg.username || undefined,
    password: cfg.password || undefined,
    clientId: cfg.clientId || `onotwin-connect-${Math.random().toString(16).slice(2, 10)}`,
    reconnectPeriod: reconnectMs,
    // a server that refuses (a wrong password, "not available yet") is tried again too: the
    // password may be put right there, and the library would otherwise give up for good
    reconnectOnConnackError: true,
    connectTimeout: 10000,
    clean: true,
    queueQoSZero: false,   // a reading that cannot go now is not sent later as if it were new
    rejectUnauthorized: !cfg.allowSelfSigned,
    will: { topic: state, payload: JSON.stringify({ online: false }), qos, retain },
  })

  const send = (topic, payload, keep) => { if (client.connected) client.publish(topic, payload, { qos, retain: keep }, () => {}) }

  client.on('connect', () => {
    lastError = null
    since = stamp()
    say(L(`Dış MQTT sunucusu: Bağlandı (${tagIds.length} etiket, ${prefix}/<etiket>)`, `Outside MQTT server: Connected (tags: ${tagIds.length}, ${prefix}/<tag>)`))
    send(state, JSON.stringify({ online: true, at: since }), retain)
    for (const id of tagIds) {
      const r = latest.get(id)
      if (r) send(localTopic(prefix, id), body(r.value, r.at), retain)
      else if (retain) send(localTopic(prefix, id), '', true)   // nothing read now: nothing kept there
    }
  })
  client.on('error', e => {
    // the runtime's own advice about its start flags is of no use to the person at the page
    const message = String(e.message).replace(/; if the root CA is installed locally.*$/, '')
    if (message !== lastError) { lastError = message; log('PUBLISH', message) }
  })
  client.on('close', () => {
    if (stopping) return
    // said once a drop; an error just before it has already been said
    if (!lastError) { lastError = L('bağlantı kapandı; yeniden denenecek', 'connection closed; will retry'); since = stamp(); log('PUBLISH', lastError) }
  })

  function publish(tagId, value, at) {
    send(localTopic(prefix, tagId), body(value, at), retain)
  }

  /** Takes a tag's kept message away. Without kept messages there is nothing to take away. */
  function clear(tagId) {
    if (retain) send(localTopic(prefix, tagId), '', true)
  }

  /** For the page. The address is safe to show: the check refuses one that carries a password. */
  function status() {
    return { connected: client.connected, error: client.connected ? null : lastError, since }
  }

  async function stop() {
    stopping = true
    // a stop that is meant says so itself: the last will is only for a connection that is lost
    // and leaves with a goodbye, so the server does not publish the will over it. A server that
    // has stopped answering is not waited for.
    if (client.connected) {
      await new Promise(resolve => {
        const t = setTimeout(resolve, 2000)
        client.publish(state, JSON.stringify({ online: false, at: stamp() }), { qos, retain }, () => {})
        client.end(false, {}, () => { clearTimeout(t); resolve() })
      })
    }
    await new Promise(resolve => client.end(true, {}, resolve))
  }

  return { publish, clear, status, stop }
}
