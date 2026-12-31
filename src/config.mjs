// Reading and checking config.json. No dependencies.
import { sourceOk } from './appTags.mjs'
import { L } from './lang.mjs'
import { readFileSync } from 'node:fs'
import { ROW_FIELDS, REQUIRED_FIELDS, NO_CONSTANT } from './onoRow.mjs'
import { TABLES, DATA_TYPES, WORD_ORDERS } from './modbusFrame.mjs'
import { isS7Address } from './s7Address.mjs'
import { tagUrl, isHeaderName, HTTP_POLL_MS, HTTP_TIMEOUT_MS } from './httpSource.mjs'
import { isFullPath, FILE_POLL_MS, FILE_STALE_MS } from './fileSource.mjs'
import { DELIMITERS, ENCODINGS } from './csvText.mjs'
import { SQL_DRIVERS, SQL_POLL_MS, SQL_TIMEOUT_MS, tableParts, isName } from './sqlSource.mjs'
import { DB_DEFAULTS, DB_TIMEOUT_MS } from './sqlOutput.mjs'
import { isSparkplugTopic, placeOf } from './sparkplugB.mjs'

export const DEFAULT_LOCAL_PORT = 18883   // not 1883: a plant's own broker usually sits there
export const DEFAULT_PREFIX = 'onotwin'
export const DEFAULT_API_PORT = 18884
const DEFAULT_UI_PORT = 18880   // controller.mjs DEFAULT_PAGE_PORT (it imports this file)
const API_KEY_RE = /^[\x21-\x7e]{16,}$/   // goes in a header: no space, nothing a header cannot carry
const PREFIX_RE = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/   // topic levels a tag id can follow
const CLIENT_ID_RE = /^[\x21-\x7e]{1,128}$/
const ID_RE = /^[A-Za-z0-9_.-]+$/
const MQTT_PROTOCOLS = ['mqtt:', 'mqtts:', 'ws:', 'wss:']
const OPCUA_MODES = ['None', 'Sign', 'SignAndEncrypt']
const OPCUA_POLICIES = ['None', 'Basic256Sha256', 'Aes128_Sha256_RsaOaep', 'Aes256_Sha256_RsaPss']
// ns=2;s=Line1.Count · ns=3;i=1001 · i=2258 · ns=2;g=<guid> · ns=2;b=<base64>
// (the nsu=<uri>; form is not taken: it needs the server's namespace table to resolve)
const NODE_ID_RE = /^(ns=\d+;)?(i=\d+|s=.+|g=[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}|b=[A-Za-z0-9+/=]+)$/
export const TAG_SOURCES = ['mqtt', 'opcua', 'modbus', 's7', 'http', 'file', 'sql']   // read tag by tag
const ROW_SOURCES = ['file', 'sql']             // a tag is a column of a row
const POLLED_SOURCES = ['modbus', 's7']        // read on a clock, at a host and port (no url)
const HOST_RE = /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$|^[0-9A-Fa-f:]+$/   // a name, an IPv4 or an IPv6 address
const PLANT_SOURCES = ['mes-soap', 'energy-rest']   // read whole and sent to the server only
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

export const isLoopback = host => LOOPBACK.has(String(host ?? '').toLowerCase())

/** A file as JSON; a byte-order mark from Notepad must not stop the collector. */
export function readJsonFile(file) {
  return JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''))
}

/** The topic a tag is published on by the built-in broker: one exact topic a tag. */
export function localTopic(prefix, tagId) {
  return `${prefix}/${tagId}`
}

function sourceEndpoint(url) {
  try {
    const u = new URL(url)
    const port = Number(u.port) || ({ 'mqtt:': 1883, 'mqtts:': 8883, 'ws:': 80, 'wss:': 443, 'http:': 80, 'https:': 443 }[u.protocol] ?? null)
    return { protocol: u.protocol, host: u.hostname.toLowerCase(), port }
  } catch { return null }
}

/** True when an address carries a user name or password (mqtt://user:pass@host). */
function hasUserInfo(url) {
  try { const u = new URL(url); return u.username !== '' || u.password !== '' } catch { return false }
}

/** The topic the MQTT output keeps Connect's own state on. Two levels deep, so never a tag's topic. */
export function stateTopic(prefix) {
  return `${prefix}/_connect/state`
}

// a column of a file: its name in the header line, or its place counted from 1
const isColumn = (v, named) => (Number.isInteger(v) && v >= 1 && v <= 10000) || (named && typeof v === 'string' && v.trim() !== '' && v.length <= 256)
const columnNeeds = named => (named
  ? L('Sütunun başlık satırındaki adı ya da birden sayılan sırası gerekli', 'The name of the column in the header line, or its place counted from 1, is needed')
  : L('Başlık satırı olmayan dosyada sütunun birden sayılan sırası gerekli', 'In a file with no header line the place of the column, counted from 1, is needed'))

/**
 * Checks a config and fills the defaults in.
 * Returns { config, errors, warnings }: with any error the collector does not start.
 * A machine whose required fields are not all mapped is a warning: the rest still runs and that
 * machine is left out of the OnoTwin server output (config.ono.machines[i].missing names why).
 */
export function checkConfig(raw) {
  const errors = [], warnings = []
  const first = fromFirstCollector(raw)
  const cfg = first ?? (raw && typeof raw === 'object' ? raw : {})

  // ── sources ──
  const sources = Array.isArray(cfg.sources) ? cfg.sources : []
  if (!sources.length) errors.push(L('sources: En az bir kaynak gerekli', 'sources: At least one source is needed'))
  const sourceIds = new Set()
  const sourceTypes = new Map()
  const sourceById = new Map()
  for (const [i, s] of sources.entries()) {
    const at = `sources[${i}]`
    if (!s?.id || !ID_RE.test(s.id)) errors.push(L(`${at}.id: Harf, rakam, "_", "-" ve "." içeren bir ad gerekli`, `${at}.id: A name made of letters, digits, "_", "-" and "." is needed`))
    else if (sourceIds.has(s.id)) errors.push(L(`${at}.id: "${s.id}" iki kez yazılmış`, `${at}.id: "${s.id}" is written twice`))
    else sourceIds.add(s.id)
    const ep = sourceEndpoint(s?.url)
    if (s?.type === 'mqtt') {
      if (!ep || !MQTT_PROTOCOLS.includes(ep.protocol)) errors.push(L(`${at}.url: mqtt://, mqtts://, ws:// ya da wss:// ile başlayan bir adres gerekli`, `${at}.url: An address starting with mqtt://, mqtts://, ws:// or wss:// is needed`))
    } else if (s?.type === 'opcua') {
      if (!ep || ep.protocol !== 'opc.tcp:') errors.push(L(`${at}.url: opc.tcp:// ile başlayan bir adres gerekli`, `${at}.url: An address starting with opc.tcp:// is needed`))
      const mode = s.securityMode ?? 'None', policy = s.securityPolicy ?? 'None'
      if (!OPCUA_MODES.includes(mode)) errors.push(L(`${at}.securityMode: "None", "Sign" ya da "SignAndEncrypt" olmalı`, `${at}.securityMode: Must be "None", "Sign" or "SignAndEncrypt"`))
      if (!OPCUA_POLICIES.includes(policy)) errors.push(L(`${at}.securityPolicy: ${OPCUA_POLICIES.map(p => `"${p}"`).join(', ')} değerlerinden biri olmalı`, `${at}.securityPolicy: One of ${OPCUA_POLICIES.map(p => `"${p}"`).join(', ')} is needed`))
      if ((mode === 'None') !== (policy === 'None')) errors.push(L(`${at}: securityMode ve securityPolicy ya ikisi de "None" olmalı ya da ikisi de seçilmeli`, `${at}: securityMode and securityPolicy must either both be "None" or both be chosen`))
      if (s.samplingMs !== undefined && (!Number.isInteger(s.samplingMs) || s.samplingMs < 100 || s.samplingMs > 60000)) errors.push(L(`${at}.samplingMs: 100 ile 60000 arasında bir tam sayı olmalı`, `${at}.samplingMs: Must be a whole number between 100 and 60000`))
      // With message security off the password is protected only if the server's own policy
      // encrypts it; the collector cannot tell beforehand.
      if (s.username && mode === 'None') warnings.push(L(`${at} (${s.id}): Mesaj güvenliği kapalı (securityMode "None"). Sunucu şifreyi şifrelemiyorsa kullanıcı adı ve şifre ağda açık gider.`, `${at} (${s.id}): Message security is off (securityMode "None"). If the server does not encrypt the password, the user name and password travel the network in the clear.`))
    } else if (POLLED_SOURCES.includes(s?.type)) {
      const whole = (k, min, max) => { if (s[k] !== undefined && (!Number.isInteger(s[k]) || s[k] < min || s[k] > max)) errors.push(L(`${at}.${k}: ${min} ile ${max} arasında bir tam sayı olmalı`, `${at}.${k}: Must be a whole number between ${min} and ${max}`)) }
      if (typeof s.host !== 'string' || !HOST_RE.test(s.host)) errors.push(L(`${at}.host: Cihazın IP adresi ya da adı gerekli, örneğin "192.168.1.40"`, `${at}.host: The IP address or name of the device is needed, for example "192.168.1.40"`))
      if (s.url !== undefined && s.url !== '') errors.push(L(`${at}.url: Bu kaynak türünde adres "host" ve "port" ile yazılır`, `${at}.url: For this source type the address is written with "host" and "port"`))
      whole('port', 1, 65535)
      whole('pollMs', 200, 60000)
      whole('timeoutMs', 500, 30000)
      if (s.type === 'modbus') {
        whole('unitId', 0, 255)
        if (s.wordOrder !== undefined && !WORD_ORDERS.includes(s.wordOrder)) errors.push(L(`${at}.wordOrder: "big" ya da "little" olmalı`, `${at}.wordOrder: Must be "big" or "little"`))
        if (s.addressBase !== undefined && s.addressBase !== 0 && s.addressBase !== 1) errors.push(L(`${at}.addressBase: 0 ya da 1 olmalı (cihazın belgesindeki ilk adres)`, `${at}.addressBase: Must be 0 or 1 (the first address in the device's own document)`))
      } else {
        whole('rack', 0, 7)
        whole('slot', 0, 31)
      }
    } else if (s?.type === 'http') {
      const whole = (k, [min, max]) => { if (s[k] !== undefined && (!Number.isInteger(s[k]) || s[k] < min || s[k] > max)) errors.push(L(`${at}.${k}: ${min} ile ${max} arasında bir tam sayı olmalı`, `${at}.${k}: Must be a whole number between ${min} and ${max}`)) }
      const secure = ep?.protocol === 'https:'
      if (!ep || !/^https?:$/.test(ep.protocol)) errors.push(L(`${at}.url: http:// ya da https:// ile başlayan bir adres gerekli`, `${at}.url: An address starting with http:// or https:// is needed`))
      else if (tagUrl(s, {}) === null) errors.push(L(`${at}.url: Adreste kullanıcı adı ya da şifre yazılmaz; "username" ve "password" alanlarını kullanın`, `${at}.url: A user name or password is not written in the address; use "username" and "password"`))
      whole('pollMs', HTTP_POLL_MS)
      whole('timeoutMs', HTTP_TIMEOUT_MS)
      if (s.password && !s.username) errors.push(L(`${at}.username: Şifre yazılmışsa kullanıcı adı da gerekli`, `${at}.username: With a password a user name is needed too`))
      if (s.tokenHeader !== undefined && s.tokenHeader !== '' && !isHeaderName(s.tokenHeader)) errors.push(L(`${at}.tokenHeader: Bir başlık adı olmalı, örneğin "X-API-Key"`, `${at}.tokenHeader: Must be a header name, for example "X-API-Key"`))
      if (s.tokenHeader && !s.token) errors.push(L(`${at}.token: Başlık adı yazılmışsa anahtar da gerekli`, `${at}.token: With a header name the key is needed too`))
      if (s.username && s.token && !s.tokenHeader) errors.push(L(`${at}: Kullanıcı adı ile anahtar aynı başlıkta gider; birini seçin ya da anahtar için "tokenHeader" yazın`, `${at}: The user name and the key travel in the same header; choose one, or write "tokenHeader" for the key`))
      if (s.allowSelfSigned !== undefined && typeof s.allowSelfSigned !== 'boolean') errors.push(L(`${at}.allowSelfSigned: true ya da false olmalı`, `${at}.allowSelfSigned: Must be true or false`))
      if (s.allowSelfSigned === true && secure) warnings.push(L(`${at} (${s.id}): Sunucunun sertifikası denetlenmiyor. Ağda araya giren biri kendini bu sunucu gibi gösterebilir.`, `${at} (${s.id}): The certificate of the server is not checked. Someone in between on the network could pass as this server.`))
      if (ep && !secure && (s.username || s.token) && !isLoopback(ep.host)) warnings.push(L(`${at} (${s.id}): Adres http:// ile başlıyor. Kullanıcı adı, şifre ya da anahtar ağda açık gider.`, `${at} (${s.id}): The address starts with http://. The user name, password or key travels the network in the clear.`))
    } else if (s?.type === 'file') {
      if (!isFullPath(s.path)) errors.push(L(`${at}.path: Dosyanın tam yolu gerekli, örneğin "C:\\Veri\\hat1.csv" ya da "\\\\sunucu\\paylasim\\hat1.csv"`, `${at}.path: The full path of the file is needed, for example "C:\\Data\\line1.csv" or "\\\\server\\share\\line1.csv"`))
      else if (/\*/.test(s.path.replace(/[^\\/]*$/, ''))) errors.push(L(`${at}.path: "*" yalnız dosya adında kullanılır, klasör adında kullanılmaz`, `${at}.path: "*" is used in the file name only, not in a folder name`))
      if (s.url !== undefined && s.url !== '') errors.push(L(`${at}.url: Dosya kaynağında adres yoktur; "path" kullanın`, `${at}.url: A file source has no address; use "path"`))
      if (s.delimiter !== undefined && s.delimiter !== '' && !Object.hasOwn(DELIMITERS, s.delimiter)) errors.push(L(`${at}.delimiter: ${Object.keys(DELIMITERS).map(d => `"${d}"`).join(', ')} değerlerinden biri olmalı (yazılmazsa dosyadan anlaşılır)`, `${at}.delimiter: One of ${Object.keys(DELIMITERS).map(d => `"${d}"`).join(', ')} is needed (left out, it is told from the file)`))
      if (s.encoding !== undefined && s.encoding !== '' && !ENCODINGS.includes(s.encoding)) errors.push(L(`${at}.encoding: ${ENCODINGS.map(d => `"${d}"`).join(', ')} değerlerinden biri olmalı`, `${at}.encoding: One of ${ENCODINGS.map(d => `"${d}"`).join(', ')} is needed`))
      if (s.header !== undefined && typeof s.header !== 'boolean') errors.push(L(`${at}.header: true ya da false olmalı`, `${at}.header: Must be true or false`))
      if (s.keyColumn !== undefined && s.keyColumn !== '' && !isColumn(s.keyColumn, s.header !== false)) errors.push(`${at}.keyColumn: ${columnNeeds(s.header !== false)}`)
      for (const [k, [min, max]] of [['pollMs', FILE_POLL_MS], ['staleMs', FILE_STALE_MS]]) if (s[k] !== undefined && (!Number.isInteger(s[k]) || s[k] < min || s[k] > max)) errors.push(L(`${at}.${k}: ${min} ile ${max} arasında bir tam sayı olmalı`, `${at}.${k}: Must be a whole number between ${min} and ${max}`))
    } else if (s?.type === 'sql') {
      const whole = (k, min, max) => { if (s[k] !== undefined && (!Number.isInteger(s[k]) || s[k] < min || s[k] > max)) errors.push(L(`${at}.${k}: ${min} ile ${max} arasında bir tam sayı olmalı`, `${at}.${k}: Must be a whole number between ${min} and ${max}`)) }
      if (s.driver !== undefined && !SQL_DRIVERS.includes(s.driver)) errors.push(L(`${at}.driver: Bu sürüm yalnız "postgres" (PostgreSQL) okur`, `${at}.driver: This version reads "postgres" (PostgreSQL) only`))
      if (typeof s.host !== 'string' || !HOST_RE.test(s.host)) errors.push(L(`${at}.host: Veritabanı sunucusunun IP adresi ya da adı gerekli`, `${at}.host: The IP address or name of the database server is needed`))
      if (s.url !== undefined && s.url !== '') errors.push(L(`${at}.url: Bu kaynak türünde adres "host" ve "port" ile yazılır`, `${at}.url: For this source type the address is written with "host" and "port"`))
      whole('port', 1, 65535)
      whole('pollMs', ...SQL_POLL_MS)
      whole('timeoutMs', ...SQL_TIMEOUT_MS)
      for (const k of ['database', 'username']) if (!isName(s[k])) errors.push(L(`${at}.${k}: Gerekli`, `${at}.${k}: Required`))
      if (!tableParts(s.table)) errors.push(L(`${at}.table: Tablonun ya da görünümün adı gerekli, örneğin "makine_durum" ya da "uretim.makine_durum"`, `${at}.table: The name of the table or view is needed, for example "machine_state" or "production.machine_state"`))
      for (const k of ['keyColumn', 'orderColumn']) if (s[k] !== undefined && s[k] !== '' && !isName(s[k])) errors.push(L(`${at}.${k}: Bir sütun adı olmalı`, `${at}.${k}: Must be a column name`))
      if (!s.keyColumn && !s.orderColumn) errors.push(L(`${at}: "keyColumn" (satırı seçen sütun) ya da "orderColumn" (en yeni satırı belirleyen sütun) gerekli; ikisi de yoksa hangi satırın okunacağı belli olmaz`, `${at}: "keyColumn" (the column that names the row) or "orderColumn" (the column that tells the newest row) is needed; without both there is no telling which row is read`))
      for (const k of ['ssl', 'allowSelfSigned']) if (s[k] !== undefined && typeof s[k] !== 'boolean') errors.push(L(`${at}.${k}: true ya da false olmalı`, `${at}.${k}: Must be true or false`))
      if (s.ssl === true && s.allowSelfSigned === true) warnings.push(L(`${at} (${s.id}): Sunucunun sertifikası denetlenmiyor. Ağda araya giren biri kendini bu sunucu gibi gösterebilir.`, `${at} (${s.id}): The certificate of the server is not checked. Someone in between on the network could pass as this server.`))
    } else if (s?.type === 'mes-soap') {
      for (const k of ['host', 'path', 'action', 'ns', 'param']) if (!s[k] || typeof s[k] !== 'string') errors.push(L(`${at}.${k}: Gerekli`, `${at}.${k}: Required`))
      const port = Number(s.port)   // the first collector took "4024" as well as 4024
      if (!Number.isInteger(port) || port < 1 || port > 65535) errors.push(L(`${at}.port: 1 ile 65535 arasında bir tam sayı gerekli`, `${at}.port: A whole number between 1 and 65535 is needed`))
      if (s.operation !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(s.operation))) errors.push(L(`${at}.operation: Bir işlem adı olmalı`, `${at}.operation: Must be an operation name`))
      for (const k of ['intervalMs', 'machineDelayMs', 'timeoutMs']) if (s[k] !== undefined && !(Number.isFinite(s[k]) && s[k] >= 0)) errors.push(L(`${at}.${k}: Milisaniye olarak bir sayı olmalı`, `${at}.${k}: Must be a number of milliseconds`))
      const list = Array.isArray(s.machines) ? s.machines : []
      if (!list.length) errors.push(L(`${at}.machines: En az bir makine gerekli`, `${at}.machines: At least one machine is needed`))
      for (const [j, m] of list.entries()) {
        if (!m?.id || typeof m.id !== 'string') errors.push(L(`${at}.machines[${j}].id: Makine kimliği gerekli`, `${at}.machines[${j}].id: A machine id is needed`))
        if (!m?.workcenterRef || typeof m.workcenterRef !== 'string') errors.push(L(`${at}.machines[${j}].workcenterRef: MES'teki iş merkezi kodu gerekli`, `${at}.machines[${j}].workcenterRef: The work centre code in the MES is needed`))
      }
    } else if (s?.type === 'energy-rest') {
      if (!/^https?:\/\//.test(String(s.url ?? ''))) errors.push(L(`${at}.url: http:// ya da https:// ile başlayan bir adres gerekli`, `${at}.url: An address starting with http:// or https:// is needed`))
      if (s.tags !== undefined && !Array.isArray(s.tags)) errors.push(L(`${at}.tags: Bir liste olmalı`, `${at}.tags: Must be a list`))
    } else errors.push(L(`${at}.type: "mqtt", "opcua", "modbus", "s7", "http", "file", "sql", "mes-soap" ya da "energy-rest" olmalı`, `${at}.type: Must be "mqtt", "opcua", "modbus", "s7", "http", "file", "sql", "mes-soap" or "energy-rest"`))
    if (s?.id) sourceTypes.set(s.id, s.type)
    if (s?.id) sourceById.set(s.id, s)
  }
  const mesSources = sources.filter(s => s?.type === 'mes-soap'), energySources = sources.filter(s => s?.type === 'energy-rest')
  // The server's heartbeat has one place for each.
  if (mesSources.length > 1) errors.push(L('sources: En çok bir "mes-soap" kaynağı olabilir', 'sources: There can be at most one "mes-soap" source'))
  if (energySources.length > 1) errors.push(L('sources: En çok bir "energy-rest" kaynağı olabilir', 'sources: There can be at most one "energy-rest" source'))
  const hasPlantSource = mesSources.length + energySources.length > 0
  const hasTagSource = sources.some(s => TAG_SOURCES.includes(s?.type))

  // ── local output (the built-in broker) ──
  const l = cfg.local ?? {}
  const local = {
    // on unless turned off; with nothing to publish (no tag source) it is off unless asked for
    enabled: l.enabled === undefined ? hasTagSource || !hasPlantSource : l.enabled !== false,
    host: l.host ?? '127.0.0.1',
    port: l.port ?? DEFAULT_LOCAL_PORT,
    prefix: l.prefix ?? DEFAULT_PREFIX,
    username: l.username || null,
    password: l.password || null,
  }
  if (local.enabled) {
    if (!Number.isInteger(local.port) || local.port < 1 || local.port > 65535) errors.push(L('local.port: 1 ile 65535 arasında bir tam sayı gerekli', 'local.port: A whole number between 1 and 65535 is needed'))
    if (!PREFIX_RE.test(local.prefix)) errors.push(L('local.prefix: Harf, rakam, "_" ve "-" içeren, "/" ile ayrılmış bir ön ek gerekli', 'local.prefix: A prefix made of letters, digits, "_" and "-", separated by "/", is needed'))
    if (!!local.username !== !!local.password) errors.push(L('local: Kullanıcı adı ve şifre (username, password) birlikte verilmeli', 'local: User name and password (username, password) must be given together'))
    // Past this computer the broker is reachable by the whole network: it must ask for a password.
    if (!isLoopback(local.host) && !(local.username && local.password)) {
      errors.push(L(`local.host: "${local.host}" bu bilgisayarın dışından erişilebilir; local.username ve local.password olmadan açılmaz`, `local.host: "${local.host}" can be reached from outside this computer; it does not open without local.username and local.password`))
    }
    // A source must not be the collector's own output: it would read back what it publishes.
    for (const [i, s] of sources.entries()) {
      const ep = sourceEndpoint(s?.url)
      if (s?.type !== 'mqtt' || !ep || ep.port !== local.port) continue
      const sameHost = ep.host === String(local.host).toLowerCase() || (isLoopback(ep.host) && (isLoopback(local.host) || local.host === '0.0.0.0' || local.host === '::'))
      if (sameHost) errors.push(L(`sources[${i}].url: Connect'in kendi yerleşik sunucusunu gösteriyor (${ep.host}:${ep.port})`, `sources[${i}].url: Points at the built-in server of Connect itself (${ep.host}:${ep.port})`))
    }
  }

  // ── HTTP output (the values API, valuesApi.mjs) ──
  // Off unless asked for: a settings file written before it existed opens no new port.
  const h = cfg.api ?? {}
  const api = { enabled: h.enabled === true, host: h.host ?? '127.0.0.1', port: h.port ?? DEFAULT_API_PORT, key: h.key || null }
  if (api.enabled) {
    if (!Number.isInteger(api.port) || api.port < 1 || api.port > 65535) errors.push(L('api.port: 1 ile 65535 arasında bir tam sayı gerekli', 'api.port: A whole number between 1 and 65535 is needed'))
    else if (local.enabled && api.port === local.port) errors.push(L('api.port: Yerleşik MQTT sunucusuyla aynı port olamaz', 'api.port: It cannot be the port of the built-in MQTT server'))
    else if (cfg.ui?.enabled !== false && api.port === (cfg.ui?.port ?? DEFAULT_UI_PORT)) errors.push(L('api.port: Kurulum ekranıyla aynı port olamaz', 'api.port: It cannot be the port of the setup page'))
    if (api.key && !(typeof api.key === 'string' && API_KEY_RE.test(api.key))) errors.push(L('api.key: Boşluk içermeyen, en az 16 karakterlik bir anahtar gerekli (harf, rakam ve işaret)', 'api.key: A key of at least 16 characters with no space is needed (letters, digits and signs)'))
    // Past this computer the values are reachable by the whole network: a caller must show a key.
    if (!isLoopback(api.host) && !api.key) {
      errors.push(L(`api.host: "${api.host}" bu bilgisayarın dışından erişilebilir; api.key olmadan açılmaz`, `api.host: "${api.host}" can be reached from outside this computer; it does not open without api.key`))
    }
    // A source must not be the collector's own output: it would read back what it serves.
    for (const [i, s] of sources.entries()) {
      const ep = s?.type === 'http' ? sourceEndpoint(s.url) : null
      if (!ep || ep.port !== api.port) continue
      const sameHost = ep.host === String(api.host).toLowerCase() || (isLoopback(ep.host) && (isLoopback(api.host) || api.host === '0.0.0.0' || api.host === '::'))
      if (sameHost) errors.push(L(`sources[${i}].url: Connect'in kendi HTTP API'sini gösteriyor (${ep.host}:${ep.port})`, `sources[${i}].url: Points at the HTTP API of Connect itself (${ep.host}:${ep.port})`))
    }
  }

  // ── MQTT output (an MQTT server somewhere else, mqttOutput.mjs) ──
  // Off unless asked for: Connect connects out to nothing a settings file does not name.
  const p = cfg.publish ?? {}
  const publish = {
    enabled: p.enabled === true,
    url: typeof p.url === 'string' ? p.url.trim() : '',
    username: p.username || null,
    password: p.password || null,
    prefix: p.prefix || DEFAULT_PREFIX,   // the page leaves an emptied box as ''
    retain: p.retain !== false,
    qos: p.qos ?? 0,
    clientId: p.clientId || null,
    allowSelfSigned: p.allowSelfSigned === true,
  }
  if (publish.enabled) {
    const ep = sourceEndpoint(publish.url)
    const prefixOk = typeof publish.prefix === 'string' && PREFIX_RE.test(publish.prefix)
    if (!ep || !MQTT_PROTOCOLS.includes(ep.protocol)) errors.push(L('publish.url: mqtt://, mqtts://, ws:// ya da wss:// ile başlayan bir adres gerekli', 'publish.url: An address starting with mqtt://, mqtts://, ws:// or wss:// is needed'))
    else if (hasUserInfo(publish.url)) errors.push(L('publish.url: Adreste kullanıcı adı ya da şifre yazılmaz; "username" ve "password" alanlarını kullanın', 'publish.url: A user name or password is not written in the address; use "username" and "password"'))
    if (!prefixOk) errors.push(L('publish.prefix: Harf, rakam, "_" ve "-" içeren, "/" ile ayrılmış bir ön ek gerekli', 'publish.prefix: A prefix made of letters, digits, "_" and "-", separated by "/", is needed'))
    if (publish.password && !publish.username) errors.push(L('publish.username: Şifre yazılmışsa kullanıcı adı da gerekli', 'publish.username: With a password a user name is needed too'))
    if (publish.qos !== 0 && publish.qos !== 1) errors.push(L('publish.qos: 0 ya da 1 olmalı', 'publish.qos: Must be 0 or 1'))
    if (publish.clientId && !(typeof publish.clientId === 'string' && CLIENT_ID_RE.test(publish.clientId))) errors.push(L('publish.clientId: Boşluk içermeyen, en çok 128 karakterlik bir ad olmalı', 'publish.clientId: Must be a name of at most 128 characters with no space'))
    for (const k of ['retain', 'allowSelfSigned']) if (p[k] !== undefined && typeof p[k] !== 'boolean') errors.push(L(`publish.${k}: true ya da false olmalı`, `publish.${k}: Must be true or false`))
    const secure = ep?.protocol === 'mqtts:' || ep?.protocol === 'wss:'
    if (publish.allowSelfSigned && secure) warnings.push(L('Dış MQTT sunucusu: Sunucunun sertifikası denetlenmiyor. Ağda araya giren biri kendini bu sunucu gibi gösterebilir.', 'Outside MQTT server: The certificate of the server is not checked. Someone in between on the network could pass as this server.'))
    if (ep && !secure && !isLoopback(ep.host)) {
      warnings.push(publish.username
        ? L('Dış MQTT sunucusu: Adres şifreli bir bağlantı değil (mqtts:// ya da wss:// değil). Kullanıcı adı, şifre ve değerler ağda açık gider.', 'Outside MQTT server: The address is not an encrypted connection (not mqtts:// or wss://). The user name, the password and the values travel the network in the clear.')
        : L('Dış MQTT sunucusu: Adres şifreli bir bağlantı değil (mqtts:// ya da wss:// değil). Değerler ağda açık gider.', 'Outside MQTT server: The address is not an encrypted connection (not mqtts:// or wss://). The values travel the network in the clear.'))
    }
    if (ep) {
      const samePlace = (host, port, bound) => port === ep.port && (ep.host === String(host).toLowerCase() || (isLoopback(ep.host) && (isLoopback(host) || (bound && (host === '0.0.0.0' || host === '::')))))
      // The built-in server takes no message from anyone: pointing the output at it would only fail.
      if (local.enabled && samePlace(local.host, local.port, true)) errors.push(L(`publish.url: Connect'in kendi yerleşik sunucusunu gösteriyor (${ep.host}:${ep.port})`, `publish.url: Points at the built-in server of Connect itself (${ep.host}:${ep.port})`))
      // A source on the same server must not read what the output writes there: each value would
      // come back in as a new reading.
      if (prefixOk) {
        for (const [i, t] of (Array.isArray(cfg.tags) ? cfg.tags : []).entries()) {
          const s = sourceById.get(t?.source)
          const sep = s?.type === 'mqtt' ? sourceEndpoint(s.url) : null
          if (!sep || !samePlace(sep.host, sep.port, false) || typeof t.topic !== 'string') continue
          if (t.topic === publish.prefix || t.topic.startsWith(`${publish.prefix}/`)) errors.push(L(`tags[${i}].topic: Bu konu, Connect'in aynı sunucuya yayınladığı "${publish.prefix}/" ön ekinin altında; Connect kendi yayınını geri okurdu. Dış MQTT sunucusunun ön ekini değiştirin`, `tags[${i}].topic: This topic is under "${publish.prefix}/", the prefix Connect publishes with to the same server; Connect would read its own messages back. Change the prefix of the outside MQTT server`))
        }
      }
    }
  }

  // ── database output (a table of a database somewhere, sqlOutput.mjs) ──
  // Off unless asked for, as the MQTT output is.
  const b = cfg.database ?? {}
  const database = {
    enabled: b.enabled === true,
    driver: b.driver || DB_DEFAULTS.driver,
    host: typeof b.host === 'string' ? b.host.trim() : '',
    port: b.port ?? DB_DEFAULTS.port,
    database: b.database,
    username: b.username,
    password: b.password || null,
    table: b.table || DB_DEFAULTS.table,   // the page leaves an emptied box as ''
    ssl: b.ssl === true,
    allowSelfSigned: b.allowSelfSigned === true,
    createTable: b.createTable !== false,
    changesOnly: b.changesOnly !== false,
    timeoutMs: b.timeoutMs ?? DB_DEFAULTS.timeoutMs,
  }
  if (database.enabled) {
    if (!SQL_DRIVERS.includes(database.driver)) errors.push(L('database.driver: Bu sürüm yalnız "postgres" (PostgreSQL) veritabanına yazar', 'database.driver: This version writes to "postgres" (PostgreSQL) only'))
    if (!HOST_RE.test(database.host)) errors.push(L('database.host: Veritabanı sunucusunun IP adresi ya da adı gerekli', 'database.host: The IP address or name of the database server is needed'))
    if (!Number.isInteger(database.port) || database.port < 1 || database.port > 65535) errors.push(L('database.port: 1 ile 65535 arasında bir tam sayı olmalı', 'database.port: Must be a whole number between 1 and 65535'))
    if (!Number.isInteger(database.timeoutMs) || database.timeoutMs < DB_TIMEOUT_MS[0] || database.timeoutMs > DB_TIMEOUT_MS[1]) errors.push(L(`database.timeoutMs: ${DB_TIMEOUT_MS[0]} ile ${DB_TIMEOUT_MS[1]} arasında bir tam sayı olmalı`, `database.timeoutMs: Must be a whole number between ${DB_TIMEOUT_MS[0]} and ${DB_TIMEOUT_MS[1]}`))
    for (const k of ['database', 'username']) if (!isName(database[k])) errors.push(L(`database.${k}: Gerekli`, `database.${k}: Required`))
    if (!tableParts(database.table)) errors.push(L('database.table: Tablonun adı gerekli, örneğin "onotwin_values" ya da "uretim.onotwin_values"', 'database.table: The name of the table is needed, for example "onotwin_values" or "production.onotwin_values"'))
    for (const k of ['ssl', 'allowSelfSigned', 'createTable', 'changesOnly']) if (b[k] !== undefined && typeof b[k] !== 'boolean') errors.push(L(`database.${k}: true ya da false olmalı`, `database.${k}: Must be true or false`))
    if (database.ssl && database.allowSelfSigned) warnings.push(L('Veritabanı çıkışı: Sunucunun sertifikası denetlenmiyor. Ağda araya giren biri kendini bu sunucu gibi gösterebilir.', 'Database output: The certificate of the server is not checked. Someone in between on the network could pass as this server.'))
    if (!database.ssl && HOST_RE.test(database.host) && !isLoopback(database.host)) warnings.push(L('Veritabanı çıkışı: Bağlantı şifreli değil (SSL kapalı). Kullanıcı adı, şifre ve değerler ağda açık gider.', 'Database output: The connection is not encrypted (SSL is off). The user name, the password and the values travel the network in the clear.'))
    // A source must not read the table the output writes: each row written would come back in
    // as a new reading. A table named without its schema is taken to be the same one.
    const mine = tableParts(database.table)
    for (const [i, s] of (Array.isArray(cfg.sources) ? cfg.sources : []).entries()) {
      const theirs = s?.type === 'sql' ? tableParts(s.table) : null
      if (!mine || !theirs || typeof s.host !== 'string') continue
      const sameServer = (s.port ?? DB_DEFAULTS.port) === database.port && s.database === database.database
        && (s.host.trim().toLowerCase() === database.host.toLowerCase() || (isLoopback(s.host.trim()) && isLoopback(database.host)))
      const sameTable = theirs.at(-1) === mine.at(-1) && (theirs.length < 2 || mine.length < 2 || theirs[0] === mine[0])
      if (sameServer && sameTable) errors.push(L(`sources[${i}].table: Bu tablo, Connect'in veritabanı çıkışının yazdığı tablo; Connect kendi yazdığını geri okurdu`, `sources[${i}].table: This is the table the database output of Connect writes to; Connect would read back what it wrote`))
    }
  }

  // ── tags ──
  const tags = Array.isArray(cfg.tags) ? cfg.tags : []
  if (!tags.length && (hasTagSource || !hasPlantSource)) errors.push(L('tags: En az bir etiket gerekli', 'tags: At least one tag is needed'))
  const tagIds = new Set()
  for (const [i, t] of tags.entries()) {
    const at = `tags[${i}]`
    if (!t?.id || !ID_RE.test(t.id)) errors.push(L(`${at}.id: Harf, rakam, "_", "-" ve "." içeren bir ad gerekli`, `${at}.id: A name made of letters, digits, "_", "-" and "." is needed`))
    else if (tagIds.has(t.id)) errors.push(L(`${at}.id: "${t.id}" iki kez yazılmış`, `${at}.id: "${t.id}" is written twice`))
    else tagIds.add(t.id)
    if (!sourceIds.has(t?.source)) errors.push(L(`${at}.source: "${t?.source ?? ''}" adında bir kaynak yok`, `${at}.source: There is no source named "${t?.source ?? ''}"`))
    else if (PLANT_SOURCES.includes(sourceTypes.get(t.source))) errors.push(L(`${at}.source: "${t.source}" etiket etiket okunmaz; bu kaynağın etiketi olmaz`, `${at}.source: "${t.source}" is not read tag by tag; this source has no tags`))
    if (sourceTypes.get(t?.source) === 'opcua') {
      // only the form is checked here; a node the server does not have is said by the source
      if (!t?.nodeId || typeof t.nodeId !== 'string' || !NODE_ID_RE.test(t.nodeId)) errors.push(L(`${at}.nodeId: Düğüm kimliği gerekli, örneğin "ns=2;s=Hat1.Sayac" ya da "ns=3;i=1001"`, `${at}.nodeId: A node id is needed, for example "ns=2;s=Line1.Count" or "ns=3;i=1001"`))
      if (t?.topic !== undefined) errors.push(L(`${at}.topic: OPC UA kaynağında konu yoktur; "nodeId" kullanın`, `${at}.topic: An OPC UA source has no topic; use "nodeId"`))
    } else if (sourceTypes.get(t?.source) === 'mqtt') {
      if (!t?.topic || typeof t.topic !== 'string') errors.push(L(`${at}.topic: Konu gerekli`, `${at}.topic: A topic is needed`))
      // One tag = one value: a wildcard topic carries many.
      else if (/[+#]/.test(t.topic)) errors.push(L(`${at}.topic: "+" ve "#" kullanılamaz; her etiket tek bir konuyu okur`, `${at}.topic: "+" and "#" cannot be used; each tag reads one topic`))
      // spBv1.0/…: a Sparkplug B metric. The topic names the node or device, the field the metric.
      else if (isSparkplugTopic(t.topic)) {
        if (!placeOf(t.topic)) errors.push(L(`${at}.topic: Sparkplug B konusu "spBv1.0/<grup>/NDATA/<düğüm>" ya da "spBv1.0/<grup>/DDATA/<düğüm>/<cihaz>" biçiminde olmalı`, `${at}.topic: A Sparkplug B topic must have the form "spBv1.0/<group>/NDATA/<node>" or "spBv1.0/<group>/DDATA/<node>/<device>"`))
        if (!t.field || typeof t.field !== 'string') errors.push(L(`${at}.field: Sparkplug B konusunda metriğin adı gerekli`, `${at}.field: With a Sparkplug B topic the name of the metric is needed`))
      }
      if (t?.nodeId !== undefined) errors.push(L(`${at}.nodeId: MQTT kaynağında düğüm yoktur; "topic" kullanın`, `${at}.nodeId: An MQTT source has no node; use "topic"`))
    } else if (sourceTypes.get(t?.source) === 'http') {
      for (const k of ['topic', 'nodeId', 'address', 'column', 'row']) if (t?.[k] !== undefined && t[k] !== '') errors.push(L(`${at}.${k}: HTTP kaynağında kullanılmaz; "path" ve "field" yazın`, `${at}.${k}: Not used with an HTTP source; write "path" and "field"`))
      if (t?.path !== undefined && (typeof t.path !== 'string' || /\s/.test(t.path.trim()))) errors.push(L(`${at}.path: Kaynağın adresinden sonra gelen yol olmalı, örneğin "/makineler/1" (boşluksuz)`, `${at}.path: Must be the path that follows the address of the source, for example "/machines/1" (no spaces)`))
      else if (sourceById.get(t.source)?.url && tagUrl(sourceById.get(t.source), {}) !== null && tagUrl(sourceById.get(t.source), t) === null) errors.push(L(`${at}.path: Kaynağın adresiyle birleşmiyor. Adresinde "?" olan bir kaynağın etiketleri yol almaz; yol başka bir sunucuyu da gösteremez.`, `${at}.path: Does not join the address of the source. The tags of a source whose address holds "?" take no path, and a path cannot point at another server.`))
      if (t?.field !== undefined && typeof t.field !== 'string') errors.push(L(`${at}.field: Yanıtın içindeki alanın adı olmalı`, `${at}.field: Must be the name of a field inside the answer`))
    } else if (ROW_SOURCES.includes(sourceTypes.get(t?.source))) {
      const src = sourceById.get(t.source), isFile = src?.type === 'file'
      const named = !isFile || src?.header !== false
      for (const k of ['topic', 'nodeId', 'address', 'path', 'field']) if (t?.[k] !== undefined && t[k] !== '') errors.push(L(`${at}.${k}: Bu kaynak türünde kullanılmaz; "column" yazın`, `${at}.${k}: Not used with this source type; write "column"`))
      if (isFile ? !isColumn(t?.column, named) : !isName(t?.column)) errors.push(`${at}.column: ${isFile ? columnNeeds(named) : L('Sütunun adı gerekli', 'The name of the column is needed')}`)
      const keyed = src?.keyColumn !== undefined && src.keyColumn !== ''
      const hasRow = t?.row !== undefined && t.row !== ''
      if (keyed && !(hasRow && (typeof t.row === 'string' || typeof t.row === 'number'))) errors.push(L(`${at}.row: Satırı seçen değer gerekli ("${src.keyColumn}" sütununda aranır)`, `${at}.row: The value that names the row is needed (looked for in column "${src.keyColumn}")`))
      if (!keyed && hasRow) errors.push(L(`${at}.row: Kaynağın satır seçen sütunu (keyColumn) yok; etiket son satırdan okunur`, `${at}.row: The source has no column that names the row (keyColumn); the tag is read from the last row`))
    } else if (POLLED_SOURCES.includes(sourceTypes.get(t?.source))) {
      const kind = sourceTypes.get(t.source)
      for (const k of ['topic', 'nodeId', 'field']) if (t?.[k] !== undefined && t[k] !== '') errors.push(L(`${at}.${k}: Bu kaynak türünde kullanılmaz; "address" yazın`, `${at}.${k}: Not used with this source type; write "address"`))
      if (kind === 's7') {
        // only the form is checked here; an address the controller does not have is said by the source
        if (!isS7Address(t?.address)) errors.push(L(`${at}.address: Bir S7 adresi gerekli, örneğin "DB1,INT0", "DB1,X14.0", "DB10,S20.30", "MW10" ya da "I0.1" (büyük harfle, tek değer)`, `${at}.address: An S7 address is needed, for example "DB1,INT0", "DB1,X14.0", "DB10,S20.30", "MW10" or "I0.1" (in capitals, one value)`))
        for (const k of ['table', 'dataType', 'wordOrder', 'bit', 'scale', 'unitId']) if (t?.[k] !== undefined) errors.push(L(`${at}.${k}: S7 kaynağında kullanılmaz; tür adresin içindedir`, `${at}.${k}: Not used with an S7 source; the type is inside the address`))
      } else {
        const table = TABLES[t?.table]
        const base = sourceById.get(t.source)?.addressBase === 1 ? 1 : 0
        if (!table) errors.push(L(`${at}.table: "coil", "discrete", "holding" ya da "input" olmalı`, `${at}.table: Must be "coil", "discrete", "holding" or "input"`))
        const type = t?.dataType ?? 'uint16'
        const places = table && !table.bits ? (DATA_TYPES[type] ?? 1) : 1
        if (!Number.isInteger(t?.address) || t.address < base || t.address + places - 1 > 65535 + base) errors.push(L(`${at}.address: ${base} ile ${65535 + base} arasında bir tam sayı gerekli (tablonun içindeki sıra; 40001 biçimi değil)`, `${at}.address: A whole number between ${base} and ${65535 + base} is needed (the place inside the table; not the 40001 form)`))
        // 40001, 30001…: the table written into the number. Here the table is its own setting.
        else if (table && !table.bits && t.address >= 30001 && t.address <= 49999) warnings.push(L(`${at} (${t.id}): Adres ${t.address} tablo numarasıyla yazılmış gibi görünüyor. Buradaki adres tablonun içindeki sıradır: 40001 için ${base}, 40010 için ${9 + base} yazılır.`, `${at} (${t.id}): Address ${t.address} looks as if it is written with the table number. The address here is the place inside the table: 40001 is written ${base}, 40010 is written ${9 + base}.`))
        if (table?.bits) {
          for (const k of ['dataType', 'wordOrder', 'bit', 'scale']) if (t?.[k] !== undefined) errors.push(L(`${at}.${k}: "coil" ve "discrete" tablolarında kullanılmaz; değer açık ya da kapalıdır`, `${at}.${k}: Not used with the "coil" and "discrete" tables; the value is on or off`))
        } else if (table) {
          if (!DATA_TYPES[type]) errors.push(L(`${at}.dataType: ${Object.keys(DATA_TYPES).map(d => `"${d}"`).join(', ')} değerlerinden biri olmalı`, `${at}.dataType: One of ${Object.keys(DATA_TYPES).map(d => `"${d}"`).join(', ')} is needed`))
          if (t.wordOrder !== undefined && !WORD_ORDERS.includes(t.wordOrder)) errors.push(L(`${at}.wordOrder: "big" ya da "little" olmalı`, `${at}.wordOrder: Must be "big" or "little"`))
          if (type === 'bit' ? !(Number.isInteger(t.bit ?? 0) && (t.bit ?? 0) >= 0 && (t.bit ?? 0) <= 15) : t.bit !== undefined) errors.push(L(`${at}.bit: Yalnız "bit" veri türünde, 0 ile 15 arasında bir tam sayı`, `${at}.bit: Only with the "bit" data type, a whole number between 0 and 15`))
          if (t.scale !== undefined && (typeof t.scale !== 'number' || !Number.isFinite(t.scale) || t.scale === 0 || type === 'bit')) errors.push(L(`${at}.scale: Sıfırdan farklı bir sayı olmalı (okunan değer bununla çarpılır); "bit" türünde kullanılmaz`, `${at}.scale: Must be a number other than zero (the value read is multiplied by it); not used with the "bit" type`))
        }
        if (t?.unitId !== undefined && (!Number.isInteger(t.unitId) || t.unitId < 0 || t.unitId > 255)) errors.push(L(`${at}.unitId: 0 ile 255 arasında bir tam sayı olmalı`, `${at}.unitId: Must be a whole number between 0 and 255`))
      }
    }
  }

  // ── OnoTwin server output ──
  const o = cfg.ono ?? {}
  const ono = {
    enabled: o.enabled === true,
    url: String(o.url ?? '').replace(/\/+$/, ''),
    token: o.token ?? '',
    factoryId: o.factoryId ?? '',
    intervalMs: o.intervalMs ?? 60000,
    machines: [],
  }
  if (ono.enabled) {
    if (!/^https?:\/\//.test(ono.url)) errors.push(L('ono.url: http:// ya da https:// ile başlayan sunucu adresi gerekli', 'ono.url: A server address starting with http:// or https:// is needed'))
    if (!ono.token) errors.push(L('ono.token: Connect anahtarı gerekli', 'ono.token: The Connect key is needed'))
    if (!ono.factoryId) errors.push(L('ono.factoryId: Fabrika kimliği gerekli', 'ono.factoryId: The factory id is needed'))
    if (!Number.isInteger(ono.intervalMs) || ono.intervalMs < 30000 || ono.intervalMs > 300000) errors.push(L('ono.intervalMs: 30000 ile 300000 arasında olmalı (30 sn ile 5 dk)', 'ono.intervalMs: Must be between 30000 and 300000 (30 s to 5 min)'))
    const machines = Array.isArray(o.machines) ? o.machines : []
    if (!machines.length && !hasPlantSource) errors.push(L('ono.machines: En az bir makine gerekli', 'ono.machines: At least one machine is needed'))
    const machineIds = new Set()
    for (const [i, m] of machines.entries()) {
      const at = `ono.machines[${i}]`
      if (!m?.id || typeof m.id !== 'string') { errors.push(L(`${at}.id: Makine kimliği gerekli`, `${at}.id: A machine id is needed`)); continue }
      if (machineIds.has(m.id)) { errors.push(L(`${at}.id: "${m.id}" iki kez yazılmış`, `${at}.id: "${m.id}" is written twice`)); continue }
      machineIds.add(m.id)
      const fields = m.fields && typeof m.fields === 'object' ? m.fields : {}
      for (const [name, spec] of Object.entries(fields)) {
        const fat = `${at}.fields.${name}`
        if (!ROW_FIELDS[name]) { errors.push(L(`${fat}: Bilinmeyen alan`, `${fat}: Unknown field`)); continue }
        const hasTag = spec && typeof spec === 'object' && 'tag' in spec
        const hasValue = spec && typeof spec === 'object' && 'value' in spec
        if (hasTag === hasValue) { errors.push(L(`${fat}: Ya "tag" ya da "value" verilmeli`, `${fat}: Either "tag" or "value" must be given`)); continue }
        if (hasTag && !tagIds.has(spec.tag)) errors.push(L(`${fat}.tag: "${spec.tag}" adında bir etiket yok`, `${fat}.tag: There is no tag named "${spec.tag}"`))
        // A fixed status, counter or run start would be an invented reading.
        if (hasValue && NO_CONSTANT.has(name)) errors.push(L(`${fat}: Bu alan sabit değer alamaz, bir etiketten okunmalı`, `${fat}: This field cannot take a fixed value; it must be read from a tag`))
        // A status with no "map" key sends the source's value as it is (the plant's own status
        // words say what it means). A map that is there must hold something: an empty one would
        // send no row at all.
        if (name === 'status' && hasTag && spec.map === undefined) {
          // nothing to check
        } else if (name === 'status' && hasTag && (!spec.map || typeof spec.map !== 'object' || Array.isArray(spec.map) || !Object.keys(spec.map).length)) {
          errors.push(L(`${fat}.map: Eşleme boş. Kaynağın durum değerlerini OnoTwin durum metnine çevirin ya da durum olduğu gibi gönderilsin diye "map" alanını kaldırın`, `${fat}.map: The map is empty. Translate the status values of the source into OnoTwin status texts, or remove "map" so the status is sent as it is`))
        } else if (name === 'status' && hasTag) {
          // an empty status text would be sent on as a machine with no state
          for (const [from, to] of Object.entries(spec.map)) if (typeof to !== 'string' || !to.trim()) errors.push(L(`${fat}.map: "${from}" değerinin karşılığı boş`, `${fat}.map: The text for "${from}" is empty`))
        }
      }
      const missing = REQUIRED_FIELDS.filter(f => !fields[f])
      if (missing.length) warnings.push(L(`${at} (${m.id}): ${missing.join(', ')} eşlenmemiş; bu makine OnoTwin sunucusuna gönderilmeyecek`, `${at} (${m.id}): ${missing.join(', ')} not mapped; this machine will not be sent to the OnoTwin server`))
      ono.machines.push({ id: m.id, sectionId: m.sectionId ?? null, sectionLabel: m.sectionLabel ?? null, fields, missing })
    }
  }

  if (!local.enabled && !api.enabled && !publish.enabled && !database.enabled && !ono.enabled) errors.push(L('local, api, publish, database ve ono çıkışlarının beşi de kapalı: Veri hiçbir yere gitmez', 'All five outputs, local, api, publish, database and ono, are off: The data goes nowhere'))
  if (hasPlantSource && !ono.enabled) errors.push(L('sources: "mes-soap" ve "energy-rest" kaynakları yalnız OnoTwin sunucusuna gönderir; ono.enabled açık olmalı', 'sources: "mes-soap" and "energy-rest" sources send to the OnoTwin server only; ono.enabled must be on'))

  // ── the settings in the app (collector-config): the key the company made in OnoTwin Studio ──
  const a = cfg.app ?? null
  let app = null
  if (a) {
    // The first collector ran on with its own settings when this was wrong; so does this one for
    // its file. In a new file a wrong key is a mistake to fix before starting.
    const wrong = msg => (first ? warnings.push(L(`${msg}; uygulamadaki ayarlar okunmayacak`, `${msg}; the settings in the app will not be read`)) : errors.push(msg))
    // plain http only to the plant's own server on this computer, which also takes the collector's own token
    if (!/^(https:\/\/|http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/)/.test(String(a.url ?? ''))) wrong(L('app.url: https:// ile başlayan adres gerekli', 'app.url: An address starting with https:// is needed'))
    else if (!sourceOk(a)) wrong(L('app.key: "ock_" ile başlayan Connect anahtarı gerekli', 'app.key: A Connect key starting with "ock_" is needed'))
    else app = { url: a.url, key: a.key, ...(a.factoryId ? { factoryId: a.factoryId } : {}), ...(a.timeoutMs ? { timeoutMs: a.timeoutMs } : {}) }
  }

  // ── what goes to the server beside the tag machines: the MES round, the energy round, the
  //    settings and the heartbeat (plant.mjs) ──
  let plant = null
  if (ono.enabled) {
    const m = mesSources[0], e = energySources[0]
    plant = {
      url: ono.url, token: ono.token, factoryId: ono.factoryId, intervalMs: ono.intervalMs,
      mes: m ? {
        soap: { host: m.host, port: m.port, path: m.path, action: m.action, ns: m.ns, param: m.param, ...(m.operation ? { operation: m.operation } : {}) },
        intervalMs: m.intervalMs ?? 60000, machineDelayMs: m.machineDelayMs ?? 300, timeoutMs: m.timeoutMs ?? 8000,
        machines: Array.isArray(m.machines) ? m.machines : [],
      } : null,
      // the energy source's own settings, as the first collector's energy block; its tag list
      // comes from the app when a key is given (its own tagSource, else app)
      energy: e ? { ...e, tagSource: 'tagSource' in e ? e.tagSource : (app ?? undefined) } : null,
      configSource: app,
    }
  }

  return { config: { sources, tagSources: sources.filter(s => TAG_SOURCES.includes(s?.type)), tags, local, api, publish, database, ono, plant }, errors, warnings }
}

/**
 * The first collector's config.json (soap, api, factoryId, poll, machines, its energy block,
 * configSource), as this collector's. So a plant that ran it changes nothing in its file: the
 * addresses, the user name, the password, the server token and the key stay where they are.
 * Returns null for any other config.
 */
export function fromFirstCollector(raw) {
  if (!raw || typeof raw !== 'object' || raw.sources !== undefined || !raw.soap || !raw.api) return null
  const poll = raw.poll || { intervalMs: 60000, machineDelayMs: 300 }
  const sources = [{ id: 'mes', type: 'mes-soap', ...raw.soap, intervalMs: poll.intervalMs, machineDelayMs: poll.machineDelayMs, machines: raw.machines }]
  // its tag list came from the app only with its own tagSource, never with configSource's key
  if (raw.powerhud) sources.push({ id: 'energy', type: 'energy-rest', ...raw.powerhud, tagSource: raw.powerhud.tagSource ?? null })
  return {
    sources,
    tags: [],
    local: { enabled: false },   // the first collector opened no port; neither does this one for it
    ono: { enabled: true, url: raw.api.url, token: raw.api.token, factoryId: raw.factoryId, machines: [] },
    // the first collector read its settings with configSource, else with the energy tag list's key
    ...(raw.configSource || raw.powerhud?.tagSource ? { app: raw.configSource || raw.powerhud.tagSource } : {}),
  }
}

/**
 * One source and one tag of it, checked as they would be in a whole file: for the page's trial
 * read, before anything is saved. Returns the error texts without their "sources[0]." place.
 */
/**
 * One source checked as it would be in a whole file, for the page's connection test. Returns the
 * error texts without their place: they are shown on the source's own card.
 */
export function checkSource(source) {
  const { errors } = checkConfig({ sources: [{ ...source, id: 'x' }], tags: [], local: { enabled: true } })
  return errors.filter(e => e.startsWith('sources[0]')).map(e => e.replace(/^sources\[0\](\.[A-Za-z]+)?: /, ''))
}

export function checkSourceAndTag(source, tag) {
  const { errors } = checkConfig({ sources: [{ ...source, id: 'x' }], tags: [{ ...tag, id: 'x', source: 'x' }], local: { enabled: true } })
  return errors.map(e => e.replace(/^(sources|tags)\[0\]\.?/, ''))
}
