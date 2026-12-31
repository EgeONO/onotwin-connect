// The Sparkplug B tags of one MQTT source: which topics to listen on, and what each message
// that arrives means for the tags. Births teach the names behind alias numbers; data messages
// carry the values; deaths take them away. It only listens: nothing here builds a message, so a
// node is never asked to send its birth again. A metric a node names by alias number alone is
// read from the node's next birth message on. No package.
import { L } from './lang.mjs'
import { parseTopic, placeOf, topicsOf, decodePayload, metricValue, TYPE_NAMES } from './sparkplugB.mjs'

/**
 * @param {object} o
 * @param {string} o.sourceId
 * @param {object[]} o.tags   the source's tags whose topic is a Sparkplug one (field = metric name)
 * @returns {{ topics: string[], message: (topic: string, body: Buffer) => void, forgetAll: () => void }}
 */
export function createSparkplugTags({ sourceId, tags, onReading, onDrop = () => {}, log = () => {}, say = () => {} }) {
  const places = new Map()    // "group/node[/device]" → { key, nodeKey, tags: metric name → tags, aliases, types, waiting }
  for (const t of tags) {
    const place = placeOf(t.topic)
    if (!place) continue      // the settings check refuses such a topic before this
    if (!places.has(place.key)) places.set(place.key, { ...place, nodeKey: `${place.group}/${place.node}`, tags: new Map(), aliases: new Map(), types: new Map(), waiting: false, unreadable: false })
    const p = places.get(place.key)
    if (!p.tags.has(t.field)) p.tags.set(t.field, [])
    p.tags.get(t.field).push(t)
  }
  const said = new Map()      // tag id → the problem last said

  function note(t, problem) {
    if (problem === null) { if (said.delete(t.id)) say(L(`${t.id}: Yeniden okunuyor`, `${t.id}: Being read again`)); return }
    if (said.get(t.id) === problem) return
    said.set(t.id, problem)
    log(`TAG:${t.id}`, problem)
  }
  const forget = p => { p.aliases.clear(); p.types.clear(); p.waiting = false }
  const tagsOf = p => [...p.tags.values()].flat()

  function message(topic, body) {
    const sp = parseTopic(topic)
    if (!sp) return
    const nodeKey = `${sp.group}/${sp.node}`
    const key = sp.device === null ? nodeKey : `${nodeKey}/${sp.device}`
    if (sp.type === 'NDEATH' || sp.type === 'DDEATH') {
      // a node is gone with its devices; a device is gone alone
      const gone = [...places.values()].filter(p => (sp.type === 'NDEATH' ? p.nodeKey === nodeKey : p.key === key))
      for (const p of gone) { forget(p); onDrop(tagsOf(p).map(t => t.id)) }
      if (gone.length) log(`SRC:${sourceId}`, L(`${key} kapandığını bildirdi (${sp.type}); etiketleri yeni bir doğum mesajına kadar boş kalır`, `${key} said it is gone (${sp.type}); its tags stay empty until a new birth message`))
      return
    }
    // a node that is born again gives its devices new births too: what they said before is void
    if (sp.type === 'NBIRTH') for (const p of places.values()) if (p.nodeKey === nodeKey) forget(p)
    const p = places.get(key)
    if (!p) return
    let metrics
    try { metrics = decodePayload(body) } catch (e) {
      if (!p.unreadable) { p.unreadable = true; log(`SRC:${sourceId}`, L(`${key}: Mesaj Sparkplug B olarak okunamadı (${e.message})`, `${key}: A message could not be read as Sparkplug B (${e.message})`)) }
      return
    }
    p.unreadable = false
    const birth = sp.type === 'NBIRTH' || sp.type === 'DBIRTH'
    const at = new Date().toISOString()
    const seen = new Set()
    let nameless = 0
    for (const m of metrics) {
      if (birth && m.name !== null) {
        if (m.alias !== null) p.aliases.set(m.alias, m.name)
        p.types.set(m.name, m.datatype)
      }
      const name = m.name ?? (m.alias !== null ? p.aliases.get(m.alias) : undefined)
      if (name === undefined) { nameless++; continue }
      seen.add(name)
      const list = p.tags.get(name)
      if (!list || m.historical) continue   // a stored old value is not the machine's state now
      const datatype = m.datatype || p.types.get(name) || 0
      const value = metricValue(m, datatype)
      for (const t of list) {
        if (value === undefined) {
          note(t, m.isNull
            ? L(`"${name}" metriği boş geldi (${key})`, `metric "${name}" came empty (${key})`)
            : L(`"${name}" metriği tek bir değer değil (${TYPE_NAMES[datatype] ?? 'bilinmeyen tür'}); etiket olarak okunmaz (${key})`, `metric "${name}" is not one value (${TYPE_NAMES[datatype] ?? 'unknown type'}); it is not read as a tag (${key})`))
          onDrop([t.id])
          continue
        }
        note(t, null)
        onReading(t.id, value, at)
      }
    }
    if (birth) {
      // a birth names every metric the node or device has: a tag it does not name has no value
      p.waiting = false
      for (const [name, list] of p.tags) {
        if (seen.has(name)) continue
        for (const t of list) { note(t, L(`"${name}" metriği doğum mesajında yok (${key})`, `metric "${name}" is not in the birth message (${key})`)); onDrop([t.id]) }
      }
    } else if (nameless && !p.waiting) {
      p.waiting = true
      log(`SRC:${sourceId}`, L(`${key}: Mesajlar metrikleri takma numarayla adlandırıyor ve doğum mesajı henüz gelmedi. Adlar doğum mesajıyla öğrenilir; Connect kaynağa hiçbir şey yayınlamadığı için doğum mesajını kendisi istemez.`, `${key}: The messages name their metrics by alias number and no birth message has come yet. The names are learned from the birth message; Connect publishes nothing to the source, so it does not ask for one.`))
    }
  }

  return {
    topics: [...new Set([...places.values()].flatMap(topicsOf))],
    message,
    // The connection was away: a node may have started again meanwhile, with other alias
    // numbers. What the births said is forgotten: a value must never go to the wrong metric.
    forgetAll() { for (const p of places.values()) forget(p) },
  }
}
