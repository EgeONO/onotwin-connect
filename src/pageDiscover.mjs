// A one-off look at what a source offers, for the page: the topics an MQTT broker carries (a
// Sparkplug B message as the metrics it names), the nodes under one node of an OPC UA server, and
// for the sources that have no list of what they hold one read of one tag: an address of a Modbus
// device or an S7 controller, a field of an HTTP answer, a cell of a file, a column of a table.
// A trial read hands back that one value, cut short: never a whole answer, line or row.
// Each is ONE attempt
// with a time limit: it connects, looks, closes. Nothing is retried, so a wrong password is tried once a click and can lock
// no account. It only reads.
import { L } from './lang.mjs'
import { join } from 'node:path'
import { parsePayload, pickField } from './pick.mjs'
import { isSparkplugTopic, parseTopic, decodePayload, metricValue } from './sparkplugB.mjs'

const MAX_TOPICS = 300
const SAMPLE_CHARS = 240

/** The paths to the plain values inside a JSON message: [{ field, value }], a few levels deep. */
export function fieldsOf(data, max = 40) {
  const out = []
  const walk = (v, path, depth) => {
    if (out.length >= max) return
    if (v !== null && typeof v === 'object') {
      if (depth >= 4) return
      for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k, depth + 1)
    } else if (path) out.push({ field: path, value: v })
  }
  walk(data, '', 0)
  return out
}

/**
 * A Sparkplug B message as the page shows a topic: its metrics by name, as fields to pick.
 * Null for a message that carries no metric to pick (a death, a host's state, unreadable bytes).
 */
export function sparkplugEntry(topic, body, seen = null) {
  const sp = parseTopic(topic)
  if (!sp || sp.type.endsWith('DEATH')) return null
  let metrics
  try { metrics = decodePayload(body) } catch { return null }
  // what the messages before named stays: a data message holds only what changed
  const fields = new Map((seen?.fields ?? []).map(f => [f.field, f]))
  let nameless = seen?.nameless ?? 0
  for (const m of metrics) {
    if (m.name === null) { nameless++; continue }
    if (m.name.startsWith('Node Control/') || m.name === 'bdSeq') continue   // the node's own housekeeping
    const value = metricValue(m)
    if (value === undefined || fields.size >= 200) continue
    fields.set(m.name, { field: m.name, value: typeof value === 'string' && value.length > 80 ? `${value.slice(0, 80)}…` : value })
  }
  return {
    topic, sparkplug: true, nameless,
    sample: L(`Sparkplug B · ${fields.size} metrik`, `Sparkplug B · Metrics: ${fields.size}`),
    fields: [...fields.values()],
    count: (seen?.count ?? 0) + 1,
  }
}

/** Listens to every topic of an MQTT source for a few seconds: [{ topic, sample, fields, count }]. */
export async function listenMqtt(source, { seconds = 6 } = {}) {
  const mqtt = (await import('mqtt')).default
  const ms = Math.min(Math.max(Number(seconds) || 6, 2), 15) * 1000
  return new Promise((resolve, reject) => {
    const topics = new Map()
    let done = false, timer = null
    const client = mqtt.connect(source.url, {
      username: source.username || undefined,
      password: source.password || undefined,
      clientId: `onotwin-collector-look-${Math.random().toString(16).slice(2, 10)}`,
      reconnectPeriod: 0,      // one attempt
      connectTimeout: 8000,
      clean: true,
    })
    const finish = err => {
      if (done) return
      done = true
      clearTimeout(timer)
      client.end(true, {}, () => (err ? reject(err) : resolve({ topics: [...topics.values()].sort((a, b) => a.topic.localeCompare(b.topic)), more: topics.size >= MAX_TOPICS, seconds: ms / 1000 })))
    }
    client.on('connect', () => {
      client.subscribe('#', { qos: 0 }, err => { if (err) finish(new Error(L(`abone olunamadı: ${err.message}`, `could not subscribe: ${err.message}`))) })
      timer = setTimeout(() => finish(null), ms)
    })
    client.on('error', e => finish(new Error(e.message)))
    client.on('close', () => finish(new Error(L('Bağlanılamadı ya da bağlantı kapandı', 'Could not connect, or the connection closed'))))
    client.on('message', (topic, body) => {
      if (topic.startsWith('$')) return                       // the broker's own topics
      const seen = topics.get(topic)
      if (!seen && topics.size >= MAX_TOPICS) return
      if (isSparkplugTopic(topic)) {
        const entry = sparkplugEntry(topic, body, seen)
        if (entry) topics.set(topic, entry)
        return
      }
      const data = parsePayload(body)
      const text = typeof data === 'object' && data !== null ? JSON.stringify(data) : String(data)
      topics.set(topic, {
        topic,
        sample: text.length > SAMPLE_CHARS ? `${text.slice(0, SAMPLE_CHARS)}…` : text,
        fields: typeof data === 'object' && data !== null ? fieldsOf(data) : [],
        count: (seen?.count ?? 0) + 1,
      })
    })
  })
}

const within = (promise, ms, what) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error(L(`${what}: ${ms / 1000} saniyede yanıt gelmedi`, `${what}: ${ms / 1000} seconds without an answer`))), ms).unref()),
])

/**
 * The nodes under one node of an OPC UA server: [{ nodeId, name, kind, value?, dataType? }].
 * kind is 'Object' (can be opened further) or 'Variable' (can be read as a tag).
 */
export async function browseOpcua(source, { nodeId = null, dataDir }) {
  const {
    OPCUAClient, AttributeIds, MessageSecurityMode, SecurityPolicy, UserTokenType, BrowseDirection, NodeClass, DataType, VariantArrayType,
  } = await import('node-opcua-client')
  const { OPCUACertificateManager } = await import('node-opcua-certificate-manager')
  const { plainValue } = await import('./opcuaValue.mjs')

  // the collector's own certificate, the one the running source uses
  const certificates = new OPCUACertificateManager({ rootFolder: join(dataDir, 'opcua-pki'), automaticallyAcceptUnknownCertificate: true })
  let client = null, session = null
  try {
    await certificates.initialize()
    client = OPCUAClient.create({
      applicationName: 'OnoTwin Collector',
      clientCertificateManager: certificates,
      securityMode: MessageSecurityMode[source.securityMode ?? 'None'],
      securityPolicy: SecurityPolicy[source.securityPolicy ?? 'None'],
      endpointMustExist: false,
      connectionStrategy: { initialDelay: 500, maxDelay: 1000, maxRetry: 0 },   // one attempt
    })
    await within(client.connect(source.url), 12000, L('Sunucuya bağlanılamadı', 'Could not connect to the server'))
    session = await within(client.createSession(source.username
      ? { type: UserTokenType.UserName, userName: source.username, password: source.password ?? '' }
      : undefined), 12000, L('Oturum açılamadı', 'Could not sign in'))
    const result = await within(session.browse({
      nodeId: nodeId || 'ObjectsFolder',
      referenceTypeId: 'HierarchicalReferences',
      includeSubtypes: true,
      browseDirection: BrowseDirection.Forward,
      nodeClassMask: NodeClass.Object | NodeClass.Variable,
      resultMask: 63,
    }), 12000, L('Düğümler okunamadı', 'Could not read the nodes'))
    const refs = (result.references ?? []).slice(0, 500)
    const nodes = refs.map(r => ({
      nodeId: r.nodeId.toString(),
      name: r.displayName?.text || r.browseName?.name || r.nodeId.toString(),
      kind: r.nodeClass === NodeClass.Variable ? 'Variable' : 'Object',
    }))
    const vars = nodes.filter(n => n.kind === 'Variable')
    if (vars.length) {
      const values = await within(session.read(vars.map(n => ({ nodeId: n.nodeId, attributeId: AttributeIds.Value }))), 12000, L('Değerler okunamadı', 'Could not read the values')).catch(() => [])
      values.forEach((dv, i) => {
        const variant = dv?.value
        vars[i].dataType = DataType[variant?.dataType] ?? null
        if (dv?.statusCode?.isGood()) {
          const plain = plainValue(variant?.value, DataType[variant?.dataType], variant?.arrayType !== undefined && variant.arrayType !== VariantArrayType.Scalar)
          const text = typeof plain === 'object' && plain !== null ? JSON.stringify(plain) : String(plain)
          vars[i].value = text.length > 80 ? `${text.slice(0, 80)}…` : text
        } else vars[i].bad = dv?.statusCode?.name ?? L('durum yok', 'no status')
      })
    }
    return { nodes, more: (result.references ?? []).length > refs.length }
  } catch (e) {
    const first = String(e.message ?? e).split('\n')[0]
    throw new Error(/BadUserAccessDenied|BadIdentityToken|BadUserSignatureInvalid/.test(first) ? L(`Sunucu kullanıcı adını ya da şifreyi kabul etmedi (${first})`, `The server did not accept the user name or password (${first})`) : first)
  } finally {
    try { await session?.close() } catch { /* already gone */ }
    try { await client?.disconnect() } catch { /* already gone */ }
    try { await certificates.dispose() } catch { /* already gone */ }
  }
}

/** One read of one tag from a Modbus device: { value }. */
export async function readModbusOnce(source, tag) {
  const { openModbus, MODBUS_DEFAULTS, onTheWire } = await import('./modbusSource.mjs')
  const { planReads, tagValue } = await import('./modbusFrame.mjs')
  const cfg = { ...MODBUS_DEFAULTS, ...Object.fromEntries(Object.entries(source).filter(([, v]) => v !== undefined && v !== null && v !== '')) }
  const link = openModbus({ host: cfg.host, port: cfg.port, timeoutMs: Math.min(cfg.timeoutMs, 8000) })
  try {
    await link.ready
    const [group] = planReads(onTheWire([tag], cfg.addressBase), cfg.unitId)
    const value = tagValue(group, await link.read(group), group.tags[0], cfg.wordOrder)
    if (value === null || value === undefined) throw new Error(L('Okunan değer bir sayı değil', 'The value read is not a number'))
    return { value }
  } finally { link.close() }
}

/** One read of one address from an S7 controller: { value }. */
export async function readS7Once(source, tag) {
  const { openS7, S7_DEFAULTS, plainS7Value } = await import('./s7Source.mjs')
  const cfg = { ...S7_DEFAULTS, ...Object.fromEntries(Object.entries(source).filter(([, v]) => v !== undefined && v !== null && v !== '')) }
  const link = openS7({ host: cfg.host, port: cfg.port, rack: cfg.rack, slot: cfg.slot, timeoutMs: Math.min(cfg.timeoutMs, 8000), addresses: [tag.address] })
  try {
    await link.open()
    const raw = (await link.readAll())[tag.address]
    const value = plainS7Value(raw)
    if (value === undefined) throw new Error(raw === undefined ? L('Bu adres tanınmadı', 'The address was not taken') : L(`Adres okunamadı (${Array.isArray(raw) ? 'dizi' : raw}). Bloğun var olduğunu, adresin bloğun içinde kaldığını ve denetleyicide dışarıdan okuma izninin açık olduğunu denetleyin`, `The address could not be read (${Array.isArray(raw) ? 'an array' : raw}). Check that the block exists, that the address is inside it, and that the controller allows reading from outside`))
    return { value }
  } finally { await link.close() }
}

const shortly = (value, max = 240) => {
  if (typeof value === 'string') return value.length > max ? `${value.slice(0, max)}…` : value
  if (value !== null && typeof value === 'object') { const text = JSON.stringify(value); return text.length > max ? `${text.slice(0, max)}…` : value }
  return value
}

/** One read of one tag from an HTTP source: { value }. */
export async function readHttpOnce(source, tag) {
  const { httpGet, tagUrl, requestHeaders, HTTP_DEFAULTS } = await import('./httpSource.mjs')
  const { withDefaults } = await import('./pollLoop.mjs')
  const cfg = withDefaults(HTTP_DEFAULTS, source)
  const url = tagUrl(cfg, tag)
  if (!url) throw new Error(L('Yol kaynağın adresiyle birleşmiyor', 'The path does not join the address of the source'))
  const data = await httpGet(url, { headers: requestHeaders(cfg), timeoutMs: Math.min(cfg.timeoutMs, 8000), allowSelfSigned: cfg.allowSelfSigned === true })
  const value = pickField(data, tag.field)
  if (value === undefined) {
    const names = data !== null && typeof data === 'object' ? fieldsOf(data, 12).map(f => f.field) : []
    throw new Error(names.length
      ? L(`"${tag.field}" alanı yanıtta yok. Yanıttaki alanlar: ${names.join(', ')}`, `Field "${tag.field}" is not in the answer. Fields in the answer: ${names.join(', ')}`)
      : L(`"${tag.field}" alanı yanıtta yok; yanıt tek bir değer`, `Field "${tag.field}" is not in the answer; the answer is one value`))
  }
  return { value: shortly(value) }
}

/** One read of one tag from a file source: { value }. One cell, cut short: never a line of the file. */
export async function readFileOnce(source, tag) {
  const { FILE_DEFAULTS, newestFile, readEnds, pickCell, fileProblem } = await import('./fileSource.mjs')
  const { readRows, DELIMITERS } = await import('./csvText.mjs')
  const { withDefaults } = await import('./pollLoop.mjs')
  const cfg = withDefaults(FILE_DEFAULTS, source)
  let table
  try {
    const ends = await readEnds(await newestFile(cfg.path), cfg.encoding)
    // a trial is one look: the last line is taken as it stands
    table = { ...readRows(ends, { header: cfg.header !== false, delimiter: cfg.delimiter ? DELIMITERS[cfg.delimiter] : null }, true), whole: ends.whole }
  } catch (e) { throw new Error(fileProblem(e)) }
  const r = pickCell(table, cfg, tag)
  if (!('value' in r)) throw new Error(r.problem)
  return { value: shortly(r.value) }
}

/** One read of one tag from a database source: { value }. One connection, one statement. */
export async function readSqlOnce(source, tag, { driver = null } = {}) {
  const { SQL_DEFAULTS, openSql, readRow, closeSql } = await import('./sqlSource.mjs')
  const { withDefaults } = await import('./pollLoop.mjs')
  const cfg = withDefaults(SQL_DEFAULTS, source)
  cfg.timeoutMs = Math.min(cfg.timeoutMs, 8000)
  const client = await openSql(cfg, { driver })
  try {
    const r = await readRow(client, cfg, [tag.column], tag.row)
    if (r.problem) throw new Error(r.problem)
    const value = r.values.get(tag.column)
    if (value === undefined) throw new Error(L(`"${tag.column}" sütununun değeri boş`, `The value of column "${tag.column}" is empty`))
    return { value: shortly(value) }
  } finally { await closeSql(client) }
}

/**
 * One connection to a source with what is on the page, to say whether it can be reached before
 * anything is saved: { detail }. It connects (and signs in where the source asks), then closes.
 * Like every look here it is one attempt, and it only reads.
 */
export async function testSource(source, { dataDir } = {}) {
  const set = Object.fromEntries(Object.entries(source).filter(([, v]) => v !== undefined && v !== null && v !== ''))
  if (source.type === 'mqtt') {
    const r = await listenMqtt(source, { seconds: 2 })
    return { detail: L(`Bağlandı. ${r.seconds} saniyede ${r.topics.length} konu geldi`, `Connected. Topics heard in ${r.seconds} seconds: ${r.topics.length}`) }
  }
  if (source.type === 'opcua') {
    const r = await browseOpcua(source, { nodeId: null, dataDir })
    return { detail: L(`Bağlandı ve oturum açıldı. Sunucunun en üstünde ${r.nodes.length} düğüm var`, `Connected and signed in. Nodes at the top of the server: ${r.nodes.length}`) }
  }
  if (source.type === 'modbus') {
    const { openModbus, MODBUS_DEFAULTS } = await import('./modbusSource.mjs')
    const cfg = { ...MODBUS_DEFAULTS, ...set }
    const link = openModbus({ host: cfg.host, port: cfg.port, timeoutMs: Math.min(cfg.timeoutMs, 8000) })
    try { await within(link.ready, 9000, L('Cihaza bağlanılamadı', 'Could not connect to the device')) } finally { link.close() }
    return { detail: L('Bağlantı kuruldu. Bir adres, etiketin yanındaki Dene ile okunur', 'Connection made. An address is read with Try beside its tag') }
  }
  if (source.type === 's7') {
    const { openS7, S7_DEFAULTS } = await import('./s7Source.mjs')
    const cfg = { ...S7_DEFAULTS, ...set }
    const link = openS7({ host: cfg.host, port: cfg.port, rack: cfg.rack, slot: cfg.slot, timeoutMs: Math.min(cfg.timeoutMs, 8000), addresses: [], single: true })
    try { await link.open() } finally { await link.close() }
    return { detail: L('Denetleyiciye bağlanıldı. Bir adres, etiketin yanındaki Dene ile okunur', 'Connected to the controller. An address is read with Try beside its tag') }
  }
  if (source.type === 'http') {
    await readHttpOnce(source, {})
    return { detail: L('Sunucu yanıt verdi', 'The server answered') }
  }
  if (source.type === 'file') {
    const { FILE_DEFAULTS, newestFile, readEnds, fileProblem } = await import('./fileSource.mjs')
    const { readRows, DELIMITERS } = await import('./csvText.mjs')
    const { withDefaults } = await import('./pollLoop.mjs')
    const cfg = withDefaults(FILE_DEFAULTS, source)
    try {
      const ends = await readEnds(await newestFile(cfg.path), cfg.encoding)
      const table = readRows(ends, { header: cfg.header !== false, delimiter: cfg.delimiter ? DELIMITERS[cfg.delimiter] : null }, true)
      const columns = table.columns?.length ?? table.rows.at(-1)?.length ?? 0
      return { detail: L(`Dosya okundu. ${columns} sütun var`, `The file was read. Columns: ${columns}`) }
    } catch (e) { throw new Error(fileProblem(e)) }
  }
  if (source.type === 'sql') {
    const { SQL_DEFAULTS, openSql, closeSql } = await import('./sqlSource.mjs')
    const { withDefaults } = await import('./pollLoop.mjs')
    const cfg = withDefaults(SQL_DEFAULTS, source)
    cfg.timeoutMs = Math.min(cfg.timeoutMs, 8000)
    const client = await openSql(cfg)
    await closeSql(client)
    return { detail: L('Bağlandı ve oturum açıldı. Bir sütun, etiketin yanındaki Dene ile okunur', 'Connected and signed in. A column is read with Try beside its tag') }
  }
  throw new Error(L('Bu kaynak türü buradan denenmez', 'This source type is not tested from here'))
}
