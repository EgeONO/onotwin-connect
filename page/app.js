// The collector's page. Plain script, no library, nothing loaded from outside.
// Everything that comes from the network (topic names, messages, node names, error text) is put
// on the page as text, never as markup.
'use strict'

// ── the words ──
// Two languages, one page: every text is written as L(<Turkish>, <English>). The collector says
// which one it speaks (a meta tag); with none chosen yet the browser's language decides, and the
// choice is told to the collector so its own messages and its log follow.
const SAID = document.querySelector('meta[name="collector-lang"]')?.content ?? ''
const LANG = SAID === 'tr' || SAID === 'en' ? SAID : (/^tr\b/i.test(navigator.language || '') ? 'tr' : 'en')
const LOCALE = LANG === 'en' ? 'en-GB' : 'tr-TR'
const L = (tr, en) => (LANG === 'en' ? en : tr)
document.documentElement.lang = LANG
const T = {
  tabs: { status: L('Durum', 'Status'), sources: L('Kaynaklar', 'Sources'), tags: L('Etiketler', 'Tags'), machines: L('Makineler', 'Machines'), outputs: L('Çıkışlar', 'Outputs'), file: L('Ayar dosyası', 'Settings file'), log: L('Günlük', 'Log') },
  pill: { live: L('Çalışıyor', 'Running'), degraded: L('Dikkat', 'Attention'), fault: L('Durdu', 'Stopped'), offline: L('Kurulum bekliyor', 'Waiting for setup'), connecting: L('Bağlanıyor', 'Connecting') },
  fields: {
    status: L('Durum', 'Status'), cycleCount: L('Üretim sayacı', 'Production counter'), cycleTime: L('Planlanan çevrim süresi (sn)', 'Planned cycle time (s)'), productionStart: L('İşin başlangıcı', 'Job start'),
    operator: L('Operatör', 'Operator'), operation: L('Operasyon', 'Operation'), oee: 'OEE', performance: L('Performans', 'Performance'), quality: L('Kalite', 'Quality'), availability: L('Kullanılabilirlik', 'Availability'),
    avgCycleTime: L('Ortalama çevrim süresi (sn)', 'Average cycle time (s)'), downtime: L('Toplam duruş süresi', 'Total stop time'), netDuration: L('Net üretim süresi', 'Net production time'), downtimeDuration: L('Süren duruşun süresi', 'Current stop duration'),
    downtimeStart: L('Süren duruşun başlangıcı', 'Current stop start'), workOrderAmount: L('İş emri miktarı', 'Work order quantity'), counterMultiplier: L('Sayaç çarpanı', 'Counter multiplier'), materialCode: L('Malzeme kodu', 'Material code'),
    material: L('Malzeme', 'Material'), toolCode: L('Kalıp kodu', 'Tool code'), toolName: L('Kalıp adı', 'Tool name'), machineName: L('Makine adı', 'Machine name'),
  },
  types: { mqtt: 'MQTT', opcua: 'OPC UA', modbus: 'Modbus TCP', s7: 'S7', http: 'HTTP/JSON', file: L('Dosya (CSV)', 'File (CSV)'), sql: L('Veritabanı', 'Database'), 'mes-soap': 'MES', 'energy-rest': L('Enerji', 'Energy') },
}
// The sources read tag by tag. The first two can be looked through for what they offer; a Modbus
// device and an S7 controller hold no list of their own, so their addresses are typed and tried.
const TAG_TYPES = ['mqtt', 'opcua', 'modbus', 's7', 'http', 'file', 'sql']
const BROWSABLE = ['mqtt', 'opcua']
const POLLED = ['modbus', 's7']
// the sources whose tags are typed and read once to try: they hold no list to look through
const TRYABLE = ['modbus', 's7', 'http', 'file', 'sql']
// what a tag carries for each source type; the rest is taken away when its source changes
const TAG_KEYS = { mqtt: ['topic', 'field'], opcua: ['nodeId', 'field'], modbus: ['table', 'address', 'dataType', 'bit', 'wordOrder', 'scale', 'unitId'], s7: ['address'], http: ['path', 'field'], file: ['column', 'row'], sql: ['column', 'row'] }
// the tables by the names a device's own document uses; the note under the tag list says what each is
const MODBUS_TABLES = [['holding', 'Holding'], ['input', 'Input'], ['coil', 'Coil'], ['discrete', 'Discrete']]
const MODBUS_TYPES = ['uint16', 'int16', 'uint32', 'int32', 'float32', 'uint64', 'int64', 'float64', 'bit']

// ── small tools ──
const TOKEN = document.querySelector('meta[name="collector-token"]').content
const $ = id => document.getElementById(id)
const clone = v => JSON.parse(JSON.stringify(v))
const isKeep = v => !!v && typeof v === 'object' && v.$keep === true

/** An element: h('div', { class: 'x', onclick }, child, 'text', …). Text is always text. */
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue
    if (k === 'class') el.className = v
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
    else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'hidden' || k === 'selected') el[k] = v
    else el.setAttribute(k, v === true ? '' : v)
  }
  for (const kid of kids.flat(Infinity)) if (kid !== null && kid !== undefined && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)))
  return el
}

async function api(path, body) {
  const res = await fetch(path, body === undefined
    ? { headers: { 'X-Collector-Token': TOKEN } }
    : { method: 'POST', headers: { 'X-Collector-Token': TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`)
  return json
}

function ago(iso) {
  if (!iso) return ''
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000))
  if (s < 60) return L(`${s} sn önce`, `${s} s ago`)
  if (s < 3600) return L(`${Math.floor(s / 60)} dk önce`, `${Math.floor(s / 60)} min ago`)
  if (s < 86400) return L(`${Math.floor(s / 3600)} sa önce`, `${Math.floor(s / 3600)} h ago`)
  return L(`${Math.floor(s / 86400)} gün önce`, `${Math.floor(s / 86400)} d ago`)
}
const show = v => (v === undefined ? '' : v === null ? L('Boş', 'Empty') : typeof v === 'object' ? JSON.stringify(v) : String(v))
/**
 * An error as a person reads it: the usual network codes in words, and no product name the
 * plant may not have. The log file keeps the text as the program wrote it.
 */
const WHY = [
  [/ECONNREFUSED/, L('Bağlantı reddedildi: Adres ya da port yanlış olabilir, ya da karşıdaki program kapalı', 'Connection refused: The address or port may be wrong, or the program on the other side is not running')],
  [/ETIMEDOUT|network timeout|timed out/i, L('Yanıt gelmedi: Adres yanlış olabilir ya da ağ erişimi yok', 'No answer: The address may be wrong or the network cannot be reached')],
  [/ENOTFOUND|EAI_AGAIN/, L('Adres bulunamadı: Bilgisayar adı çözülemiyor', 'Address not found: The computer name cannot be resolved')],
  [/EHOSTUNREACH|ENETUNREACH/, L('Ağdan ulaşılamıyor', 'Not reachable over the network')],
  [/ECONNRESET|socket hang up|other side closed/, L('Bağlantı karşı taraftan kesildi', 'The other side closed the connection')],
  [/Not authorized|Bad username or password/i, L('Kullanıcı adı ya da şifre kabul edilmedi', 'User name or password was not accepted')],
  [/self.signed certificate|unable to verify the first certificate|unable to get local issuer certificate|certificate has expired|ERR_TLS_CERT_ALTNAME_INVALID|does not match certificate/i, L('Sunucunun sertifikası doğrulanamadı', 'The certificate of the server could not be verified')],
  [/HTTP 401|HTTP 403/, L('Sunucu anahtarı kabul etmedi', 'The server did not accept the key')],
]
function friendly(text) {
  const t = String(text ?? '').replace(/PowerHUD/g, L('Enerji kaynağı', 'Energy source'))
  const why = WHY.find(([re]) => re.test(t))
  return why ? `${why[1]} (${t})` : t
}
/** The names the plant gave (sources, tags, machines): shown as written, never recapitalised. */
function ownNames() {
  const s = S.state?.status
  return new Set(s ? [...s.sources.map(x => x.id), ...s.tags.map(x => x.id), ...s.ono.machines.map(x => x.id), ...s.ono.mesMachines.map(x => x.id)] : [])
}
const cap = s => { const t = String(s ?? ''); return t ? t[0].toLocaleUpperCase(LOCALE) + t.slice(1) : t }

let toastTimer = null
function toast(text) {
  const el = $('toast')
  el.textContent = text
  el.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { el.hidden = true }, 4200)
}

// ── what the page knows ──
const S = {
  tab: 'status',
  state: null,          // /api/state: what runs
  saved: null,          // the settings as saved (secrets as markers)
  draft: null,          // the settings being edited
  readOnly: false,
  exists: false,
  meta: { required: [], fields: [], noConstant: [] },
  result: null,         // the last check or save: { ok, errors, warnings }
  machine: 0,           // the machine open in the Makineler tab
  look: null,           // what a look at a source found
  upload: null,         // a settings file read from disk, waiting to be applied
  logErrorsOnly: false,
  fromUpload: false,    // the draft is a loaded file: saving it replaces the whole settings file
}
const EMPTY = () => ({
  sources: [], tags: [],
  local: { enabled: true, host: '127.0.0.1', port: 18883, prefix: 'onotwin', username: '', password: '' },
  api: { enabled: true, host: '127.0.0.1', port: 18884, key: '' },
  publish: { enabled: false, url: '', username: '', password: '', prefix: 'onotwin' },
  database: { enabled: false, host: '', database: '', username: '', password: '', table: 'onotwin_values' },
  ono: { enabled: false, url: '', token: '', factoryId: '', intervalMs: 60000, machines: [] },
})
const dirty = () => !!S.draft && JSON.stringify(S.draft) !== JSON.stringify(S.saved ?? EMPTY())
/** A first collector's file is not edited here, unless a loaded file is about to take its place. */
const locked = () => S.readOnly && !S.fromUpload
function openUploadInForms() {
  S.draft = shape(S.upload.config)
  S.fromUpload = true
  S.upload = null
  S.result = null
  S.tab = 'outputs'
  render()
  toast(L('Dosya formlarda açıldı. Eksikleri tamamlayıp kaydedin', 'File opened in the forms. Fill in what is missing and save'))
}
const tagSources = () => S.draft.sources.filter(s => TAG_TYPES.includes(s.type))
/** A tag made to fit its source's type: what belongs to another type goes, what this one needs is there. */
function fitTag(t, type) {
  const keep = new Set(TAG_KEYS[type] ?? [])
  for (const k of Object.values(TAG_KEYS).flat()) if (!keep.has(k)) delete t[k]
  if (type === 'opcua') t.nodeId ??= ''
  else if (type === 'mqtt') t.topic ??= ''
  // no address is filled in for the person: an address nobody typed must not be read
  else if (type === 'modbus') { t.table ??= 'holding'; if (typeof t.address !== 'number') delete t.address }
  else if (type === 's7') { if (typeof t.address !== 'string') t.address = '' }
  else if (type === 'file' || type === 'sql') t.column ??= ''
  TRIES.delete(t)
  return t
}
/** A trial read of a tag (the sources that cannot be looked through): the tag → { busy } | { value } | { error }. Never saved. */
const TRIES = new WeakMap()
async function tryRead(t) {
  const source = S.draft.sources.find(s => s.id === t.source)
  if (!source || TRIES.get(t)?.busy) return
  TRIES.set(t, { busy: true })
  render()
  let r
  try { r = await api('/api/try-read', { source, tag: t }) } catch (e) { r = { error: e.message } }
  TRIES.set(t, r.error ? { error: r.error } : { value: r.value })
  render()
}
const liveTag = id => S.state?.status?.tags.find(t => t.id === id) ?? null
/** A connection test of a source as it stands on the page: the source → { busy } | { detail } | { error }. Never saved. */
const TESTS = new WeakMap()
async function testSource(s) {
  if (TESTS.get(s)?.busy) return
  TESTS.set(s, { busy: true })
  render()
  let r
  try { r = await api('/api/test-source', { source: s }) } catch (e) { r = { error: e.message } }
  TESTS.set(s, r.error ? { error: r.error } : { detail: r.detail })
  render()
}

/** The draft always has the lists and blocks the forms write into. */
function shape(cfg) {
  const d = cfg ? clone(cfg) : EMPTY()
  if (!Array.isArray(d.sources)) d.sources = []
  if (!Array.isArray(d.tags)) d.tags = []
  d.local = { ...(d.local || {}) }
  d.api = { ...(d.api || {}) }
  d.publish = { ...(d.publish || {}) }
  d.database = { ...(d.database || {}) }
  d.ono = { ...(d.ono || {}) }
  if (!Array.isArray(d.ono.machines)) d.ono.machines = []
  for (const m of d.ono.machines) if (!m.fields || typeof m.fields !== 'object') m.fields = {}
  return d
}

async function loadSettings() {
  const r = await api('/api/config')
  S.exists = r.exists
  S.readOnly = r.readOnly
  S.meta = r.meta || S.meta
  S.saved = r.config ? shape(r.config) : null
  S.draft = S.readOnly ? null : shape(r.config)
  S.fromUpload = false
  if (!S.saved && !S.readOnly) S.saved = EMPTY()
}

// ── where a setting lives ──
// Every input says which setting it edits (data-path, "sources.0.host"). A problem the check
// finds is shown at its input, and the keyboard keeps its place when the page is drawn again.
const PATHS = new WeakMap()
const at = (obj, prefix) => { if (obj && typeof obj === 'object') PATHS.set(obj, prefix); return obj }
const pathOf = (obj, key) => (PATHS.has(obj) ? `${PATHS.get(obj)}.${key}` : null)

// ── inputs bound to the draft ──
/**
 * Something on the page changed. While problems are showing they are checked again shortly, so
 * a mark stays on its input until that input is right; with none showing the last result goes.
 */
let recheck = null
function touched() {
  clearTimeout(recheck)
  if (S.result?.errors?.length && !S.result.restored) recheck = setTimeout(() => checkDraft(true), 450)
  else S.result = null
  renderSaveBar(); renderTabs()
}

function text(obj, key, opts = {}) {
  return h('input', {
    type: 'text', value: obj[key] ?? '', placeholder: opts.placeholder, spellcheck: 'false', autocomplete: 'off', 'aria-label': opts.label, 'data-path': pathOf(obj, key),
    oninput: e => { obj[key] = e.target.value; opts.after?.(e.target.value); touched() },
  })
}
function number(obj, key, opts = {}) {
  const scale = opts.scale ?? 1
  return h('input', {
    type: 'number', value: obj[key] === undefined || obj[key] === null || obj[key] === '' ? '' : obj[key] / scale, min: opts.min, max: opts.max, placeholder: opts.placeholder, 'data-path': pathOf(obj, key),
    oninput: e => { if (e.target.value === '') delete obj[key]; else obj[key] = Number(e.target.value) * scale; touched() },
  })
}
/** A password or key: never shown; empty means "as saved" when one is saved. */
function secret(obj, key) {
  const had = isKeep(obj[key])
  return h('input', {
    type: 'password', value: had ? '' : (obj[key] ?? ''), autocomplete: 'new-password', 'data-path': pathOf(obj, key),
    placeholder: had ? L('Kayıtlı. Değiştirmek için yazın', 'Saved. Type to change it') : '',
    oninput: e => { obj[key] = e.target.value || (had ? { $keep: true } : ''); touched() },
  })
}
function select(obj, key, options, opts = {}) {
  const cur = obj[key] ?? opts.fallback ?? ''
  return h('select', { 'aria-label': opts.label, 'data-path': pathOf(obj, key), onchange: e => { obj[key] = e.target.value; opts.after?.(e.target.value); touched(); if (opts.redraw) render() } },
    options.map(o => { const [value, label] = Array.isArray(o) ? o : [o, o]; return h('option', { value, selected: value === cur }, label) }))
}
/** A choice between numbers, kept as a number. */
function numberSelect(obj, key, options, fallback) {
  const cur = obj[key] ?? fallback
  return h('select', { 'data-path': pathOf(obj, key), onchange: e => { obj[key] = Number(e.target.value); touched() } },
    options.map(([value, label]) => h('option', { value: String(value), selected: value === cur }, label)))
}
function toggle(obj, key, label, opts = {}) {
  return h('label', { class: 'check' },
    h('input', { type: 'checkbox', 'data-path': pathOf(obj, key), checked: opts.onByDefault ? obj[key] !== false : obj[key] === true, onchange: e => { obj[key] = e.target.checked; opts.after?.(e.target.checked); touched(); render() } }), label)
}
/** A card's top line: its title, then whatever acts on the card. */
function head(title, ...rest) {
  const kids = rest.flat(Infinity).filter(k => k !== null && k !== undefined && k !== false)
  return h('div', { class: 'cardhead' }, h('h2', {}, title), kids)
}
const field = (label, input, hint, wide) => h('label', { class: `field${wide ? ' wide' : ''}` }, h('span', {}, label), input, hint ? h('small', {}, hint) : null)

// ── problems, said where they are ──
// The check names a place the way the settings file does ("sources[0].host: …"). The page turns
// that into the name the person gave and the label on the form, marks the input, counts the
// problems on the section's tab and takes the keyboard to the input on a click.
const KEY_WORDS = {
  id: L('Ad', 'Name'), url: L('Adres', 'Address'), host: L('IP adresi', 'IP address'), port: 'Port', username: L('Kullanıcı adı', 'User name'), password: L('Şifre', 'Password'),
  path: L('Yol', 'Path'), delimiter: L('Ayırıcı', 'Delimiter'), encoding: L('Karakter kodlaması', 'Character encoding'), keyColumn: L('Satırı seçen sütun', 'Column that names the row'), orderColumn: L('Sıralama sütunu', 'Order column'),
  pollMs: L('Okuma aralığı', 'Read interval'), staleMs: L('Sessiz sayılma süresi', 'Silent after'), samplingMs: L('Örnekleme aralığı', 'Sampling interval'), database: L('Veritabanı', 'Database'), table: L('Tablo', 'Table'),
  token: L('Anahtar', 'Key'), tokenHeader: L('Anahtarın başlığı', 'Header of the key'), unitId: L('Birim numarası', 'Unit number'), addressBase: L('İlk adres', 'First address'), wordOrder: L('Sözcük sırası', 'Word order'),
  rack: L('Raf', 'Rack'), slot: L('Yuva', 'Slot'), securityMode: L('Mesaj güvenliği', 'Message security'), securityPolicy: L('Güvenlik ilkesi', 'Security policy'),
  source: L('Kaynak', 'Source'), topic: L('Konu', 'Topic'), nodeId: L('Düğüm', 'Node'), address: L('Adres', 'Address'), field: L('Alan', 'Field'), column: L('Sütun', 'Column'), row: L('Satır', 'Row'), dataType: L('Veri türü', 'Data type'), bit: 'Bit',
  prefix: L('Konu ön eki', 'Topic prefix'), factoryId: L('Fabrika kimliği', 'Factory id'), intervalMs: L('Gönderim turu', 'Send round'), tag: L('Etiket', 'Tag'),
}
/** One problem: { tab, item, path, where, text }. A problem with no place on the page keeps its text whole. */
function locate(message) {
  const msg = String(message ?? '')
  const d = S.draft
  let m
  if (d && (m = /^(sources|tags)\[(\d+)\](?:\.([A-Za-z]+))?: ([\s\S]*)$/.exec(msg))) {
    const [, list, i, key, rest] = m
    const name = d[list][Number(i)]?.id || (list === 'sources' ? L('Adsız kaynak', 'Unnamed source') : L('Adsız etiket', 'Unnamed tag'))
    const kind = list === 'sources' ? L('Kaynak', 'Source') : L('Etiket', 'Tag')
    // a database's address is labelled "Server" on its form
    const word = key === 'host' && d[list][Number(i)]?.type === 'sql' ? L('Sunucu', 'Server') : KEY_WORDS[key] ?? key
    return { tab: list, item: `${list}.${i}`, path: key ? `${list}.${i}.${key}` : null, where: [`${kind} ${name}`, key ? word : null].filter(Boolean).join(' › '), text: rest }
  }
  if (d && (m = /^ono\.machines\[(\d+)\](?:\.fields\.([A-Za-z]+))?(?:\.([A-Za-z]+))?: ([\s\S]*)$/.exec(msg))) {
    const [, i, fieldName, key, rest] = m
    const name = d.ono.machines[Number(i)]?.id || L('Adsız makine', 'Unnamed machine')
    const base = `ono.machines.${i}`
    return { tab: 'machines', machine: Number(i), item: base, path: fieldName ? `${base}.fields.${fieldName}${key ? `.${key}` : ''}` : key ? `${base}.${key}` : null,
      where: [`${L('Makine', 'Machine')} ${name}`, fieldName ? T.fields[fieldName] ?? fieldName : key ? KEY_WORDS[key] ?? key : null].filter(Boolean).join(' › '), text: rest }
  }
  if ((m = /^(local|api|publish|database|ono|app)(?:\.([A-Za-z]+))?: ([\s\S]*)$/.exec(msg))) {
    const [, block, key, rest] = m
    const title = { local: L('Yerleşik MQTT sunucusu', 'Built-in MQTT server'), api: 'HTTP API', publish: L('Dış MQTT sunucusu', 'Outside MQTT server'), database: L('Veritabanı', 'Database'), ono: L('OnoTwin sunucusu', 'OnoTwin server'), app: L('Uygulamadaki ayarlar', 'Settings in the app') }[block]
    // a problem with the list of machines belongs to their own section
    if (key === 'machines') return { tab: 'machines', item: null, path: null, where: T.tabs.machines, text: rest }
    // the labels these two carry on the OnoTwin server's form
    const word = { 'api.key': L('Anahtar', 'Key'), 'api.host': L('Kimler bağlanabilir', 'Who can connect'), 'publish.url': L('Sunucu adresi', 'Server address'), 'publish.qos': L('Teslim', 'Delivery'), 'publish.clientId': L('İstemci adı', 'Client name'), 'publish.retain': L('Son değeri sunucuda sakla', 'Keep the last value on the server'), 'publish.allowSelfSigned': L('Sertifikayı denetleme', 'Do not check the certificate'), 'database.host': L('Sunucu', 'Server'), 'database.createTable': L('Tablo yoksa oluştur', 'Make the table when it is not there'), 'database.changesOnly': L('Yalnız değişen değeri yaz', 'Write a value only when it changes'), 'database.ssl': L('Şifreli bağlantı', 'Encrypted connection'), 'database.allowSelfSigned': L('Sertifikayı denetleme', 'Do not check the certificate'), 'ono.url': L('Sunucu adresi', 'Server address'), 'ono.token': L('Connect anahtarı', 'Connect key'), 'app.url': L('Ayar adresi', 'Settings address'), 'app.key': L('Connect anahtarı', 'Connect key') }[`${block}.${key}`] ?? KEY_WORDS[key] ?? key
    return { tab: 'outputs', item: block, path: key ? `${block}.${key}` : null, where: [title, key ? word : null].filter(Boolean).join(' › '), text: rest }
  }
  if ((m = /^(sources|tags): ([\s\S]*)$/.exec(msg))) return { tab: m[1], item: null, path: null, where: T.tabs[m[1]], text: m[2] }
  return { tab: null, item: null, path: null, where: null, text: msg }
}
const problems = () => (S.result?.errors ?? []).map(locate)
/** Opens the section a problem is in and puts the keyboard on its input. */
function goTo(p) {
  if (!p.tab) return
  S.tab = p.tab
  if (p.machine !== undefined) S.machine = p.machine
  render()
  const main = $('main')
  const el = (p.path && main.querySelector(`[data-path="${CSS.escape(p.path)}"]`)) || (p.item && main.querySelector(`[data-item="${CSS.escape(p.item)}"]`))
  if (!el) return
  el.scrollIntoView({ block: 'center' })
  const target = el.matches('input, select, button') ? el : el.querySelector('input, select')
  target?.focus({ preventScroll: true })
}
/** Marks, on the section showing, the inputs and items the last check found wrong. Draws nothing else again. */
function markProblems() {
  const main = $('main')
  for (const el of main.querySelectorAll('.fielderr')) el.remove()
  for (const el of main.querySelectorAll('[aria-invalid]')) el.removeAttribute('aria-invalid')
  for (const el of main.querySelectorAll('.haserr')) el.classList.remove('haserr')
  for (const p of problems()) {
    if (p.tab !== S.tab || (p.machine !== undefined && p.machine !== S.machine)) continue
    const input = p.path ? main.querySelector(`[data-path="${CSS.escape(p.path)}"]`) : null
    const note = h('div', { class: 'fielderr' }, p.text)
    if (input) {
      input.setAttribute('aria-invalid', 'true')
      // beside its input; two inputs that make one setting keep the note under both
      ;(input.closest('.pair, .check') ?? input).after(note)
      continue
    }
    const item = p.item ? main.querySelector(`[data-item="${CSS.escape(p.item)}"]`) : null
    if (!item) continue
    item.classList.add('haserr')
    // a card says it under its title, a table row in its first cell
    if (item.tagName === 'TR') item.firstElementChild?.append(note)
    else (item.querySelector('.cardhead') ?? item.firstElementChild)?.after(note)
  }
}

// ── the keyboard's place ──
let drawn = null   // the section (and machine) the page shows now
// A section is drawn again whole. What had the keyboard gets it back: an input by the setting it
// edits, anything else (Add, Delete, Try) by where it stands.
function holdFocus(region) {
  const el = document.activeElement
  if (!el || el === document.body || !region.contains(el)) return null
  const trail = []
  for (let n = el; n !== region; n = n.parentElement) trail.unshift([...n.parentElement.children].indexOf(n))
  let caret = null
  try { if (typeof el.selectionStart === 'number') caret = [el.selectionStart, el.selectionEnd] } catch { /* this input has no caret */ }
  return { path: el.dataset.path ?? null, tag: el.tagName, trail, caret, view: region.id === 'main' ? drawn : null }
}
function giveFocus(region, held) {
  if (!held) return
  let el = held.path ? region.querySelector(`[data-path="${CSS.escape(held.path)}"]`) : null
  if (!el && (region.id !== 'main' || held.view === `${S.tab}/${S.machine}`)) {
    el = region
    for (const i of held.trail) el = el?.children[i]
    if (!el || el === region || el.tagName !== held.tag || el.disabled) el = null
  }
  // what had it is gone (the last row was deleted): the section's tab is the nearest thing left
  if (!el) { if (region.id === 'main') $(`tab-${S.tab}`)?.focus({ preventScroll: true }); return }
  el.focus({ preventScroll: true })
  if (held.caret) try { el.setSelectionRange(held.caret[0], held.caret[1]) } catch { /* this input has no caret */ }
}

// ── header ──
function health() {
  const st = S.state
  if (!st) return 'connecting'
  if (st.phase === 'setup') return 'offline'
  if (st.phase !== 'running') return 'fault'
  const s = st.status
  const srcBad = s.sources.some(x => (x.connected === false) || (x.errors && x.errors.length))
  const noValue = s.tags.some(t => !t.has)
  const machineBad = s.ono.machines.some(m => m.problem || m.missing.length) || s.ono.mesMachines.some(m => m.problem)
  if (s.sources.length && s.sources.every(x => x.connected === false)) return 'fault'
  // an outside server that cannot be reached: the values are read, but they do not get there
  // and an output of this computer whose port is taken
  const shut = [s.local, s.api].some(o => o?.enabled && o.open === false)
  const outBad = shut || (!!s.publish?.enabled && !s.publish.connected && !!s.publish.error) || (!!s.database?.enabled && !!s.database.error)
  return srcBad || noValue || machineBad || outBad ? 'degraded' : 'live'
}
/** The language switch: the collector is told, then the page opens again in the new one. */
async function chooseLanguage(value) {
  if (value === LANG) return
  if (dirty() && !confirm(L('Kaydedilmemiş değişiklikler var. Dil değişince silinir. Devam edilsin mi?', 'There are unsaved changes. Changing the language drops them. Continue?'))) return
  try { await api('/api/language', { language: value }) } catch (e) { toast(friendly(e.message)); return }
  window.removeEventListener('beforeunload', warnUnsaved)
  location.reload()
}
function renderLanguage() {
  $('name').textContent = 'OnoTwin Connect'
  $('tabs').setAttribute('aria-label', L('Bölümler', 'Sections'))
  $('lang').setAttribute('aria-label', L('Dil', 'Language'))
  $('lang').replaceChildren(...[['tr', 'Türkçe'], ['en', 'English']].map(([value, label]) =>
    h('button', { class: 'langbtn', lang: value, 'aria-pressed': String(value === LANG), onclick: () => chooseLanguage(value) }, label)))
}
function renderHeader() {
  const hl = health()
  $('mark').dataset.state = hl
  $('pill').dataset.state = hl
  $('pill').textContent = T.pill[hl]
  const st = S.state
  $('sub').textContent = st ? L(`Sürüm ${st.version} · ${st.configPath}`, `Version ${st.version} · ${st.configPath}`) : ''
  document.title = `${T.pill[hl]} · OnoTwin Connect`
}

// ── tabs ──
const TAB_IDS = ['status', 'sources', 'tags', 'machines', 'outputs', 'file', 'log']
let tabsKey = null
function renderTabs() {
  const nav = $('tabs')
  const counts = S.draft ? { sources: S.draft.sources.length, tags: S.draft.tags.length, machines: S.draft.ono.machines.length } : {}
  const errors = (S.state?.log ?? []).filter(l => l.error).length
  // drawn again only when something in it changed: a button replaced under the pointer loses its click
  const wrong = {}
  for (const p of problems()) if (p.tab) wrong[p.tab] = (wrong[p.tab] ?? 0) + 1
  const key = JSON.stringify([S.tab, counts, !!errors, wrong])
  if (key === tabsKey) return
  tabsKey = key
  const had = nav.contains(document.activeElement)
  nav.replaceChildren(...TAB_IDS.map(id => h('button', {
    role: 'tab', id: `tab-${id}`, 'aria-selected': String(S.tab === id), 'aria-controls': 'main', tabindex: S.tab === id ? '0' : '-1',
    onclick: () => { S.tab = id; render() },
    onkeydown: e => {
      const step = { ArrowRight: 1, ArrowLeft: TAB_IDS.length - 1 }[e.key]
      if (!step && e.key !== 'Home' && e.key !== 'End') return
      e.preventDefault()
      S.tab = e.key === 'Home' ? TAB_IDS[0] : e.key === 'End' ? TAB_IDS.at(-1) : TAB_IDS[(TAB_IDS.indexOf(S.tab) + step) % TAB_IDS.length]
      render(); $(`tab-${S.tab}`).focus()
    },
  }, T.tabs[id], counts[id] !== undefined ? h('span', { class: 'count' }, counts[id]) : null,
  wrong[id] ? h('span', { class: 'wrong', title: L(`Bu bölümde ${wrong[id]} hata var`, `Errors in this section: ${wrong[id]}`) }, wrong[id]) : null,
  id === 'log' && errors ? h('span', { class: 'flag', title: L('Hata satırı var', 'There are error lines') }) : null)))
  // the tabs were drawn again under the keyboard: it stays on the section now open
  if (had) $(`tab-${S.tab}`).focus({ preventScroll: true })
  $('main').setAttribute('aria-labelledby', `tab-${S.tab}`)
}

// ── Durum ──
/**
 * A warning as the status view says it: "sources[0] (plc1): …" becomes "plc1: …". A machine with
 * unmapped fields is left out here: the machine table below names the fields in words.
 */
function plainWarnings(list) {
  return (list ?? []).filter(w => !/eşlenmemiş; bu makine|not mapped; this machine/.test(w)).map(w => w.replace(/^[A-Za-z.]+\[\d+\](?:\.[A-Za-z]+)* \(([^)]+)\): /, (m, id) => `${id}: `))
}
function issues(kind, title, list) {
  if (!list || !list.length) return null
  return h('div', { class: `issues ${kind}` }, h('strong', {}, title), h('ul', {}, list.map(x => h('li', {}, x))))
}
function sourceLine(s) {
  let dot = 'live', what
  if (s.connected !== undefined) {
    dot = s.connected ? 'live' : 'fault'
    what = s.connected ? L(`Bağlı · ${s.tags} etiket`, `Connected · Tags: ${s.tags}`) : cap(friendly(s.error || L('Bağlanıyor', 'Connecting')))
  } else {
    const n = s.errors.length
    dot = !s.lastRoundAt ? 'warn' : n ? 'warn' : 'live'
    const count = s.type === 'mes-soap' ? L(`${s.machines} makine`, `Machines: ${s.machines}`) : L(`${s.tags} sayaç`, `Meters: ${s.tags}`)
    what = !s.lastRoundAt ? L(`İlk tur bekleniyor · ${count}`, `Waiting for the first round · ${count}`) : n ? L(`${count} · ${n} hata: ${s.errors.slice(0, 2).map(e => `${e.id}: ${friendly(e.error)}`).join(' · ')}`, `${count} · Errors (${n}): ${s.errors.slice(0, 2).map(e => `${e.id}: ${friendly(e.error)}`).join(' · ')}`) : L(`${count} · Son tur ${ago(s.lastRoundAt)}`, `${count} · Last round ${ago(s.lastRoundAt)}`)
  }
  return h('div', { class: 'row' }, h('span', { class: `dot ${dot}` }), h('span', { class: 'name' }, s.id), h('span', { class: 'label' }, T.types[s.type] ?? s.type),
    h('span', { class: 'what' }, what), s.since ? h('span', { class: 'when', 'data-ago': s.since }, ago(s.since)) : null)
}
/** A line of text to copy: what it is, the text, and a button that copies it. */
function copyLine(label, value) {
  return h('div', { class: 'copyline' }, h('span', { class: 'label' }, label), h('code', {}, value),
    h('button', { class: 'btn quiet small', onclick: async () => {
      try { await navigator.clipboard.writeText(value); toast(L('Kopyalandı', 'Copied')) } catch { toast(L('Kopyalanamadı; metni seçip kopyalayın', 'Could not copy; select the text and copy it')) }
    } }, L('Kopyala', 'Copy')))
}
/**
 * Where the values go once they are read: the built-in server's address, the topic of a tag and
 * the message that tag carries now, as the server publishes it ({ value, at }, kept for late comers).
 */
function useCard(s) {
  if (!s.tags.length) return null
  const api = s.api ?? { enabled: false }
  if (!s.local.enabled && !api.enabled) {
    return h('div', { class: 'card' }, head(L('Değerleri kullanma', 'Using the values')),
      h('p', { class: 'note' }, L('Yerleşik MQTT sunucusu ve HTTP API kapalı, bu yüzden etiketler bu bilgisayarda verilmiyor. Çıkışlar bölümünden açabilirsiniz.', 'The built-in MQTT server and the HTTP API are off, so the tags are not offered on this computer. You can turn them on under Outputs.')))
  }
  const away = host => !['127.0.0.1', 'localhost', '::1'].includes(host)
  const here = host => (away(host) ? L('<bu bilgisayarın adresi>', '<address of this computer>') : '127.0.0.1')
  const tag = s.tags.find(t => t.has) ?? s.tags[0]
  const reading = s.tags.filter(t => t.has).length
  // an output that could not open has no address to give
  const shut = name => h('p', { class: 'note warn' }, L(`${name} şu anda açık değil; nedeni yukarıda, Çıkışlar kartında.`, `${name} is not open at the moment; the Outputs card above says why.`))
  const mqtt = s.local.enabled && s.local.open === false ? [shut(L('Yerleşik MQTT sunucusu', 'The built-in MQTT server'))] : s.local.enabled ? [
    h('p', { class: 'note' }, L('Her etiket bu bilgisayardaki MQTT sunucusundan yayınlanır. Herhangi bir MQTT istemcisi aşağıdaki adrese bağlanıp konuya abone olarak değerleri alır; son değer saklanır, sonradan bağlanan da onu alır.', 'Every tag is published from the MQTT server on this computer. Any MQTT client gets the values by connecting to the address below and subscribing to the topic; the last value is kept, so a client that connects later gets it too.')),
    h('div', { class: 'copylines gap' },
      copyLine(L('Adres', 'Address'), `mqtt://${here(s.local.host)}:${s.local.port}`),
      copyLine(L('Bütün etiketler', 'All tags'), `${s.local.prefix}/#`),
      copyLine(L('Tek etiket', 'One tag'), `${s.local.prefix}/${tag.id}`),
      tag.has ? copyLine(L('Şimdiki mesajı', 'Its message now'), JSON.stringify({ value: tag.value ?? null, at: tag.at })) : null),
    away(s.local.host) ? h('p', { class: 'note gap' }, L('Sunucu ağa açık: Bağlanırken Çıkışlar bölümündeki kullanıcı adı ve şifre gerekir.', 'The server is open to the network: Connecting needs the user name and password set under Outputs.')) : null,
  ] : null
  // the same values for a program that asks: a script, a spreadsheet, a report tool
  const base = api.enabled ? `http://${here(api.host)}:${api.port}/values` : null
  const http = api.enabled && api.open === false ? [h('div', { class: 'gap' }, shut(L('HTTP API', 'The HTTP API')))] : api.enabled ? [
    h('p', { class: `note${mqtt ? ' gap' : ''}` }, L('Aynı değerler HTTP üzerinden de okunur. Bir program, bir betik ya da bir hesap tablosu aşağıdaki adrese GET isteği gönderir ve yanıtı JSON olarak alır.', 'The same values can be read over HTTP. A program, a script or a spreadsheet tool sends a GET request to the address below and gets the answer as JSON.')),
    h('div', { class: 'copylines gap' },
      copyLine(L('Bütün etiketler', 'All tags'), base),
      copyLine(L('Tek etiket', 'One tag'), `${base}/${tag.id}`),
      copyLine(L('Şimdiki yanıtı', 'Its answer now'), JSON.stringify({ tag: tag.id, value: tag.has ? tag.value ?? null : null, at: tag.has ? tag.at : null }))),
    api.key ? h('p', { class: 'note gap' }, L('Her istek, Çıkışlar bölümünde yazdığınız anahtarı bir başlıkta taşımalıdır: Authorization: Bearer <anahtar>', 'Every request must carry the key set under Outputs in a header: Authorization: Bearer <key>')) : null,
  ] : s.local.enabled ? h('p', { class: 'note gap' }, L('Değerleri HTTP üzerinden de okumak isterseniz Çıkışlar bölümünden HTTP API\'yi açın.', 'To read the values over HTTP as well, turn on the HTTP API under Outputs.')) : null
  return h('div', { class: 'card' }, head(L('Değerleri kullanma', 'Using the values'), h('span', { class: 'grow' }), h('span', { class: reading === s.tags.length ? 'ok' : 'warn' }, L(`${s.tags.length} etiketin ${reading} tanesi okunuyor`, `Tags being read: ${reading} of ${s.tags.length}`))),
    mqtt, http)
}
/** Said only when the page is not where it was meant to be: why, and where it is. */
function pageNote(st) {
  const p = st.page
  if (!p || p.port === p.wanted) return null
  return issues('soft', L(`Bu ekranın adresi: http://127.0.0.1:${p.port}`, `The address of this page: http://127.0.0.1:${p.port}`), [
    p.connect
      ? L(`${p.wanted} portunda başka bir OnoTwin Connect çalışıyor. İkisi aynı kaynakları okursa veriler iki kez gönderilir; birini durdurun.`, `Another OnoTwin Connect is running on port ${p.wanted}. If both read the same sources, the data is sent twice; stop one of them.`)
      : L(`Ekran bu adrese geçti, çünkü ${p.wanted} portunu başka bir program tutuyordu. OnoTwin Connect kısayolu doğru adresi açar.`, `The page moved here because another program held port ${p.wanted}. The OnoTwin Connect shortcut opens the right address.`),
  ])
}
/** One of this computer's own outputs: its address, or why it has none. */
function portLine(name, o, address) {
  const down = o?.enabled && o.open === false
  return h('div', { class: 'row' }, h('span', { class: `dot ${!o?.enabled ? '' : down ? 'fault' : 'live'}` }), h('span', { class: 'name' }, name),
    down ? h('span', { class: 'what' }, L(`${cap(friendly(o.error))}. Kendiliğinden yeniden denenir.`, `${cap(friendly(o.error))}. It is tried again by itself.`))
      : h('span', { class: 'what mono' }, o?.enabled ? address : L('Kapalı', 'Off')))
}
function renderStatus() {
  const st = S.state
  if (!st) return h('div', { class: 'panel' }, h('p', { class: 'empty' }, L('OnoTwin Connect bekleniyor', 'Waiting for OnoTwin Connect')))
  if (st.phase === 'setup') {
    return h('div', { class: 'panel' }, pageNote(st), h('div', { class: 'card' },
      head(L('Connect henüz kurulmadı', 'Connect is not set up yet')),
      h('p', { class: 'note' }, L('Kurulum üç adımdır: Okunacak kaynağı ekleyin, kaynaktan etiketleri seçin, verinin gideceği çıkışı açın. ONO size hazır bir ayar dosyası gönderdiyse onu yüklemeniz yeterlidir.', 'Setup takes three steps: Add the source to read, pick the tags from the source, and turn on the output the data goes to. If ONO sent you a ready settings file, loading it is enough.')),
      h('div', { class: 'actions gap' },
        h('button', { class: 'btn primary', onclick: () => { S.tab = 'sources'; render() } }, L('Kaynak ekleyerek başla', 'Start by adding a source')),
        h('button', { class: 'btn', onclick: () => { S.tab = 'file'; render() } }, L('Ayar dosyası yükle', 'Load a settings file')))))
  }
  if (st.phase !== 'running') {
    return h('div', { class: 'panel' },
      pageNote(st),
      issues('bad', st.phase === 'invalid' ? L('Ayarlarda hata var; Connect çalışmıyor', 'The settings have errors; Connect is not running') : L('Connect başlatılamadı', 'Connect could not start'), st.phase === 'invalid' ? st.errors.map(e => { const p = locate(e); return p.where ? `${p.where}: ${p.text}` : p.text }) : st.errors),
      h('p', { class: 'note' }, S.readOnly ? L('Bu ayar dosyası bu ekrandan değiştirilmez. Dosyayı düzeltip programı yeniden başlatın ya da Ayar dosyası bölümünden yeni bir dosya yükleyin.', 'This settings file is not changed from this page. Fix the file and restart Connect, or load a new file under Settings file.') : L('Hataları ilgili bölümde düzeltip kaydedin.', 'Fix the errors in their section and save.')))
  }
  const s = st.status
  const machines = [
    ...s.ono.machines.map(m => ({ id: m.id, from: L('Etiketlerden', 'From tags'), problem: m.missing.length ? L(`Eksik alan: ${m.missing.map(f => T.fields[f] ?? f).join(', ')}`, `Missing field: ${m.missing.map(f => T.fields[f] ?? f).join(', ')}`) : m.problem, waiting: !s.ono.lastRoundAt && !m.missing.length })),
    ...s.ono.mesMachines.map(m => ({ id: m.id, from: 'MES', problem: m.problem, waiting: false })),
  ]
  return h('div', { class: 'panel grid' },
    pageNote(st),
    issues('soft', L('Uyarılar', 'Warnings'), plainWarnings(st.warnings)),
    h('div', { class: 'grid two' },
      h('div', { class: 'card' }, head(L('Kaynaklar', 'Sources')), h('div', { class: 'rows' }, s.sources.map(sourceLine))),
      h('div', { class: 'card' }, head(L('Çıkışlar', 'Outputs')), h('div', { class: 'rows' },
        portLine(L('Yerleşik MQTT sunucusu', 'Built-in MQTT server'), s.local, L(`mqtt://${s.local.host}:${s.local.port} · ${s.local.prefix}/<etiket>`, `mqtt://${s.local.host}:${s.local.port} · ${s.local.prefix}/<tag>`)),
        portLine('HTTP API', s.api, `http://${s.api?.host}:${s.api?.port}/values`),
        h('div', { class: 'row' }, h('span', { class: `dot ${!s.publish?.enabled ? '' : s.publish.connected ? 'live' : s.publish.error ? 'fault' : 'warn'}` }), h('span', { class: 'name' }, L('Dış MQTT sunucusu', 'Outside MQTT server')),
          !s.publish?.enabled ? h('span', { class: 'what' }, L('Kapalı', 'Off'))
            : s.publish.connected ? h('span', { class: 'what mono' }, L(`${s.publish.url} · ${s.publish.prefix}/<etiket>`, `${s.publish.url} · ${s.publish.prefix}/<tag>`))
              : h('span', { class: 'what' }, s.publish.error ? L(`Bağlı değil: ${cap(friendly(s.publish.error))}`, `Not connected: ${cap(friendly(s.publish.error))}`) : L('Bağlanıyor', 'Connecting'))),
        h('div', { class: 'row' }, h('span', { class: `dot ${!s.database?.enabled ? '' : s.database.error ? 'fault' : s.database.connected ? 'live' : 'warn'}` }), h('span', { class: 'name' }, L('Veritabanı', 'Database')),
          !s.database?.enabled ? h('span', { class: 'what' }, L('Kapalı', 'Off'))
            : s.database.error ? h('span', { class: 'what' }, L(`Yazılamıyor: ${cap(friendly(s.database.error))}`, `Not writing: ${cap(friendly(s.database.error))}`) + databaseCounts(s.database))
              : s.database.connected ? h('span', { class: 'what' }, `${s.database.host}:${s.database.port} · ${s.database.table}` + databaseCounts(s.database))
                : h('span', { class: 'what' }, L('Bağlanıyor', 'Connecting'))),
        h('div', { class: 'row' }, h('span', { class: `dot ${!s.ono.enabled ? '' : s.ono.counts?.errors ? 'warn' : 'live'}` }), h('span', { class: 'name' }, L('OnoTwin sunucusu', 'OnoTwin server')),
          h('span', { class: 'what' }, !s.ono.enabled ? L('Kapalı', 'Off') : s.ono.counts
            ? L(`Son tur ${ago(s.ono.lastRoundAt)}: Gönderilen ${s.ono.counts.sent}, değişmeyen ${s.ono.counts.skipped}, bekleyen ${s.ono.counts.waiting}, hata ${s.ono.counts.errors}`, `Last round ${ago(s.ono.lastRoundAt)}: Sent ${s.ono.counts.sent}, unchanged ${s.ono.counts.skipped}, waiting ${s.ono.counts.waiting}, errors ${s.ono.counts.errors}`)
            : L(`Fabrika ${s.ono.factoryId}`, `Factory ${s.ono.factoryId}`))),
        s.app ? h('div', { class: 'row' }, h('span', { class: `dot ${s.app.enabled ? 'live' : ''}` }), h('span', { class: 'name' }, L('Uygulamadaki ayarlar', 'Settings in the app')),
          h('span', { class: 'what' }, s.app.enabled ? L(`Sürüm ${s.app.version} · ${{ online: 'Uygulamadan okundu', cache: 'Son okunan kullanılıyor', local: 'Henüz okunamadı; dosyadaki ayarlar' }[s.app.from]}`, `Version ${s.app.version} · ${{ online: 'Read from the app', cache: 'Using the last one read', local: 'Not read yet; settings from the file' }[s.app.from]}`) : L('Kapalı (anahtar yok)', 'Off (no key)'))) : null))),
    machines.length ? h('div', { class: 'card' }, head(L('Makineler', 'Machines')), h('div', { class: 'scroll' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, L('Makine', 'Machine')), h('th', {}, L('Kaynak', 'Source')), h('th', {}, L('Durum', 'Status')))),
      h('tbody', {}, machines.map(m => h('tr', {}, h('td', {}, h('strong', {}, m.id)), h('td', {}, m.from),
        h('td', { class: m.problem ? 'warn wrap' : m.waiting ? '' : 'ok' }, m.problem ? cap(friendly(m.problem)) : m.waiting ? L('İlk tur bekleniyor', 'Waiting for the first round') : L('Gönderiliyor', 'Sending')))))))) : null,
    useCard(s),
    s.tags.length ? h('div', { class: 'card' }, head(L('Etiketler', 'Tags')), h('div', { class: 'scroll' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, L('Etiket', 'Tag')), h('th', {}, L('Kaynak', 'Source')), h('th', {}, L('Son değer', 'Last value')), h('th', { class: 'right' }, L('Okundu', 'Read')))),
      h('tbody', {}, s.tags.map(t => h('tr', {}, h('td', { class: 'mono' }, t.id), h('td', {}, t.source),
        h('td', { class: `value${t.has ? '' : ' warn'}`, title: t.has ? show(t.value) : '' }, t.has ? show(t.value) : L('Değer yok', 'No value')),
        h('td', { class: 'right' }, h('span', { class: 'when', 'data-ago': t.at ?? '' }, ago(t.at))))))))) : null)
}

// ── Kaynaklar ──
function readOnlyNote() {
  return h('div', { class: 'panel' }, h('div', { class: 'card' }, head(L('Bu ayar dosyası bu ekrandan değiştirilmez', 'This settings file is not changed from this page')),
    h('p', { class: 'note' }, L('Dosya ilk toplayıcının biçiminde. O programın da okuyabilmesi için olduğu gibi bırakılır. Durum ve Günlük bölümleri çalışır; ayarı değiştirmek için dosyayı düzenleyin ya da Ayar dosyası bölümünden yeni biçimde bir dosya yükleyin.', 'The file is in the format of the first collector. It is left as it is so that program can read it too. Status and Log work; to change a setting, edit the file or load a file in the new format under Settings file.'))))
}
function uniqueId(base, taken) {
  let id = base, n = 2
  while (taken.includes(id)) id = `${base}${n++}`
  return id
}
function renderSources() {
  if (locked()) return readOnlyNote()
  const d = S.draft
  const card = (s, i) => {
    at(s, `sources.${i}`)
    const editable = TAG_TYPES.includes(s.type)
    const tested = TESTS.get(s)
    const polled = POLLED.includes(s.type)
    const top = head(s.id || L('Yeni kaynak', 'New source'), h('span', { class: 'label' }, T.types[s.type] ?? s.type), h('span', { class: 'grow' }),
      h('button', { class: 'btn quiet small', onclick: () => {
        const used = d.tags.filter(t => t.source === s.id).length
        if (used && !confirm(L(`"${s.id}" kaynağının ${used} etiketi de silinecek. Silinsin mi?`, `Source "${s.id}" is used by ${used} of the tags, and they will be deleted too. Delete it?`))) return
        d.tags = d.tags.filter(t => t.source !== s.id); d.sources.splice(i, 1); touched(); render()
      } }, L('Sil', 'Delete')))
    if (!editable) {
      return h('div', { class: 'card', 'data-item': `sources.${i}` }, top, h('p', { class: 'note' }, s.type === 'mes-soap'
        ? L(`MES kaynağı: ${s.host ?? ''}:${s.port ?? ''} · ${(s.machines ?? []).length} makine. Bu kaynağın ayarları ayar dosyasından yönetilir.`, `MES source: ${s.host ?? ''}:${s.port ?? ''} · Machines: ${(s.machines ?? []).length}. This source is managed in the settings file.`)
        : L(`Enerji kaynağı: ${s.url ?? ''}. Bu kaynağın ayarları ayar dosyasından yönetilir.`, `Energy source: ${s.url ?? ''}. This source is managed in the settings file.`)))
    }
    const rename = (to, from) => { for (const t of d.tags) if (t.source === from) t.source = to }
    let before = s.id
    // a result says what the address on the card did: once the card changes it no longer holds
    const stale = e => { if (!TESTS.get(s) || TESTS.get(s).busy) return; TESTS.delete(s); e.currentTarget.querySelector('.testline')?.remove() }
    return h('div', { class: 'card', 'data-item': `sources.${i}`, oninput: stale, onchange: stale }, top, h('div', { class: 'form' },
      field(L('Ad', 'Name'), text(s, 'id', { after: v => { rename(v, before); before = v } }), L('Harf, rakam, "_", "-" ve "."', 'Letters, digits, "_", "-" and "."')),
      polled ? [
        field(L('IP adresi', 'IP address'), text(s, 'host', { placeholder: '192.168.1.40' }), L('Cihazın ağdaki adresi', 'The address of the device on the network')),
        field(L('Port', 'Port'), number(s, 'port', { min: 1, max: 65535, placeholder: s.type === 'modbus' ? '502' : '102' })),
      ] : s.type === 'file' ? [
        field(L('Dosyanın yolu', 'Path of the file'), text(s, 'path', { placeholder: 'C:\\Veri\\hat1.csv' }), L('Tam yol. Dosya adında "*" varsa ada uyan en yeni dosya okunur (örneğin log_*.csv)', 'The full path. With a "*" in the file name the newest file that fits is read (for example log_*.csv)'), true),
        field(L('Ayırıcı', 'Delimiter'), select(s, 'delimiter', [['', L('Dosyadan anlaşılır', 'Told from the file')], [';', L('Noktalı virgül (;)', 'Semicolon (;)')], [',', L('Virgül (,)', 'Comma (,)')], ['tab', L('Sekme', 'Tab')], ['|', L('Dikey çizgi (|)', 'Vertical bar (|)')]], { fallback: '' })),
        field(L('Karakter kodlaması', 'Character encoding'), select(s, 'encoding', [['utf-8', 'UTF-8'], ['windows-1254', L('Windows-1254 (Türkçe)', 'Windows-1254 (Turkish)')], ['utf-16le', 'UTF-16']], { fallback: 'utf-8' })),
        field(L('Satırı seçen sütun', 'Column that names the row'), text(s, 'keyColumn', { placeholder: L('Boş: Son satır okunur', 'Empty: The last row is read'), after: v => { if (!v) for (const t of d.tags) if (t.source === s.id) delete t.row; if (s.header === false && /^\d+$/.test(v)) s.keyColumn = Number(v) } }), L('Her makinenin kendi satırı varsa makineyi yazan sütun', 'Where each machine has its own row, the column that holds the machine')),
        field(L('Okuma aralığı (ms)', 'Read interval (ms)'), number(s, 'pollMs', { min: 1000, max: 3600000, placeholder: '5000' })),
        field(L('Sessiz sayılma süresi (dk)', 'Silent after (min)'), number(s, 'staleMs', { min: 1, scale: 60000, placeholder: L('Yok', 'None') }), L('Dosya bu kadar süre değişmezse etiketleri boşalır', 'When the file has not changed for this long its tags go empty')),
        h('div', { class: 'field wide' }, toggle(s, 'header', L('İlk satır sütun adlarıdır', 'The first line holds the column names'), {
          onByDefault: true,
          // without a header line a column is its place: what was typed as "2" becomes the number
          after: on => { if (on) return; const placed = v => (typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v); if (s.keyColumn !== undefined) s.keyColumn = placed(s.keyColumn); for (const t of d.tags) if (t.source === s.id) t.column = placed(t.column) },
        })),
      ] : s.type === 'sql' ? [
        field(L('Sunucu', 'Server'), text(s, 'host', { placeholder: '192.168.1.60' }), L('PostgreSQL sunucusunun ağdaki adresi', 'The address of the PostgreSQL server on the network')),
        field(L('Port', 'Port'), number(s, 'port', { min: 1, max: 65535, placeholder: '5432' })),
        field(L('Veritabanı', 'Database'), text(s, 'database')),
        field(L('Tablo ya da görünüm', 'Table or view'), text(s, 'table', { placeholder: L('uretim.makine_durum', 'production.machine_state') })),
        field(L('Kullanıcı adı', 'User name'), text(s, 'username'), L('Yalnız okuma izni olan bir kullanıcı', 'A user that may only read')),
        field(L('Şifre', 'Password'), secret(s, 'password')),
        field(L('Satırı seçen sütun', 'Column that names the row'), text(s, 'keyColumn', { placeholder: L('makine', 'machine'), after: v => { if (!v) for (const t of d.tags) if (t.source === s.id) delete t.row } }), L('Her makinenin kendi satırı varsa makineyi yazan sütun', 'Where each machine has its own row, the column that holds the machine')),
        field(L('Sıralama sütunu', 'Order column'), text(s, 'orderColumn', { placeholder: L('zaman', 'time') }), L('En yeni satırı belirler: Bir zaman ya da artan bir numara', 'Tells the newest row: A time or a rising number')),
        field(L('Okuma aralığı (ms)', 'Read interval (ms)'), number(s, 'pollMs', { min: 1000, max: 3600000, placeholder: '10000' })),
        h('div', { class: 'field wide' }, toggle(s, 'ssl', L('Bağlantı şifreli kurulur (SSL)', 'The connection is encrypted (SSL)')),
          s.ssl === true ? toggle(s, 'allowSelfSigned', L('Sunucu sertifikasını kendisi imzalıyor; sertifika denetlenmez', 'The server signs its own certificate; the certificate is not checked')) : null),
      ] : [
        field(L('Adres', 'Address'), text(s, 'url', { placeholder: { mqtt: 'mqtt://192.168.1.20:1883', opcua: 'opc.tcp://192.168.1.30:4840', http: 'http://192.168.1.50/api' }[s.type] }), null, true),
        field(L('Kullanıcı adı', 'User name'), text(s, 'username'), L('Sunucu istiyorsa', 'If the server asks for one')),
        field(L('Şifre', 'Password'), secret(s, 'password')),
      ],
      s.type === 'http' ? [
        field(L('Anahtar', 'Key'), secret(s, 'token'), L('Sunucu bir API anahtarı istiyorsa', 'If the server asks for an API key')),
        field(L('Anahtarın başlığı', 'Header of the key'), text(s, 'tokenHeader', { placeholder: 'X-API-Key' }), L('Boş bırakılırsa anahtar "Authorization: Bearer" ile gider', 'Left empty, the key goes as "Authorization: Bearer"')),
        field(L('Okuma aralığı (ms)', 'Read interval (ms)'), number(s, 'pollMs', { min: 500, max: 3600000, placeholder: '5000' })),
        h('div', { class: 'field wide' }, toggle(s, 'allowSelfSigned', L('Sunucu sertifikasını kendisi imzalıyor (https); sertifika denetlenmez', 'The server signs its own certificate (https); the certificate is not checked'))),
      ] : null,
      s.type === 'modbus' ? [
        field(L('Birim numarası', 'Unit number'), number(s, 'unitId', { min: 0, max: 255, placeholder: '1' }), L('Cihazın Modbus numarası (unit id)', 'The Modbus number of the device (unit id)')),
        field(L('İlk adres', 'First address'), numberSelect(s, 'addressBase', [[0, L('0 (adresler sıfırdan sayılır)', '0 (addresses count from zero)')], [1, L('1 (adresler birden sayılır)', '1 (addresses count from one)')]], 0), L('Cihazın belgesindeki sayma biçimi', 'How the document of the device counts')),
        field(L('Sözcük sırası', 'Word order'), select(s, 'wordOrder', [['big', L('Yüksek sözcük önce', 'High word first')], ['little', L('Düşük sözcük önce', 'Low word first')]], { fallback: 'big' }), L('32 ve 64 bit değerler için', 'For 32 and 64 bit values')),
        field(L('Okuma aralığı (ms)', 'Read interval (ms)'), number(s, 'pollMs', { min: 200, max: 60000, placeholder: '1000' })),
      ] : null,
      s.type === 's7' ? [
        field(L('Raf', 'Rack'), number(s, 'rack', { min: 0, max: 7, placeholder: '0' })),
        field(L('Yuva', 'Slot'), number(s, 'slot', { min: 0, max: 31, placeholder: '1' }), L('Denetleyicinin donanım ayarındaki yeri', 'Its place in the hardware setup of the controller')),
        field(L('Okuma aralığı (ms)', 'Read interval (ms)'), number(s, 'pollMs', { min: 200, max: 60000, placeholder: '1000' })),
      ] : null,
      s.type === 'opcua' ? [
        field(L('Mesaj güvenliği', 'Message security'), select(s, 'securityMode', [['None', L('Yok', 'None')], ['Sign', L('İmzalı', 'Signed')], ['SignAndEncrypt', L('İmzalı ve şifreli', 'Signed and encrypted')]], { fallback: 'None', redraw: true, after: v => { if (v === 'None') s.securityPolicy = 'None'; else if ((s.securityPolicy ?? 'None') === 'None') s.securityPolicy = 'Basic256Sha256' } })),
        (s.securityMode ?? 'None') !== 'None' ? field(L('Güvenlik ilkesi', 'Security policy'), select(s, 'securityPolicy', ['Basic256Sha256', 'Aes128_Sha256_RsaOaep', 'Aes256_Sha256_RsaPss'], { fallback: 'Basic256Sha256' })) : null,
        field(L('Örnekleme aralığı (ms)', 'Sampling interval (ms)'), number(s, 'samplingMs', { min: 100, max: 60000, placeholder: '1000' })),
      ] : null),
    s.type === 's7' ? h('p', { class: 'note gap' }, L('Denetleyicide dışarıdan okuma izni (PUT/GET erişimi) açık olmalı ve okunacak veri blokları "optimize edilmiş erişim" ile tanımlanmamış olmalıdır. Bu izin, ağdaki başka programlara da okuma ve yazma yolu açar; denetleyicinin ağına kimin ulaşabildiğine dikkat edin.', 'The controller must allow reading from outside (PUT/GET access), and the data blocks to read must not be set to "optimized access". That permission also lets other programs on the network read and write; mind who can reach the network of the controller.')) : null,
    s.type === 'http' ? h('p', { class: 'note gap' }, L('Connect bu adrese yalnız GET isteği gönderir ve yanıtı JSON, tek bir sayı ya da metin olarak okur. Yönlendirmeleri izlemez: Kullanıcı adı, şifre ve anahtar yalnız yazdığınız sunucuya gider.', 'Connect sends this address GET requests only and reads the answer as JSON, one number or text. It follows no redirect: The user name, password and key go to the server you wrote and nowhere else.')) : null,
    s.type === 'file' ? h('p', { class: 'note gap' }, L('Dosya yalnız okunur; değiştirilmez, taşınmaz, silinmez. Connect hizmeti kısıtlı bir Windows hesabıyla çalışır: Dosyanın bu hesapça okunabilmesi gerekir. Hizmette eşlenmiş sürücü harfleri (Z: gibi) bulunmaz; ağdaki bir dosya \\\\sunucu\\paylasim biçiminde yazılır ve hizmetin o paylaşımı okuyabilen bir hesapla çalışması gerekir.', 'The file is only read; it is not changed, moved or deleted. The Connect service runs under a restricted Windows account: That account must be able to read the file. Mapped drive letters (such as Z:) do not exist for the service; a file on the network is written as \\\\server\\share, and the service must then run under an account that can read that share.')) : null,
    s.type === 'sql' ? h('p', { class: 'note gap' }, L('Bu sürüm PostgreSQL okur. Connect tek bir SELECT gönderir ve oturumu salt okunur açar; SQL yazılmaz, yalnız tablo ve sütun adları yazılır. Yine de veritabanında yalnız bu tabloyu okuyabilen ayrı bir kullanıcı açın.', 'This version reads PostgreSQL. Connect sends one SELECT and opens its session read-only; no SQL is typed, only the names of the table and the columns. Even so, make a separate database user that can only read this table.')) : null,
    s.type === 'mqtt' ? h('p', { class: 'note gap' }, L('Sparkplug B mesajları da okunur: Kaynakta ara, bu mesajları metrik adlarıyla gösterir.', 'Sparkplug B messages are read too: Look in the source shows them by the names of their metrics.')) : null,
    s.type === 'modbus' ? h('p', { class: 'note gap' }, L('Modbus TCP ağ üzerinden okunur. Seri hattaki (RS-485) bir cihaz için araya bir Modbus ağ geçidi gerekir.', 'Modbus TCP is read over the network. A device on a serial line (RS-485) needs a Modbus gateway in between.')) : null,
    h('div', { class: 'actions gap' },
      h('button', { class: 'btn small', 'aria-disabled': tested?.busy ? 'true' : null, title: L('Kaynağa şimdi bir kez bağlanır ve bağlantıyı kapatır; ayarları kaydetmeden de çalışır', 'Connects to the source once now and closes the connection; works before the settings are saved too'), onclick: () => testSource(s) }, tested?.busy ? L('Bağlanılıyor', 'Connecting') : L('Bağlantıyı dene', 'Test the connection')),
      TRYABLE.includes(s.type)
        ? h('button', { class: 'btn small', onclick: () => { d.tags.push(newTag(s)); S.tab = 'tags'; touched(); render() } }, L('Bu kaynağa etiket ekle', 'Add a tag to this source'))
        : h('button', { class: 'btn small', onclick: () => { S.look = { sourceId: s.id }; S.tab = 'tags'; render(); startLook() } }, L('Bu kaynakta etiket ara', 'Look for tags in this source'))),
    tested && !tested.busy ? h('p', { class: `testline ${tested.error ? 'err' : 'ok'}`, role: 'status' }, tested.error ? cap(friendly(tested.error)) : tested.detail) : null)
  }
  const NEW_SOURCE = {
    mqtt: () => ({ name: L('hat', 'line'), url: '', username: '', password: '' }),
    opcua: () => ({ name: 'plc', url: '', username: '', password: '', securityMode: 'None', securityPolicy: 'None', samplingMs: 1000 }),
    modbus: () => ({ name: 'modbus', host: '', port: 502, unitId: 1, pollMs: 1000 }),
    s7: () => ({ name: 's7', host: '', port: 102, rack: 0, slot: 1, pollMs: 1000 }),
    http: () => ({ name: 'http', url: '', username: '', password: '', pollMs: 5000 }),
    file: () => ({ name: L('dosya', 'file'), path: '', pollMs: 5000 }),
    sql: () => ({ name: L('veritabani', 'database'), host: '', port: 5432, database: '', table: '', username: '', password: '', pollMs: 10000 }),
  }
  const add = type => {
    const { name, ...rest } = NEW_SOURCE[type]()
    d.sources.push({ id: uniqueId(name, d.sources.map(s => s.id)), type, ...rest })
    touched(); render()
  }
  return h('div', { class: 'panel grid' },
    h('p', { class: 'note' }, L('Connect kaynaktan yalnız okur. MQTT sunucusuna hiçbir şey yayınlamaz, OPC UA sunucusunda hiçbir düğüme yazmaz, Modbus cihazına ve S7 denetleyicisine hiçbir yazma isteği göndermez, HTTP sunucusuna yalnız GET isteği gönderir, dosyayı yalnız okumak için açar ve veritabanına yalnız SELECT gönderir.', 'Connect only reads from a source. It publishes nothing to the MQTT server, writes to no node on the OPC UA server, sends no write request to a Modbus device or an S7 controller, sends an HTTP server GET requests only, opens a file for reading only and sends a database SELECT only.')),
    d.sources.length ? h('div', { class: 'grid two' }, d.sources.map(card)) : h('p', { class: 'empty' }, L('Henüz kaynak yok. Okunacak kaynağı aşağıdan ekleyin.', 'No sources yet. Add the source to read below.')),
    h('div', { class: 'actions' }, TAG_TYPES.map(type => h('button', { class: 'btn', onclick: () => add(type) }, L(`${T.types[type]} kaynağı ekle`, `Add ${T.types[type]} source`)))))
}
/** A new, empty tag for a source. */
function newTag(source) {
  return fitTag({ id: uniqueId(L('etiket', 'tag'), S.draft.tags.map(t => t.id)), source: source.id }, source.type)
}

// ── Etiketler ──
const TR_MAP = { ş: 's', Ş: 'S', ı: 'i', İ: 'I', ğ: 'g', Ğ: 'G', ü: 'u', Ü: 'U', ö: 'o', Ö: 'O', ç: 'c', Ç: 'C' }
const slug = s => String(s).replace(/[şŞıİğĞüÜöÖçÇ]/g, c => TR_MAP[c]).replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').toLowerCase()
/** Adds a tag picked in the source. `seen` is the value the look showed beside it: it stays on the tag's row until the settings are saved. */
function addTag(tag, seen) {
  const d = S.draft
  tag.id = uniqueId(slug(tag.id) || L('etiket', 'tag'), d.tags.map(t => t.id))
  d.tags.push(tag)
  if (seen !== undefined) TRIES.set(tag, { value: seen, seen: true })
  touched(); render()
  toast(L(`Etiket eklendi: ${tag.id}. Okunmaya başlaması için kaydedin`, `Tag added: ${tag.id}. Save to start reading it`))
}
async function startLook(nodeId, crumbs) {
  const look = S.look
  const source = S.draft.sources.find(s => s.id === look?.sourceId)
  if (!source || look.busy) return
  Object.assign(look, { busy: true, error: null })
  if (source.type === 'opcua') look.crumbs = crumbs ?? [{ nodeId: null, name: L('Sunucu', 'Server') }]
  render()
  try {
    const r = source.type === 'mqtt' ? await api('/api/discover/mqtt', { source, seconds: 6 }) : await api('/api/discover/opcua', { source, nodeId: nodeId ?? null })
    if (r.error) look.error = r.error
    else Object.assign(look, { found: r, type: source.type })
  } catch (e) { look.error = e.message }
  look.busy = false
  if (S.look === look) render()
}
function renderLook() {
  const d = S.draft, look = S.look
  const sources = tagSources().filter(s => BROWSABLE.includes(s.type))
  if (!sources.length) return null
  const picker = h('div', { class: 'actions' },
    h('select', { 'aria-label': L('Kaynak', 'Source'), onchange: e => { S.look = { sourceId: e.target.value }; render() } }, sources.map(s => h('option', { value: s.id, selected: s.id === look?.sourceId }, s.id))),
    h('button', { class: 'btn', 'aria-disabled': look?.busy ? 'true' : null, onclick: () => { if (!S.look) S.look = { sourceId: sources[0].id }; startLook() } }, look?.busy ? L('Aranıyor', 'Looking') : L('Kaynakta ara', 'Look in the source')),
    look?.found || look?.error ? h('button', { class: 'btn quiet', onclick: () => { S.look = null; render() } }, L('Kapat', 'Close')) : null)
  const body = []
  if (look?.busy) body.push(h('p', { class: 'note gap' }, d.sources.find(s => s.id === look.sourceId)?.type === 'mqtt' ? L('Kaynak altı saniye dinleniyor', 'Listening to the source for six seconds') : L('Sunucuya bağlanılıyor', 'Connecting to the server')))
  if (look?.error) body.push(h('div', { class: 'issues bad gap' }, h('strong', {}, L('Kaynağa bakılamadı', 'Could not look at the source')), h('ul', {}, h('li', {}, friendly(look.error)))))
  if (look?.found && !look.busy && look.type === 'mqtt') {
    const topics = look.found.topics
    body.push(h('p', { class: 'note gap' }, topics.length ? L(`${look.found.seconds} saniyede ${topics.length} konu geldi. Bir konunun tamamını ya da içindeki bir alanı etiket olarak ekleyin.`, `Topics heard in ${look.found.seconds} seconds: ${topics.length}. Add a whole topic or one field inside it as a tag.`) : L(`${look.found.seconds} saniyede hiçbir mesaj gelmedi. Kaynak o sırada yayın yapmıyor olabilir; yeniden deneyin ya da konuyu elle yazın.`, `No message arrived in ${look.found.seconds} seconds. The source may not have been publishing then; try again or type the topic by hand.`)))
    if (topics.length) body.push(h('div', { class: 'scroll gap' }, h('table', {}, h('tbody', {}, topics.map(t => h('tr', {},
      h('td', {}, h('div', { class: 'mono wrap' }, t.topic), h('div', { class: 'sample', title: t.sample }, t.sample),
        t.sparkplug && t.nameless ? h('div', { class: 'note' }, L(`${t.nameless} metrik yalnız takma numarasıyla geldi; adları düğümün doğum mesajıyla öğrenilir`, `Metrics that came by alias number alone: ${t.nameless}. Their names are learned from the birth message of the node`)) : null,
        t.fields.length ? h('div', { class: 'chips gap' }, t.fields.map(f => h('button', { class: 'chip', onclick: () => addTag({ id: `${t.topic.split('/').slice(-2).join('.')}.${f.field}`, source: look.sourceId, topic: t.topic, field: f.field }, f.value) }, `${f.field} = ${show(f.value)}`))) : null),
      h('td', { class: 'tight' }, t.sparkplug ? null : h('button', { class: 'btn small', onclick: () => addTag({ id: t.topic.split('/').slice(-2).join('.'), source: look.sourceId, topic: t.topic }, t.sample) }, t.fields.length ? L('Tamamını ekle', 'Add whole') : L('Ekle', 'Add')))))))))
  }
  if (look?.found && !look.busy && look.type === 'opcua') {
    const crumbs = look.crumbs
    body.push(h('div', { class: 'crumbs gap' }, crumbs.map((c, i) => [i ? h('span', {}, '›') : null, h('button', { onclick: () => startLook(c.nodeId, crumbs.slice(0, i + 1)) }, c.name)])))
    const nodes = look.found.nodes
    body.push(nodes.length ? h('div', { class: 'scroll' }, h('table', {}, h('tbody', {}, nodes.map(n => h('tr', {},
      h('td', {}, h('strong', {}, n.name), ' ', h('span', { class: 'mono note' }, n.nodeId)),
      h('td', { class: 'value' }, n.kind === 'Variable' ? (n.bad ? h('span', { class: 'warn' }, n.bad) : show(n.value)) : ''),
      h('td', { class: 'tight' }, n.kind === 'Variable'
        ? h('button', { class: 'btn small', onclick: () => addTag({ id: `${crumbs.length > 1 ? `${crumbs.at(-1).name}.` : ''}${n.name}`, source: look.sourceId, nodeId: n.nodeId }, n.bad ? undefined : n.value) }, L('Ekle', 'Add'))
        : h('button', { class: 'btn small quiet', onclick: () => startLook(n.nodeId, [...crumbs, { nodeId: n.nodeId, name: n.name }]) }, L('Aç', 'Open')))))))) : h('p', { class: 'note' }, L('Bu düğümün altında okunacak bir şey yok.', 'There is nothing to read under this node.')))
  }
  return h('div', { class: 'card' }, head(L('Kaynakta ara', 'Look in the source')),
    h('p', { class: 'note' }, L('Kaynağa bir kez bağlanır, ne sunduğuna bakar ve bağlantıyı kapatır. Ayarları kaydetmeden de çalışır.', 'Connects to the source once, looks at what it offers and closes the connection. Works before the settings are saved too.')), h('div', { class: 'gap' }, picker), body)
}
function renderTags() {
  if (locked()) return readOnlyNote()
  const d = S.draft
  const sources = tagSources()
  if (!sources.length) return h('div', { class: 'panel' }, h('p', { class: 'empty' }, L('Etiket eklemek için önce Kaynaklar bölümünde okunacak kaynağı ekleyin.', 'To add tags, first add the source to read under Sources.')))
  const typeOf = id => d.sources.find(s => s.id === id)?.type
  // where the value is read from, and what is taken of it: one pair of cells for each source type
  const sourceOf = t => d.sources.find(s => s.id === t.source)
  // a file's or a table's tag: the row it is read from (when the source names rows), then the column
  const rowInput = t => (sourceOf(t)?.keyColumn !== undefined && sourceOf(t).keyColumn !== ''
    ? h('input', { type: 'text', value: t.row ?? '', placeholder: L(`${sourceOf(t).keyColumn} sütunundaki değer`, `Value in column ${sourceOf(t).keyColumn}`), 'aria-label': L('Satır', 'Row'), 'data-path': pathOf(t, 'row'), spellcheck: 'false', autocomplete: 'off', oninput: e => { if (e.target.value === '') delete t.row; else t.row = e.target.value; touched() } })
    : h('span', { class: 'note' }, sourceOf(t)?.type === 'sql' ? L('En yeni satır', 'The newest row') : L('Son satır', 'The last row')))
  const columnInput = t => h('input', { type: 'text', value: t.column ?? '', placeholder: sourceOf(t)?.header === false ? L('Sütun sırası (1, 2, …)', 'Place of the column (1, 2, …)') : L('Sütun adı', 'Column name'), 'aria-label': L('Sütun', 'Column'), 'data-path': pathOf(t, 'column'), spellcheck: 'false', autocomplete: 'off',
    oninput: e => { const v = e.target.value; t.column = sourceOf(t)?.type === 'file' && sourceOf(t).header === false && /^\d+$/.test(v) ? Number(v) : v; touched() } })
  const WHERE = {
    mqtt: t => text(t, 'topic', { placeholder: L('fabrika/pres1/durum', 'plant/press1/status'), label: L('Konu', 'Topic') }),
    opcua: t => text(t, 'nodeId', { placeholder: L('ns=2;s=Hat1.Sayac', 'ns=2;s=Line1.Count'), label: L('Düğüm', 'Node') }),
    modbus: t => h('div', { class: 'pair' },
      select(t, 'table', MODBUS_TABLES, { label: L('Tablo', 'Table'), fallback: 'holding', redraw: true, after: v => { if (v === 'coil' || v === 'discrete') for (const k of ['dataType', 'bit', 'wordOrder', 'scale']) delete t[k]; TRIES.delete(t) } }),
      h('input', { type: 'number', class: 'short', value: t.address ?? '', min: 0, max: 65536, placeholder: L('Adres', 'Address'), 'aria-label': L('Adres', 'Address'), 'data-path': pathOf(t, 'address'), oninput: e => { if (e.target.value === '') delete t.address; else t.address = Number(e.target.value); touched() } })),
    s7: t => h('input', { type: 'text', value: t.address ?? '', placeholder: 'DB1,INT0', 'aria-label': L('Adres', 'Address'), 'data-path': pathOf(t, 'address'), spellcheck: 'false', autocomplete: 'off',
      oninput: e => { t.address = e.target.value; touched() },
      // as the controller is asked: capitals, no spaces
      onchange: e => { t.address = e.target.value.replace(/\s+/g, '').toUpperCase(); e.target.value = t.address; touched() } }),
    http: t => h('input', { type: 'text', value: t.path ?? '', placeholder: L('/makineler/1', '/machines/1'), 'aria-label': L('Yol', 'Path'), 'data-path': pathOf(t, 'path'), spellcheck: 'false', autocomplete: 'off', oninput: e => { if (e.target.value) t.path = e.target.value; else delete t.path; touched() } }),
    file: rowInput,
    sql: rowInput,
  }
  const fieldInput = t => h('input', { type: 'text', value: t.field ?? '', placeholder: L('Tamamı', 'Whole'), 'aria-label': L('Alan', 'Field'), 'data-path': pathOf(t, 'field'), spellcheck: 'false', oninput: e => { if (e.target.value) t.field = e.target.value; else delete t.field; touched() } })
  const WHAT = {
    mqtt: fieldInput,
    opcua: fieldInput,
    modbus: t => (t.table === 'coil' || t.table === 'discrete' ? '' : h('div', { class: 'pair' },
      select(t, 'dataType', MODBUS_TYPES, { label: L('Veri türü', 'Data type'), fallback: 'uint16', redraw: true, after: v => { if (v !== 'bit') delete t.bit; else { t.bit ??= 0; delete t.scale } } }),
      (t.dataType ?? 'uint16') === 'bit' ? h('input', { type: 'number', class: 'short', value: t.bit ?? 0, min: 0, max: 15, 'aria-label': L('Bit', 'Bit'), 'data-path': pathOf(t, 'bit'), title: L('Bit numarası (0 ile 15 arası)', 'Bit number (0 to 15)'), oninput: e => { t.bit = e.target.value === '' ? 0 : Number(e.target.value); touched() } }) : null)),
    s7: () => '',
    http: fieldInput,
    file: columnInput,
    sql: columnInput,
  }
  const row = (t, i) => {
    at(t, `tags.${i}`)
    const type = typeOf(t.source)
    const live = liveTag(t.id)
    const tried = TRIES.get(t)
    let was = t.id
    return h('tr', { 'data-item': `tags.${i}` },
      h('td', {}, text(t, 'id', { label: L('Etiket adı', 'Tag name'), after: v => { for (const m of d.ono.machines) for (const fl of Object.values(m.fields)) if (fl && fl.tag === was) fl.tag = v; was = v } })),
      h('td', {}, select(t, 'source', sources.map(s => s.id), { label: L('Kaynak', 'Source'), redraw: true, after: v => { fitTag(t, typeOf(v)) } })),
      h('td', {}, (WHERE[type] ?? WHERE.mqtt)(t)),
      h('td', {}, (WHAT[type] ?? WHAT.mqtt)(t)),
      tried?.error ? h('td', { class: 'warn wrap tried', title: tried.error }, cap(friendly(tried.error)))
        : tried && 'value' in tried ? h('td', { class: 'value', title: tried.seen ? L('Kaynakta ararken görülen değer. Kaydedince canlı değer gelir', 'The value seen while looking in the source. The live value comes after saving') : L('Deneme okuması, kaydedilmedi', 'Trial read, not saved') }, show(tried.value), ' ', h('span', { class: 'label' }, tried.seen ? L('Aramada', 'Seen') : L('Deneme', 'Trial')))
          : h('td', { class: 'value', 'data-live': t.id }, live?.has ? show(live.value) : ''),
      h('td', { class: 'tight' }, TRYABLE.includes(type) ? [h('button', { class: 'btn small', 'aria-disabled': tried?.busy ? 'true' : null, title: L('Bu etiketi şimdi bir kez okur; ayarları kaydetmeden de çalışır', 'Reads this tag once now; works before the settings are saved too'), onclick: () => tryRead(t) }, tried?.busy ? L('Okunuyor', 'Reading') : L('Dene', 'Try')), ' '] : null, h('button', { class: 'btn quiet small', onclick: () => {
        const used = d.ono.machines.filter(m => Object.values(m.fields).some(f => f && f.tag === t.id)).map(m => m.id)
        if (used.length && !confirm(L(`"${t.id}" etiketi şu makinelerde kullanılıyor: ${used.join(', ')}. Yine de silinsin mi?`, `Tag "${t.id}" is used by these machines: ${used.join(', ')}. Delete it anyway?`))) return
        d.tags.splice(i, 1); touched(); render()
      } }, L('Sil', 'Delete'))))
  }
  return h('div', { class: 'panel grid' },
    renderLook(),
    h('div', { class: 'card' }, head(L('Etiketler', 'Tags'), h('span', { class: 'grow' }),
      h('button', { class: 'btn small', onclick: () => { d.tags.push(newTag(sources[0])); touched(); render() } }, L('Elle ekle', 'Add by hand'))),
    d.tags.length ? h('div', { class: 'scroll' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, L('Ad', 'Name')), h('th', {}, L('Kaynak', 'Source')), h('th', {}, L('Okunduğu yer', 'Read from')), h('th', {}, L('Okunan', 'What is read')), h('th', {}, L('Son değer', 'Last value')), h('th', {}))),
      h('tbody', {}, d.tags.map(row)))) : h('p', { class: 'empty' }, L('Henüz etiket yok. Kaynakta arayın ya da elle ekleyin.', 'No tags yet. Look in the source or add one by hand.')),
    h('p', { class: 'note gap' }, L('Bir etiket tek bir yerden okunan tek bir değerdir. "Alan", değer bir JSON nesnesiyse içinden alınacak parçadır (örneğin status ya da spindle.speed). Son değer, kaydedilmiş ayarlarla okunan değerdir.', 'A tag is one value read from one place. "Field" is the part to take when the value is a JSON object (for example status or spindle.speed). Last value is the value read with the saved settings.')),
    sources.some(s => s.type === 'http') ? h('p', { class: 'note' }, L('HTTP etiketinde yol, kaynağın adresinden sonra gelen bölümdür; boş bırakılırsa kaynağın adresi okunur. Aynı yolu okuyan etiketler tek istekle okunur. Dene ile bir kez okuyun.', 'For an HTTP tag the path is the part that follows the address of the source; left empty, the address of the source is read. Tags that read the same path are read with one request. Read it once with Try.')) : null,
    sources.some(s => s.type === 'file' || s.type === 'sql') ? h('p', { class: 'note' }, L('Dosya ve veritabanı etiketi bir sütundur. Kaynağın satırı seçen sütunu varsa etiket, o sütunda yazan değerle kendi satırını bulur; yoksa en son satır okunur. Dosyada ondalık sayı virgülle de yazılabilir (12,5). Dene ile bir kez okuyun.', 'A file tag and a database tag are one column. Where the source has a column that names the row, the tag finds its row by the value in that column; otherwise the last row is read. In a file a decimal may be written with a comma too (12,5). Read it once with Try.')) : null,
    d.tags.some(t => String(t.topic ?? '').startsWith('spBv1.0/')) ? h('p', { class: 'note' }, L('Konusu spBv1.0/ ile başlayan etiket bir Sparkplug B metriğidir: Alan, metriğin adıdır ve büyük küçük harfiyle aynen yazılır. Connect kaynağa hiçbir şey yayınlamaz, bu yüzden bir düğümden doğum mesajını yeniden istemez: Metriklerini yalnız takma numarasıyla gönderen bir düğümün etiketleri, düğümün bir sonraki doğum mesajıyla dolar.', 'A tag whose topic starts with spBv1.0/ is a Sparkplug B metric: Field is the name of the metric, written letter for letter. Connect publishes nothing to the source, so it does not ask a node for its birth message again: The tags of a node that sends its metrics by alias number alone fill at the next birth message of the node.')) : null,
    sources.some(s => POLLED.includes(s.type)) ? h('p', { class: 'note' }, L('Modbus ve S7 kaynakları taranamaz; adresi yazın ve Dene ile bir kez okuyun. Modbus tabloları Holding (tutma yazmacı), Input (giriş yazmacı), Coil (bobin) ve Discrete (ayrık giriş) adlarını taşır. Adres tablonun içindeki sıradır: Cihazın belgesi 40001 yazıyorsa tablo Holding, adres ise kaynağın ilk adresidir (0 ya da 1).', 'Modbus and S7 sources cannot be looked through; type the address and read it once with Try. The Modbus tables are Holding (holding registers), Input (input registers), Coil (coils) and Discrete (discrete inputs). An address is the place inside the table: Where the document of the device says 40001, the table is Holding and the address is the first address of the source (0 or 1).')) : null))
}

// ── Makineler ──
const STATUS_TEXTS = ['Üretimde', 'Duruşta (Belirsiz Duruş)', 'Boşta']
/** A first guess at what a source's status value means; empty when it says nothing. The user decides. */
function guessStatus(value) {
  const v = String(value).toLocaleLowerCase('tr-TR')
  if (/^(run|running|çalış|calis|üretim|uretim|true|1|on|auto)/.test(v)) return STATUS_TEXTS[0]
  if (/^(stop|dur|down|false|0|off|alarm|fault|arıza|ariza)/.test(v)) return STATUS_TEXTS[1]
  if (/^(idle|boş|bos|wait|bekle|standby)/.test(v)) return STATUS_TEXTS[2]
  return ''
}
/** The tag a newly mapped field starts with: one this machine does not use yet, if there is one. */
function freeTag(m) {
  const used = new Set(Object.values(m.fields).map(f => f && f.tag).filter(Boolean))
  return (S.draft.tags.find(t => !used.has(t.id)) ?? S.draft.tags[0])?.id ?? ''
}
function fieldEditor(m, name) {
  const d = S.draft
  const spec = at(m.fields[name], `${PATHS.get(m)}.fields.${name}`)
  const required = S.meta.required.includes(name)
  const noConstant = S.meta.noConstant.includes(name)
  const mode = spec ? ('value' in spec ? 'value' : 'tag') : 'none'
  const setMode = v => {
    if (v === 'none') delete m.fields[name]
    else if (v === 'tag') m.fields[name] = name === 'status' ? { tag: freeTag(m), map: {} } : { tag: freeTag(m) }
    else m.fields[name] = { value: '' }
    touched(); render()
  }
  const modes = [[required ? 'none' : 'none', required ? L('Eşlenmedi', 'Not mapped') : L('Yok', 'None')], ['tag', L('Etiketten', 'From a tag')], ...(noConstant ? [] : [['value', L('Sabit değer', 'Fixed value')]])]
  const cells = [h('td', {}, h('strong', {}, T.fields[name] ?? name), required ? h('div', { class: 'label' }, L('Zorunlu', 'Required')) : null),
    h('td', {}, h('select', { 'aria-label': L('Kaynağı', 'Its source'), 'data-path': `${PATHS.get(m)}.fields.${name}`, onchange: e => setMode(e.target.value) }, modes.map(([v, l]) => h('option', { value: v, selected: v === mode }, l))))]
  if (mode === 'tag') {
    const live = liveTag(spec.tag)
    cells.push(h('td', {}, select(spec, 'tag', d.tags.map(t => t.id), { label: L('Etiket', 'Tag'), redraw: true })),
      h('td', { class: 'value', 'data-live': spec.tag }, live?.has ? show(live.value) : ''))
  } else if (mode === 'value') {
    cells.push(h('td', {}, h('input', { type: 'text', value: spec.value ?? '', 'aria-label': L('Sabit değer', 'Fixed value'), oninput: e => { const v = e.target.value; spec.value = v !== '' && !Number.isNaN(Number(v)) ? Number(v) : v; touched() } })), h('td', {}))
  } else cells.push(h('td', { class: required ? 'warn' : 'note' }, required ? L('Bu alan eşlenmeden makine gönderilmez', 'The machine is not sent until this field is mapped') : ''), h('td', {}))
  const out = [h('tr', {}, cells)]
  if (name === 'status' && mode === 'tag') {
    const live = liveTag(spec.tag)
    const now = live?.has ? show(live.value) : null
    const asIs = spec.map === undefined
    const how = h('select', { 'aria-label': L('Durum nasıl gönderilsin', 'How to send the status'), onchange: e => { if (e.target.value === 'asis') delete spec.map; else spec.map = {}; touched(); render() } },
      h('option', { value: 'map', selected: !asIs }, L('Eşlemeyle çevir', 'Translate with a map')), h('option', { value: 'asis', selected: asIs }, L('Olduğu gibi gönder', 'Send as it is')))
    if (asIs) {
      out.push(h('tr', {}, h('td', {}), h('td', { colspan: '3' },
        h('div', { class: 'label' }, L('Durum değeri', 'Status value')), how,
        h('p', { class: 'note' }, L('Kaynağın değeri hiç değiştirilmeden gönderilir. Anlamını OnoTwin Studio\'da Ayarlar › Durum › Raporlar bölümü belirler. Önce orayı ayarlayın: O ayar yapılmadan gelen satırlar üretim ya da duruş sayılmaz ve sonradan da öyle kalır.', 'The value from the source is sent unchanged. Its meaning is set in OnoTwin Studio under Settings › Status › Reports. Set that first: Rows that arrive before it are not counted as production or stops, and stay that way afterwards.')),
        now !== null ? h('span', { class: 'note' }, L(`Şu an gelen değer: ${now}`, `Value arriving now: ${now}`)) : null)))
      return out
    }
    const entries = Object.entries(spec.map)
    const setKey = (oldKey, newKey) => { const next = {}; for (const [k, v] of Object.entries(spec.map)) next[k === oldKey ? newKey : k] = v; spec.map = next; touched() }
    out.push(h('tr', {}, h('td', {}), h('td', { colspan: '3' },
      h('div', { class: 'label' }, L('Durum değeri', 'Status value')), how,
      h('div', { class: 'label' }, L('Durum eşlemesi', 'Status map')),
      h('p', { class: 'note' }, L('Kaynağın her durum değerine karşılık OnoTwin durum metni: "Üretimde", "Duruşta (NEDEN)" ya da duruş sayılmayan başka bir metin (örneğin "Boşta").', 'The OnoTwin status text for each status value of the source: "Üretimde" (running), "Duruşta (REASON)" (stopped) or another text that is not a stop (for example "Boşta", idle).')),
      entries.length ? h('table', { class: 'gap' }, h('tbody', {}, entries.map(([k, v]) => h('tr', {},
        h('td', {}, h('input', { type: 'text', value: k, 'aria-label': L('Kaynağın değeri', 'Value from the source'), placeholder: L('Kaynağın değeri', 'Value from the source'), 
          // drawn again once the keyboard has moved on (Tab fires this before the move): its new place is the one kept
          onchange: e => { setKey(k, e.target.value); setTimeout(render) } })),
        h('td', {}, h('input', { type: 'text', value: v, 'aria-label': L('OnoTwin durum metni', 'OnoTwin status text'), placeholder: L('Üretimde, Duruşta (…) ya da Boşta', 'Üretimde, Duruşta (…) or Boşta'), list: 'status-texts', oninput: e => { spec.map[k] = e.target.value; touched() } })),
        h('td', { class: 'tight' }, h('button', { class: 'btn quiet small', onclick: () => { delete spec.map[k]; touched(); render() } }, L('Sil', 'Delete'))))))) : null,
      h('div', { class: 'actions gap' },
        h('button', { class: 'btn small', onclick: () => { spec.map[uniqueId(L('değer', 'value'), Object.keys(spec.map))] = ''; touched(); render() } }, L('Satır ekle', 'Add a row')),
        now !== null && !(now in spec.map) ? h('button', { class: 'btn small', onclick: () => { spec.map[now] = guessStatus(now); touched(); render() } }, L(`Şu an gelen değeri ekle: ${now}`, `Add the value arriving now: ${now}`)) : null,
        now !== null && now in spec.map ? h('span', { class: 'note' }, L(`Şu an gelen değer: ${now} → ${spec.map[now]}`, `Value arriving now: ${now} → ${spec.map[now]}`)) : null))))
  }
  return out
}
function renderMachines() {
  if (locked()) return readOnlyNote()
  const d = S.draft, list = d.ono.machines
  if (!d.tags.length && !list.length) return h('div', { class: 'panel' }, h('p', { class: 'empty' }, L('Makine tanımlamak için önce Etiketler bölümünde etiket ekleyin.', 'To define a machine, first add tags under Tags.')))
  S.machine = Math.min(S.machine, Math.max(0, list.length - 1))
  const m = at(list[S.machine], `ono.machines.${S.machine}`)
  const add = () => { list.push({ id: uniqueId(L('MAKINE', 'MACHINE'), list.map(x => x.id)), sectionId: null, sectionLabel: null, fields: {} }); S.machine = list.length - 1; S.preview = null; touched(); render() }
  const side = h('div', { class: 'card list' }, head(L('Makineler', 'Machines'), h('span', { class: 'grow' }), h('button', { class: 'btn small', onclick: add }, L('Ekle', 'Add'))),
    list.length ? list.map((x, i) => { const missing = S.meta.required.filter(f => !x.fields[f]).length; return h('button', { 'aria-current': String(i === S.machine), onclick: () => { S.machine = i; S.preview = null; render() } }, h('span', {}, x.id || L('Adsız', 'Unnamed')), missing ? h('span', { class: 'sub warn' }, L(`${missing} eksik`, `${missing} missing`)) : null) }) : h('p', { class: 'note' }, L('Henüz makine yok.', 'No machines yet.')))
  if (!m) return h('div', { class: 'panel split' }, side, h('p', { class: 'empty' }, L('Soldan bir makine ekleyin.', 'Add a machine on the left.')))
  const optional = S.meta.fields.filter(f => !S.meta.required.includes(f))
  const shown = [...S.meta.required, ...optional.filter(f => m.fields[f])]
  const rest = optional.filter(f => !m.fields[f])
  const pv = S.preview
  const detail = h('div', { class: 'grid' },
    !d.ono.enabled ? h('div', { class: 'issues soft' }, h('strong', {}, L('OnoTwin sunucusu çıkışı kapalı', 'The OnoTwin server output is off')), h('ul', {}, h('li', {}, L('Makineler yalnız bu çıkış için tanımlanır. Çıkışlar bölümünden açılana kadar hiçbiri gönderilmez; yerleşik MQTT sunucusu etiketleri yine yayınlar.', 'Machines are defined for this output only. None is sent until it is turned on under Outputs; the built-in MQTT server still publishes the tags.')))) : null,
    h('div', { class: 'card', 'data-item': `ono.machines.${S.machine}` }, head(L('Makine', 'Machine'), h('span', { class: 'grow' }), h('button', { class: 'btn quiet small', onclick: () => { if (!confirm(L(`"${m.id}" makinesi silinsin mi?`, `Delete machine "${m.id}"?`))) return; list.splice(S.machine, 1); touched(); render() } }, L('Sil', 'Delete'))),
      h('div', { class: 'form' },
        field(L('Kimlik', 'Id'), text(m, 'id', { after: () => renderTabs() }), L('OnoTwin Studio yerleşimindeki makine kimliğiyle aynı olmalı', 'Must equal the machine id in the OnoTwin Studio layout')),
        field(L('Bölüm kimliği', 'Section id'), h('input', { type: 'text', value: m.sectionId ?? '', oninput: e => { m.sectionId = e.target.value || null; touched() } }), L('İsteğe bağlı', 'Optional')),
        field(L('Bölüm adı', 'Section name'), h('input', { type: 'text', value: m.sectionLabel ?? '', oninput: e => { m.sectionLabel = e.target.value || null; touched() } }), L('İsteğe bağlı', 'Optional')))),
    h('div', { class: 'card' }, head(L('Alanlar', 'Fields')),
      h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, L('Alan', 'Field')), h('th', {}, L('Nereden', 'From')), h('th', {}, L('Etiket ya da değer', 'Tag or value')), h('th', {}, L('Son değer', 'Last value')))), h('tbody', {}, shown.map(f => fieldEditor(m, f)))),
      rest.length ? h('div', { class: 'actions gap' }, h('select', { 'aria-label': L('Alan ekle', 'Add a field'), onchange: e => { if (!e.target.value) return; m.fields[e.target.value] = { tag: freeTag(m) }; touched(); render() } },
        h('option', { value: '' }, L('İsteğe bağlı alan ekle', 'Add an optional field')), rest.map(f => h('option', { value: f }, T.fields[f] ?? f)))) : null),
    h('div', { class: 'card' }, head(L('Şu an gidecek satır', 'The row that would go now'), h('span', { class: 'grow' }),
      h('button', { class: 'btn small', onclick: async () => { try { S.preview = await api('/api/preview-row', { machine: m }) } catch (e) { S.preview = { problem: e.message } } render() } }, L('Önizle', 'Preview'))),
      !pv ? h('p', { class: 'note' }, L('Kaydetmeden önce, şu an okunan değerlerle bu makine için sunucuya gidecek satırı gösterir. Yeni eklenen etiketlerin değeri kaydettikten sonra gelir.', 'Before saving, shows the row that would go to the server for this machine with the values being read now. The value of a newly added tag arrives after saving.'))
        : pv.problem ? h('p', { class: 'warn' }, cap(pv.problem))
          : h('table', {}, h('tbody', {}, Object.entries(pv.row).filter(([k]) => !['factoryId', 'collectedAt', 'machineId'].includes(k) && pv.row[k] !== null).map(([k, v]) => h('tr', {}, h('td', {}, T.fields[k] ?? ({ sectionId: L('Bölüm kimliği', 'Section id'), sectionLabel: L('Bölüm adı', 'Section name') }[k] ?? k)), h('td', { class: 'value' }, show(v))))))),
    h('datalist', { id: 'status-texts' }, STATUS_TEXTS.map(s => h('option', { value: s }))))
  return h('div', { class: 'panel split' }, side, detail)
}

// ── Çıkışlar ──
/** What the database output has done since Connect started: " · 1.240 rows written, 12 waiting". */
function databaseCounts(b) {
  const n = v => Number(v ?? 0).toLocaleString(LANG === 'en' ? 'en-GB' : 'tr-TR')
  return ` · ${L(`Yazılan satır ${n(b.written)}`, `Rows written ${n(b.written)}`)}`
    + (b.waiting ? L(`, bekleyen ${n(b.waiting)}`, `, waiting ${n(b.waiting)}`) : '')
    + (b.dropped ? L(`, bırakılan ${n(b.dropped)}`, `, let go ${n(b.dropped)}`) : '')
    + (b.refused ? L(`, kabul edilmeyen ${n(b.refused)}`, `, not accepted ${n(b.refused)}`) : '')
}
function renderOutputs() {
  if (locked()) return readOnlyNote()
  const d = S.draft, l = at(d.local, 'local'), a = at(d.api, 'api'), p = at(d.publish, 'publish'), b = at(d.database, 'database'), o = at(d.ono, 'ono')
  const bTable = b.table || 'onotwin_values'
  const pPrefix = p.prefix || 'onotwin'
  const pSecure = /^(mqtts|wss):/i.test(String(p.url ?? '').trim())
  at(d.app, 'app')
  const outside = l.host && !['127.0.0.1', 'localhost', '::1'].includes(l.host)
  const apiOutside = a.host && !['127.0.0.1', 'localhost', '::1'].includes(a.host)
  const hasApp = !!d.app
  return h('div', { class: 'panel grid two' },
    h('div', { class: 'card', 'data-item': 'local' }, head(L('Yerleşik MQTT sunucusu', 'Built-in MQTT server')),
      h('p', { class: 'note' }, L('Connect her etiketi kendi MQTT sunucusundan yayınlar. OnoTwin Studio canlı ikiz için buraya bağlanır; ayrıca bir MQTT sunucusu kurmanız gerekmez.', 'Connect publishes every tag from its own MQTT server. OnoTwin Studio connects here for the live twin, and so can any MQTT client; you do not need to set up an MQTT server.')),
      h('div', { class: 'gap' }, toggle(l, 'enabled', L('Açık', 'On'), { onByDefault: true })),
      l.enabled !== false ? h('div', { class: 'form gap' },
        field(L('Kimler bağlanabilir', 'Who can connect'), h('select', { 'data-path': 'local.host', onchange: e => { l.host = e.target.value; touched(); render() } },
          h('option', { value: '127.0.0.1', selected: !outside }, L('Yalnız bu bilgisayar', 'This computer only')), h('option', { value: outside ? l.host : '0.0.0.0', selected: outside }, L('Ağdaki bilgisayarlar da', 'Computers on the network too')))),
        field('Port', number(l, 'port', { min: 1, max: 65535, placeholder: '18883' })),
        field(L('Konu ön eki', 'Topic prefix'), text(l, 'prefix', { placeholder: 'onotwin' })),
        outside ? [field(L('Kullanıcı adı', 'User name'), text(l, 'username'), L('Ağa açıkken zorunlu', 'Required when open to the network')), field(L('Şifre', 'Password'), secret(l, 'password'), L('Ağa açıkken zorunlu', 'Required when open to the network'))] : null,
        h('p', { class: 'note field wide' }, L(`OnoTwin Studio'da: Bağlantılar penceresinde MQTT türünde bir bağlantı açın, adres olarak mqtt://${outside ? '<bu bilgisayarın adresi>' : '127.0.0.1'}:${l.port ?? 18883} yazın. Konu ${l.prefix || 'onotwin'}/<etiket adı>, alan value.`, `In OnoTwin Studio: Open a connection of type MQTT in the Connections window, with the address mqtt://${outside ? '<address of this computer>' : '127.0.0.1'}:${l.port ?? 18883}. Topic ${l.prefix || 'onotwin'}/<tag name>, field value.`))) : null),
    h('div', { class: 'card', 'data-item': 'api' }, head('HTTP API'),
      h('p', { class: 'note' }, L('Connect her etiketin son değerini HTTP üzerinden de verir. Bir program, bir betik ya da bir hesap tablosu GET isteğiyle okur; yalnız okunur, hiçbir şey değiştirilemez.', 'Connect also offers the last value of every tag over HTTP. A program, a script or a spreadsheet tool reads it with a GET request; it is read-only, nothing can be changed through it.')),
      h('div', { class: 'gap' }, toggle(a, 'enabled', L('Açık', 'On'))),
      a.enabled === true ? h('div', { class: 'form gap' },
        field(L('Kimler bağlanabilir', 'Who can connect'), h('select', { 'data-path': 'api.host', onchange: e => { a.host = e.target.value; touched(); render() } },
          h('option', { value: '127.0.0.1', selected: !apiOutside }, L('Yalnız bu bilgisayar', 'This computer only')), h('option', { value: apiOutside ? a.host : '0.0.0.0', selected: apiOutside }, L('Ağdaki bilgisayarlar da', 'Computers on the network too')))),
        field('Port', number(a, 'port', { min: 1, max: 65535, placeholder: '18884' })),
        field(L('Anahtar', 'Key'), secret(a, 'key'), apiOutside ? L('Ağa açıkken zorunlu. Boşluksuz, en az 16 karakter', 'Required when open to the network. At least 16 characters, no space') : L('İsteğe bağlı. Boşluksuz, en az 16 karakter', 'Optional. At least 16 characters, no space')),
        h('p', { class: 'note field wide' }, L(`Bütün etiketler http://${apiOutside ? '<bu bilgisayarın adresi>' : '127.0.0.1'}:${a.port ?? 18884}/values adresinden, tek etiket /values/<etiket adı> adresinden okunur. Anahtar yazdıysanız her istek onu bir başlıkta taşır: Authorization: Bearer <anahtar>`, `All tags are read from http://${apiOutside ? '<address of this computer>' : '127.0.0.1'}:${a.port ?? 18884}/values, one tag from /values/<tag name>. If you set a key, every request carries it in a header: Authorization: Bearer <key>`))) : null),
    h('div', { class: 'card', 'data-item': 'publish' }, head(L('Dış MQTT sunucusu', 'Outside MQTT server')),
      h('p', { class: 'note' }, L('Connect her etiketi sizin gösterdiğiniz bir MQTT sunucusuna da yayınlar: Kendi ağınızdaki, şirketteki ya da buluttaki bir sunucuya. Bağlantıyı Connect kurar, bu bilgisayarda yeni bir port açılmaz. Connect o sunucudan hiçbir şey okumaz, komut almaz.', 'Connect also publishes every tag to an MQTT server you name: One on your own network, at the company or in the cloud. Connect makes the connection itself, so no new port opens on this computer. It reads nothing from that server and takes no command from it.')),
      h('div', { class: 'gap' }, toggle(p, 'enabled', L('Açık', 'On'))),
      p.enabled === true ? h('div', { class: 'form gap' },
        field(L('Sunucu adresi', 'Server address'), text(p, 'url', { placeholder: 'mqtts://mqtt.example.com:8883', after: () => { if (pSecure !== /^(mqtts|wss):/i.test(String(p.url ?? '').trim())) render() } }), L('Şifreli bağlantı için mqtts:// ya da wss:// ile başlar', 'Starts with mqtts:// or wss:// for an encrypted connection'), true),
        field(L('Kullanıcı adı', 'User name'), text(p, 'username'), L('Sunucu istiyorsa', 'If the server asks for one')),
        field(L('Şifre', 'Password'), secret(p, 'password')),
        field(L('Konu ön eki', 'Topic prefix'), text(p, 'prefix', { placeholder: 'onotwin' })),
        field(L('İstemci adı', 'Client name'), text(p, 'clientId'), L('Boş bırakılırsa Connect bir ad üretir', 'Left empty, Connect makes one up')),
        field(L('Teslim', 'Delivery'), numberSelect(p, 'qos', [[0, L('En çok bir kez (QoS 0)', 'At most once (QoS 0)')], [1, L('En az bir kez (QoS 1)', 'At least once (QoS 1)')]], 0)),
        h('div', { class: 'field wide' }, toggle(p, 'retain', L('Son değeri sunucuda sakla', 'Keep the last value on the server'), { onByDefault: true })),
        pSecure ? h('div', { class: 'field wide' }, toggle(p, 'allowSelfSigned', L('Sunucunun sertifikasını denetleme', 'Do not check the certificate of the server'))) : null,
        h('p', { class: 'note field wide' }, L(`Her etiket ${pPrefix}/<etiket adı> konusuna, yerleşik sunucudaki mesajın aynısıyla gider. Connect'in bağlı olup olmadığı ${pPrefix}/_connect/state konusundan okunur. Sunucuya ulaşılamadığı sürede okunan değerler sonradan gönderilmez; bağlantı gelince her etiketin son değeri yayınlanır.`, `Every tag goes to the topic ${pPrefix}/<tag name>, with the same message as on the built-in server. Whether Connect is connected can be read from the topic ${pPrefix}/_connect/state. Values read while the server cannot be reached are not sent later; when the connection is back, the last value of every tag is published.`))) : null),
    h('div', { class: 'card', 'data-item': 'database' }, head(L('Veritabanı', 'Database')),
      h('p', { class: 'note' }, L('Connect her değeri sizin gösterdiğiniz bir veritabanındaki tabloya da yazar; değerler böylece sonradan da sorgulanır. Bu sürüm PostgreSQL veritabanına yazar. Connect tabloya yalnız satır ekler: Hiçbir satırı değiştirmez ve silmez.', 'Connect also writes every value into a table of a database you name, so the values can be asked for later too. This version writes to PostgreSQL. Connect only adds rows to the table: It changes no row and deletes none.')),
      h('div', { class: 'gap' }, toggle(b, 'enabled', L('Açık', 'On'))),
      b.enabled === true ? h('div', { class: 'form gap' },
        field(L('Sunucu', 'Server'), text(b, 'host', { placeholder: '127.0.0.1' }), L('PostgreSQL sunucusunun adresi', 'The address of the PostgreSQL server'), true),
        field(L('Port', 'Port'), number(b, 'port', { min: 1, max: 65535, placeholder: '5432' })),
        field(L('Veritabanı', 'Database'), text(b, 'database')),
        field(L('Tablo', 'Table'), text(b, 'table', { placeholder: 'onotwin_values' })),
        field(L('Kullanıcı adı', 'User name'), text(b, 'username'), L('Bu tabloya satır ekleyebilen bir kullanıcı', 'A user that may add rows to this table')),
        field(L('Şifre', 'Password'), secret(b, 'password')),
        h('div', { class: 'field wide' }, toggle(b, 'changesOnly', L('Yalnız değişen değeri yaz', 'Write a value only when it changes'), { onByDefault: true })),
        h('div', { class: 'field wide' }, toggle(b, 'createTable', L('Tablo yoksa oluştur', 'Make the table when it is not there'), { onByDefault: true })),
        h('div', { class: 'field wide' }, toggle(b, 'ssl', L('Bağlantı şifreli kurulur (SSL)', 'The connection is encrypted (SSL)')),
          b.ssl === true ? toggle(b, 'allowSelfSigned', L('Sunucu sertifikasını kendisi imzalıyor; sertifika denetlenmez', 'The server signs its own certificate; the certificate is not checked')) : null),
        h('p', { class: 'note field wide' }, L(`Her değer ${bTable} tablosuna bir satır olarak yazılır. Satırda dört sütun vardır; "time" değerin okunduğu an, "tag" etiketin adı, "value" sayı olan değer, "text" yazı olan değerdir. Kaynağın bağlantısı koparsa etiket için değeri boş bir satır yazılır. Veritabanına ulaşılamadığı sürede satırlar bellekte bekler (en çok 20.000 satır) ve bağlantı gelince yazılır. Tablo zamanla büyür; eski satırların ne zaman silineceğine veritabanının sahibi karar verir.`, `Every value is written into the table ${bTable} as one row. A row has four columns; "time" is when the value was read, "tag" is the name of the tag, "value" holds a number and "text" holds text. When a source loses its connection, a row with no value is written for each of its tags. While the database cannot be reached the rows wait in memory (20,000 rows at most) and are written when the connection is back. The table grows with time; when old rows are deleted is for the owner of the database to decide.`))) : null),
    h('div', { class: 'card', 'data-item': 'ono' }, head(L('OnoTwin sunucusu', 'OnoTwin server')),
      h('p', { class: 'note' }, L('Verinin saklanması ve analiz edilmesi için her makinenin son hâlini OnoTwin sunucusuna gönderir. Abonelikle verilen Connect anahtarıyla açılır.', 'Sends the latest state of every machine to the OnoTwin server, where the data is stored and analysed. Opens with the Connect key that comes with a subscription.')),
      h('div', { class: 'gap' }, toggle(o, 'enabled', L('Açık', 'On'))),
      o.enabled === true ? h('div', { class: 'form gap' },
        field(L('Sunucu adresi', 'Server address'), text(o, 'url', { placeholder: 'https://' }), L('ONO\'nun verdiği adres', 'The address ONO gave you'), true),
        field(L('Connect anahtarı', 'Connect key'), secret(o, 'token'), L('OnoTwin Studio: Bağlantılar › Connect ayarları', 'OnoTwin Studio: Connections › Connect settings')),
        field(L('Fabrika kimliği', 'Factory id'), text(o, 'factoryId')),
        field(L('Gönderim turu (sn)', 'Send round (s)'), number(o, 'intervalMs', { scale: 1000, min: 30, max: 300, placeholder: '60' }), L('30 ile 300 arası', 'Between 30 and 300'))) : null,
      o.enabled === true ? h('div', { class: 'gap' }, h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: hasApp, onchange: e => { if (e.target.checked) d.app = { url: '', key: '', factoryId: '' }; else delete d.app; touched(); render() } }), L('Ayarları uygulamadan da oku', 'Read settings from the app too'))) : null,
      o.enabled === true && hasApp ? h('div', { class: 'form gap' },
        field(L('Ayar adresi', 'Settings address'), text(d.app, 'url', { placeholder: 'https://' }), L('ONO\'nun verdiği adres', 'The address ONO gave you'), true),
        field(L('Connect anahtarı', 'Connect key'), secret(d.app, 'key'), L('"ock_" ile başlar', 'Starts with "ock_"')),
        field(L('Fabrikanın uygulamadaki kimliği', 'The factory id in the app'), text(d.app, 'factoryId'))) : null))
}

// ── Ayar dosyası ──
/** Where a file leaves a secret empty and one is saved for the same place, the saved one stays. */
function keepSavedSecrets(file) {
  let kept = 0
  const saved = S.saved
  if (!saved) return 0
  const carry = (to, from, key) => { if (to && from && isKeep(from[key]) && (to[key] === '' || to[key] === undefined || to[key] === null)) { to[key] = { $keep: true }; kept++ } }
  for (const s of Array.isArray(file.sources) ? file.sources : []) {
    const was = saved.sources.find(x => x.id === s.id)
    if (!was) continue
    carry(s, was, 'password'); carry(s.auth, was.auth, 'password'); carry(s.tagSource, was.tagSource, 'key')
  }
  carry(file.local, saved.local, 'password'); carry(file.api, saved.api, 'key'); carry(file.publish, saved.publish, 'password'); carry(file.database, saved.database, 'password'); carry(file.ono, saved.ono, 'token'); carry(file.app, saved.app, 'key')
  return kept
}
function withoutSecrets(cfg) {
  const walk = v => { if (Array.isArray(v)) return v.map(walk); if (isKeep(v)) return ''; if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])); return v }
  return walk(cfg)
}
async function readUpload(file) {
  S.upload = { name: file.name, busy: true }
  render()
  try {
    const config = JSON.parse((await file.text()).replace(/^﻿/, ''))
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(L('Dosya bir ayar dosyası değil', 'The file is not a settings file'))
    const first = config.sources === undefined && !!config.soap && !!config.api
    const kept = first ? 0 : keepSavedSecrets(config)
    const r = await api('/api/check', { config })
    S.upload = { name: file.name, config, first, kept, errors: r.errors, warnings: r.warnings }
  } catch (e) { S.upload = { name: file.name, errors: [e instanceof SyntaxError ? L(`Dosya okunamadı: Geçerli bir JSON değil (${e.message})`, `Could not read the file: Not valid JSON (${e.message})`) : e.message], warnings: [] } }
  render()
}
async function applyUpload() {
  const up = S.upload
  if (S.exists && !confirm(L('Yüklenen dosya şimdiki ayarların yerini alacak ve Connect yeniden başlayacak. Şimdiki dosya config.backup.json adıyla saklanır. Devam edilsin mi?', 'The loaded file will replace the current settings and Connect will restart. The current file is kept as config.backup.json. Continue?'))) return
  up.busy = true; render()
  try {
    const r = await api('/api/apply', { config: up.config, replace: true })
    if (r.ok) { S.upload = null; S.result = null; await loadSettings(); await poll(); S.tab = 'status'; toast(r.down?.length ? downText(r.down) : L('Ayar dosyası uygulandı', 'Settings file applied')) }
    else Object.assign(up, { busy: false, errors: r.errors, warnings: r.warnings, restored: r.restored })
  } catch (e) { Object.assign(up, { busy: false, errors: [e.message] }) }
  render()
}
function renderFile() {
  const up = S.upload
  const c = up?.config
  const summary = c ? (up.first
    ? L('İlk toplayıcının biçiminde bir ayar dosyası (MES ve enerji okuması). Olduğu gibi kullanılır; bu ekrandan değiştirilmez.', 'A settings file in the format of the first collector (MES and energy reading). It is used as it is; it is not changed from this page.')
    : L(`${(c.sources ?? []).length} kaynak, ${(c.tags ?? []).length} etiket, ${(c.ono?.machines ?? []).length} makine.`, `Sources: ${(c.sources ?? []).length}, tags: ${(c.tags ?? []).length}, machines: ${(c.ono?.machines ?? []).length}.`)) : null
  return h('div', { class: 'panel grid two' },
    h('div', { class: 'card' }, head(L('Ayar dosyası yükle', 'Load a settings file')),
      h('p', { class: 'note' }, L('ONO\'nun ya da başka bir kurulumun hazırladığı ayar dosyasını (config.json) yükleyin. Dosya önce denetlenir; siz uygulayana kadar hiçbir şey değişmez.', 'Load a settings file (config.json) prepared by ONO or by another installation. The file is checked first; nothing changes until you apply it.')),
      h('div', { class: 'gap' }, h('input', { type: 'file', accept: '.json,application/json', 'aria-label': L('Ayar dosyası', 'Settings file'), onchange: e => { const f = e.target.files[0]; if (f) readUpload(f) } })),
      up?.busy ? h('p', { class: 'note gap' }, L('Dosya denetleniyor', 'Checking the file')) : null,
      up && !up.busy ? h('div', { class: 'gap' },
        summary ? h('p', { class: 'note' }, h('strong', {}, up.name), ': ', summary) : null,
        up.kept ? h('p', { class: 'note' }, L(`Dosyada boş bırakılan ${up.kept} şifre ya da anahtar, şimdiki ayarlardan korunacak.`, `Passwords or keys left empty in the file and kept from the current settings: ${up.kept}.`)) : null,
        h('div', { class: 'gap' }, issues('bad', up.restored ? L('Dosya uygulanamadı; eski ayarlar yeniden çalışıyor', 'The file could not be applied; the old settings are running again') : L('Bu dosya bu hâliyle uygulanamaz', 'This file cannot be applied as it is'), up.errors), issues('soft', L('Uyarılar', 'Warnings'), up.warnings),
          c && !up.errors.length ? h('div', { class: 'issues good' }, h('strong', {}, L('Dosya geçerli', 'The file is valid'))) : null),
        c ? h('div', { class: 'actions' },
          !up.errors.length ? h('button', { class: 'btn primary', onclick: applyUpload }, L('Uygula ve başlat', 'Apply and start')) : null,
          !up.first ? h('button', { class: up.errors.length ? 'btn primary' : 'btn', onclick: openUploadInForms }, up.errors.length ? L('Formlarda aç ve tamamla', 'Open in the forms and complete') : L('Formlarda aç', 'Open in the forms')) : null,
          h('button', { class: 'btn quiet', onclick: () => { S.upload = null; render() } }, L('Vazgeç', 'Cancel'))) : null,
        c && up.errors.length && !up.first ? h('p', { class: 'note gap' }, L('Dosyada şifreler ya da anahtar boş bırakıldıysa formlarda açıp yazabilirsiniz.', 'If passwords or a key were left empty in the file, you can open it in the forms and type them.')) : null) : null),
    h('div', { class: 'card' }, head(L('Ayar dosyasını indir', 'Download the settings file')),
      h('p', { class: 'note' }, L('Şimdiki ayarları bir dosya olarak indirir. Şifreler ve anahtarlar dosyaya yazılmaz; destek için ONO\'ya güvenle gönderebilirsiniz.', 'Downloads the current settings as a file. Passwords and keys are not written to it; you can safely send it to ONO for support.')),
      h('div', { class: 'actions gap' }, h('button', { class: 'btn', disabled: !S.saved || !S.exists, onclick: () => {
        const blob = new Blob([`${JSON.stringify(withoutSecrets(S.saved), null, 2)}\n`], { type: 'application/json' })
        const a = h('a', { href: URL.createObjectURL(blob), download: L('onotwin-connect-ayarlari.json', 'onotwin-connect-settings.json') })
        document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000)
      } }, L('Şifresiz indir', 'Download without passwords'))),
      S.readOnly ? h('p', { class: 'note gap' }, L('Şimdiki dosya ilk toplayıcının biçiminde; bu ekrandan indirilmez.', 'The current file is in the format of the first collector; it is not downloaded from this page.')) : null,
      h('p', { class: 'note gap' }, L('Dosyanın yeri: ', 'The file is at: '), h('span', { class: 'mono wrap' }, S.state?.configPath ?? ''))))
}

// ── Günlük ──
function renderLog() {
  const lines = (S.state?.log ?? []).filter(l => !S.logErrorsOnly || l.error).slice().reverse()
  const names = ownNames()
  // a line that opens with one of the plant's own names keeps it as written
  const line = msg => { const t = friendly(msg); const first = /^([^s:]+):/.exec(t)?.[1]; return first && names.has(first) ? t : cap(t) }
  return h('div', { class: 'panel' }, h('div', { class: 'card' },
    head(L('Son satırlar', 'Latest lines'), h('span', { class: 'grow' }), h('label', { class: 'check note' }, h('input', { type: 'checkbox', checked: S.logErrorsOnly, onchange: e => { S.logErrorsOnly = e.target.checked; render() } }), L('Yalnız hatalar', 'Errors only'))),
    lines.length ? h('div', { class: 'log scroll' }, lines.map(l => h('div', { class: l.error ? 'err' : '' }, h('time', {}, new Date(l.at).toLocaleTimeString(LOCALE)), l.ctx ? h('span', { class: 'ctx' }, l.ctx) : null, line(l.msg))))
      : h('p', { class: 'empty' }, L('Henüz satır yok.', 'No lines yet.')),
    h('p', { class: 'note gap' }, L('Hatalar ayar dosyasının yanındaki collector-errors.log dosyasına da yazılır.', 'Errors are also written to collector-errors.log beside the settings file.'))))
}

// ── saving ──
/** Checks the settings on the page. `quiet` is the check that follows an edit while problems are showing. */
let checks = 0
async function checkDraft(quiet = false) {
  clearTimeout(recheck)
  const mine = ++checks
  let result
  try { const r = await api('/api/check', { config: S.draft }); result = { checked: true, ok: !r.errors.length, ...r } } catch (e) { result = { ok: false, errors: [e.message], warnings: [] } }
  // a newer check, or a Cancel, has the word now
  if (mine !== checks || (quiet && !S.result)) return
  S.result = result
  renderSaveBar(); renderTabs(); markProblems()
}
/** Saved, but not everything is open: which output is not. */
function downText(down) {
  const names = down.map(k => (k === 'api' ? 'HTTP API' : L('Yerleşik MQTT sunucusu', 'Built-in MQTT server'))).join(', ')
  return L(`Ayarlar kaydedildi, ama açılamayan çıkış var: ${names}`, `Settings saved, but an output could not open: ${names}`)
}
async function saveDraft() {
  if (S.saving) return
  clearTimeout(recheck); checks++
  const first = !S.exists
  S.saving = true; renderSaveBar()
  try {
    const r = await api('/api/apply', { config: S.draft, replace: S.fromUpload })
    S.result = r
    if (r.ok) {
      await loadSettings(); await poll()
      // the first settings ever saved: the next thing to see is the values arriving
      // and when an output could not open, the line that says why
      if (first || r.down?.length) S.tab = 'status'
      toast(r.down?.length ? downText(r.down) : L('Ayarlar kaydedildi; Connect yeni ayarlarla çalışıyor', 'Settings saved; Connect is running with the new settings'))
    }
  } catch (e) { S.result = { ok: false, errors: [e.message], warnings: [] } }
  S.saving = false
  render()
}
function renderSaveBar() {
  const bar = $('savebar')
  const r = S.result
  const show = dirty() || (r && !r.ok)
  bar.hidden = !show
  if (!show) return
  const held = holdFocus(bar)
  // every problem, each with the place it is in: a click opens that place
  const msg = r && r.errors?.length ? h('div', { class: 'grow problems', role: 'status' },
    h('strong', { class: 'err' }, r.restored ? L('Kaydedilemedi; eski ayarlar yeniden çalışıyor', 'Could not save; the old settings are running again') : L(`${r.errors.length} hata var`, `Errors found: ${r.errors.length}`)),
    h('ul', {}, problems().map(p => h('li', {}, p.tab ? h('button', { class: 'where', onclick: () => goTo(p) }, p.where) : null, p.tab ? ' ' : null, p.text))))
    : r && r.checked ? h('div', { class: 'grow ok', role: 'status' }, L('Ayarlar geçerli', 'The settings are valid'), r.warnings.length ? h('span', { class: 'warn' }, L(` · ${r.warnings.length} uyarı: ${r.warnings[0]}`, ` · Warnings (${r.warnings.length}): ${r.warnings[0]}`)) : '')
      : h('div', { class: 'grow' }, S.fromUpload ? L('Yüklenen dosya formlarda açık. Kaydedince şimdiki ayarların yerini alır ve Connect yeniden başlar.', 'The loaded file is open in the forms. Saving replaces the current settings and restarts Connect.') : L('Kaydedilmemiş değişiklikler var. Kaydedince Connect yeni ayarlarla yeniden başlar.', 'There are unsaved changes. Saving restarts Connect with the new settings.'))
  bar.replaceChildren(msg,
    h('button', { class: 'btn quiet', 'aria-disabled': S.saving ? 'true' : null, onclick: () => { if (S.saving) return; S.draft = S.readOnly ? null : shape(S.exists ? S.saved : null); S.fromUpload = false; S.result = null; S.look = null; render() } }, L('Vazgeç', 'Cancel')),
    h('button', { class: 'btn', 'aria-disabled': S.saving ? 'true' : null, onclick: () => { if (!S.saving) checkDraft() } }, L('Denetle', 'Check')),
    h('button', { class: 'btn primary', 'aria-disabled': S.saving ? 'true' : null, onclick: saveDraft }, S.saving ? L('Kaydediliyor', 'Saving') : L('Kaydet ve uygula', 'Save and apply')))
  giveFocus(bar, held)
}

// ── drawing ──
const VIEWS = { status: renderStatus, sources: renderSources, tags: renderTags, machines: renderMachines, outputs: renderOutputs, file: renderFile, log: renderLog }
function render() {
  renderHeader()
  renderTabs()
  const main = $('main')
  const top = main.scrollTop
  const held = holdFocus(main)
  const inner = [...main.querySelectorAll('.scroll')].map(el => el.scrollTop)
  main.replaceChildren(S.draft || locked() || S.tab === 'status' || S.tab === 'log' || S.tab === 'file' ? VIEWS[S.tab]() : h('div', { class: 'panel' }, h('p', { class: 'empty' }, L('Ayarlar okunuyor', 'Reading the settings'))))
  markProblems()
  renderSaveBar()
  const lists = main.querySelectorAll('.scroll')
  if (lists.length === inner.length) lists.forEach((el, i) => { el.scrollTop = inner[i] })
  main.scrollTop = top
  giveFocus(main, held)
  drawn = `${S.tab}/${S.machine}`
}
/** New readings: the views that only show are drawn again; forms keep what is being typed. */
let shownKey = null
let pressing = false
for (const [name, down] of [['pointerdown', true], ['pointerup', false], ['pointercancel', false]]) document.addEventListener(name, () => { pressing = down }, true)
function refresh() {
  renderHeader()
  renderTabs()
  for (const el of document.querySelectorAll('[data-ago]')) el.textContent = ago(el.dataset.ago)
  if (S.tab === 'status' || S.tab === 'log') {
    // only when what it shows changed (see renderTabs)
    const key = JSON.stringify(S.tab === 'log' ? [S.tab, S.state?.log.length, S.state?.log.at(-1)] : [S.tab, { ...S.state, log: null }])
    if (key !== shownKey && !pressing) { shownKey = key; render() }
    return
  }
  for (const el of document.querySelectorAll('[data-live]')) { const t = liveTag(el.dataset.live); el.textContent = t?.has ? show(t.value) : '' }
}
async function poll() {
  try { S.state = await api('/api/state') } catch { S.state = null }
}

const warnUnsaved = e => { if (dirty()) { e.preventDefault(); e.returnValue = '' } }
window.addEventListener('beforeunload', warnUnsaved)
;(async () => {
  renderLanguage()
  // no language chosen yet: the one this browser asked for becomes the collector's
  if (!SAID) api('/api/language', { language: LANG }).catch(() => {})
  render()
  await poll()
  try { await loadSettings() } catch { /* shown as not loaded */ }
  render()
  setInterval(async () => { await poll(); refresh() }, 2000)
})()
