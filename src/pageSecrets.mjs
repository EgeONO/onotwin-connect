// Passwords, the collector key and the server token never go to the page. Where config.json
// holds one, the page gets a marker ({ "$keep": true }) and sends the marker back to mean "leave
// it as it is". A marker is honoured only while the place the secret is sent to has not changed:
// otherwise a changed address would be handed a password that was never typed for it.
// No dependencies.

import { L } from './lang.mjs'
export const KEEP = '$keep'
export const isKeep = v => !!v && typeof v === 'object' && v[KEEP] === true
const MASK = '***'

/** An address with its password masked (mqtt://user:***@host); null when it carries none. */
export function maskUrl(url) {
  if (typeof url !== 'string') return null
  const m = /^([a-z][a-z0-9+.-]*:\/\/[^/@:]*):([^@/]*)@(.*)$/i.exec(url)
  return m && m[2] ? `${m[1]}:${MASK}@${m[3]}` : null
}

/**
 * Where a source's password is sent: its address, or for a source written with a host its host,
 * port, database and user name. A saved password is kept only while this stays the same.
 */
function sentTo(s) {
  if (typeof s.url === 'string' && s.url !== '') return maskUrl(s.url) ?? s.url
  return s.host === undefined ? '' : `${s.host}:${s.port ?? ''}/${s.database ?? ''} ${s.username ?? ''}`
}

/** Every place a config holds a secret: { key, label, dest, holder, prop }. */
function slots(cfg) {
  const out = []
  const add = (key, label, dest, holder, prop) => { if (holder && typeof holder === 'object') out.push({ key, label, dest: String(dest ?? ''), holder, prop }) }
  for (const s of Array.isArray(cfg?.sources) ? cfg.sources : []) {
    if (!s || typeof s !== 'object' || typeof s.id !== 'string') continue
    add(`source:${s.id}:password`, L(`${s.id}: Şifre`, `${s.id}: Password`), sentTo(s), s, 'password')
    // an HTTP source's key: it goes where the password would
    if (s.type === 'http') add(`source:${s.id}:token`, L(`${s.id}: Anahtar`, `${s.id}: Key`), `${sentTo(s)} ${s.tokenHeader ?? ''}`, s, 'token')
    if (s.auth) add(`source:${s.id}:auth.password`, L(`${s.id}: Oturum şifresi`, `${s.id}: Sign-in password`), s.auth.tokenUrl, s.auth, 'password')
    if (s.tagSource) add(`source:${s.id}:tagSource.key`, L(`${s.id}: Etiket listesi anahtarı`, `${s.id}: Tag list key`), s.tagSource.url, s.tagSource, 'key')
  }
  if (cfg?.local) add('local:password', L('Yerleşik sunucu: Şifre', 'Built-in server: Password'), '', cfg.local, 'password')
  if (cfg?.api) add('api:key', L('HTTP API: Anahtar', 'HTTP API: Key'), '', cfg.api, 'key')
  // sent to the address written beside it, under the user name beside it
  if (cfg?.publish) add('publish:password', L('Dış MQTT sunucusu: Şifre', 'Outside MQTT server: Password'), `${String(cfg.publish.url ?? '').trim()} ${cfg.publish.username ?? ''}`, cfg.publish, 'password')
  if (cfg?.database) add('database:password', L('Veritabanı çıkışı: Şifre', 'Database output: Password'), `${String(cfg.database.host ?? '').trim()}:${cfg.database.port ?? ''} ${cfg.database.username ?? ''}`, cfg.database, 'password')
  if (cfg?.ono) add('ono:token', L('OnoTwin sunucusu: Anahtar', 'OnoTwin server: Key'), String(cfg.ono.url ?? '').replace(/\/+$/, ''), cfg.ono, 'token')
  if (cfg?.app) add('app:key', L('Uygulamadaki ayarlar: Anahtar', 'Settings in the app: Key'), cfg.app.url, cfg.app, 'key')
  return out
}

/** A copy of the config with every secret replaced by the marker and address passwords masked. */
export function redact(raw) {
  const copy = structuredClone(raw ?? {})
  for (const sl of slots(copy)) {
    const v = sl.holder[sl.prop]
    if (typeof v === 'string' && v) sl.holder[sl.prop] = { [KEEP]: true }
  }
  for (const s of Array.isArray(copy.sources) ? copy.sources : []) {
    const masked = maskUrl(s?.url)
    if (masked) s.url = masked
  }
  return copy
}

/**
 * What the page sent, with every marker replaced by the saved secret.
 * Returns { config, errors }: a marker with nothing saved behind it, or whose address changed,
 * is an error and nothing is filled in for it.
 */
export function restore(candidate, current) {
  const errors = []
  const config = structuredClone(candidate ?? {})
  const saved = new Map(slots(current ?? {}).map(sl => [sl.key, sl]))
  const savedSources = new Map((Array.isArray(current?.sources) ? current.sources : []).filter(s => s && typeof s.id === 'string').map(s => [s.id, s]))

  // an address whose password is still masked: only the saved address, unchanged, fits it
  for (const s of Array.isArray(config.sources) ? config.sources : []) {
    if (typeof s?.url !== 'string' || !s.url.includes(`:${MASK}@`)) continue
    const was = savedSources.get(s.id)
    if (was && maskUrl(was.url) === s.url) s.url = was.url
    else errors.push(L(`${s.id ?? 'kaynak'}: Adres değişti; adresteki şifreyi yeniden yazın`, `${s.id ?? 'source'}: The address changed; type the password in the address again`))
  }
  for (const sl of slots(config)) {
    if (!isKeep(sl.holder[sl.prop])) continue
    const was = saved.get(sl.key)
    const value = was ? was.holder[was.prop] : null
    if (typeof value !== 'string' || !value) { errors.push(L(`${sl.label}: Kayıtlı bir değer yok; yeniden girin`, `${sl.label}: No saved value; enter it again`)); delete sl.holder[sl.prop]; continue }
    if (was.dest !== sl.dest) { errors.push(L(`${sl.label}: Gönderildiği adres değişti; güvenlik için yeniden girin`, `${sl.label}: The address it is sent to changed; enter it again to be safe`)); delete sl.holder[sl.prop]; continue }
    sl.holder[sl.prop] = value
  }
  // a marker anywhere else is not a setting
  const stray = (v, path) => {
    if (isKeep(v)) { errors.push(L(`${path}: Burada saklı bir değer olamaz`, `${path}: A saved value cannot be here`)); return }
    if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) stray(x, path ? `${path}.${k}` : k)
  }
  stray(config, '')
  return { config, errors }
}

/** For a file given to someone else: every secret emptied, address passwords masked. */
export function withoutSecrets(raw) {
  const copy = redact(raw)
  for (const sl of slots(copy)) if (isKeep(sl.holder[sl.prop])) sl.holder[sl.prop] = ''
  return copy
}
