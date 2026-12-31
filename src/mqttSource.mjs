// An MQTT source: connects to a broker in the plant, subscribes the tags' topics and hands each
// value on. It only reads: it never publishes to the source.
//
// A tag whose topic starts with spBv1.0/ is a Sparkplug B metric: its value comes in the birth
// and the data messages of its node or device, and its field is the metric's name
// (sparkplugTags.mjs).
import { L } from './lang.mjs'
import mqtt from 'mqtt'
import { parsePayload, pickField } from './pick.mjs'
import { isSparkplugTopic } from './sparkplugB.mjs'
import { createSparkplugTags } from './sparkplugTags.mjs'

/**
 * onDrop(tagIds) is called when the connection to the source closes: the values read so far are
 * no longer the machine's state, so the caller must stop passing them on as fresh.
 */
export function startMqttSource({ source, tags, onReading, onDrop = () => {}, onState = () => {}, log = () => {}, say = () => {} }) {
  const byTopic = new Map()
  for (const t of tags) {
    if (isSparkplugTopic(t.topic)) continue
    if (!byTopic.has(t.topic)) byTopic.set(t.topic, [])
    byTopic.get(t.topic).push(t)
  }
  const sparkplug = createSparkplugTags({ sourceId: source.id, tags: tags.filter(t => isSparkplugTopic(t.topic)), onReading, onDrop, log, say })
  const topics = [...new Set([...byTopic.keys(), ...sparkplug.topics])]
  const missing = new Set()   // tags whose field the message lacks: said once
  let lastError = null
  let stopping = false

  const client = mqtt.connect(source.url, {
    username: source.username || undefined,
    password: source.password || undefined,
    clientId: `onotwin-collector-${Math.random().toString(16).slice(2, 10)}`,
    reconnectPeriod: 5000,
    connectTimeout: 10000,
    clean: true,
  })

  client.on('connect', () => {
    lastError = null
    onState({ connected: true, error: null })
    say(L(`${source.id}: Bağlandı (${topics.length} konu)`, `${source.id}: Connected (topics: ${topics.length})`))
    if (topics.length) client.subscribe(topics, { qos: 0 }, err => { if (err) log(`SRC:${source.id}`, L(`abone olunamadı: ${err.message}`, `could not subscribe: ${err.message}`)) })
  })
  client.on('error', e => {
    if (e.message !== lastError) { lastError = e.message; log(`SRC:${source.id}`, e.message) }
    onState({ connected: client.connected, error: e.message })
  })
  client.on('close', () => {
    if (stopping) return   // closed by the collector itself: not a drop
    // said once a drop; an error just before it has already been said
    if (!lastError) { lastError = 'closed'; log(`SRC:${source.id}`, L('bağlantı kapandı; yeniden denenecek', 'connection closed; will retry')) }
    sparkplug.forgetAll()
    if (!stopping) { onDrop(tags.map(t => t.id)); onState({ connected: false, error: lastError === 'closed' ? L('bağlantı kapandı; yeniden denenecek', 'connection closed; will retry') : lastError }) }
  })

  client.on('message', (topic, body) => {
    if (isSparkplugTopic(topic)) { sparkplug.message(topic, body); return }
    const list = byTopic.get(topic)
    if (!list) return
    const data = parsePayload(body)
    const at = new Date().toISOString()
    for (const t of list) {
      const value = pickField(data, t.field)
      if (value === undefined) {
        if (!missing.has(t.id)) { missing.add(t.id); log(`TAG:${t.id}`, L(`"${t.field}" alanı mesajda yok (${topic})`, `field "${t.field}" is not in the message (${topic})`)) }
        continue
      }
      if (missing.delete(t.id)) say(L(`${t.id}: Alan yeniden geliyor`, `${t.id}: The field is coming again`))
      onReading(t.id, value, at)
    }
  })

  return { stop: () => { stopping = true; return new Promise(resolve => client.end(true, {}, resolve)) } }
}
