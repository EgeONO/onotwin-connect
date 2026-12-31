// An HTTP source: asks an address on a clock and takes values out of what it answers (JSON, a
// bare number or text). It only reads: every request is a GET, with no body. A redirect is not
// followed, so a user name, password or key never goes to a server other than the one written.
// No package (node:http, node:https).
import http from 'node:http'
import https from 'node:https'
import { L } from './lang.mjs'
import { parsePayload, pickField } from './pick.mjs'
import { startPollLoop, withDefaults } from './pollLoop.mjs'

export const HTTP_DEFAULTS = { pollMs: 5000, timeoutMs: 8000 }
export const HTTP_POLL_MS = [500, 3600000], HTTP_TIMEOUT_MS = [500, 30000]
const MAX_BYTES = 2 * 1024 * 1024
const REFUSED_WAIT_MS = 60000
// a header the collector or Node writes itself is not a place for a key
const OWN_HEADERS = new Set(['host', 'accept', 'connection', 'content-length', 'content-type', 'transfer-encoding', 'user-agent', 'cookie'])
export const isHeaderName = v => typeof v === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(v) && !OWN_HEADERS.has(v.toLowerCase())

/**
 * The address a tag is read from: the source's address, then the tag's path ("/machines/1",
 * "status?line=2"). Null when the two do not make an address on the source's own server.
 */
export function tagUrl(source, tag) {
  const base = String(source?.url ?? '')
  const path = String(tag?.path ?? '').trim()
  // a source address that already asks something (?…) is read as it is: a path cannot follow it
  if (path && /[?#]/.test(base)) return null
  const full = path ? base.replace(/\/+$/, '') + (/^[/?]/.test(path) ? path : `/${path}`) : base
  try {
    const u = new URL(full), b = new URL(base)
    if (!/^https?:$/.test(b.protocol) || u.origin !== b.origin || u.username || u.password || b.username || b.password) return null
    u.hash = ''
    return u.href
  } catch { return null }
}

/** What goes with every request: who asks, and the user name and password or the key when given. */
export function requestHeaders(source) {
  const h = { Accept: 'application/json, text/plain;q=0.8, */*;q=0.5', 'User-Agent': 'OnoTwin-Collector' }
  if (source.username) h.Authorization = `Basic ${Buffer.from(`${source.username}:${source.password ?? ''}`).toString('base64')}`
  if (source.token) { if (source.tokenHeader) h[source.tokenHeader] = source.token; else h.Authorization = `Bearer ${source.token}` }
  return h
}

const CERT_CODES = new Set(['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID'])

/**
 * One GET. Resolves with the body as a value (parsePayload); rejects with an error a person can
 * read. onRequest gets the request so the caller can cut it short.
 */
export function httpGet(url, { headers = {}, timeoutMs = HTTP_DEFAULTS.timeoutMs, allowSelfSigned = false, onRequest = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const secure = u.protocol === 'https:'
    let timer = null
    const fail = e => {
      clearTimeout(timer)
      reject(CERT_CODES.has(e?.code)
        ? new Error(L(`sunucunun sertifikası doğrulanamadı (${e.code}); cihaz sertifikasını kendisi imzalıyorsa kaynağın ayarından buna izin verin`, `the certificate of the server could not be checked (${e.code}); if the device signs its own certificate, allow that in the settings of the source`))
        : e)
    }
    const req = (secure ? https : http).request(u, { method: 'GET', headers, agent: false, ...(secure && allowSelfSigned ? { rejectUnauthorized: false } : {}) }, res => {
      const chunks = []
      let size = 0
      res.on('data', d => {
        size += d.length
        if (size > MAX_BYTES) { req.destroy(new Error(L(`yanıt çok büyük (${MAX_BYTES / 1024 / 1024} MB sınırını aşıyor)`, `the answer is too large (over the ${MAX_BYTES / 1024 / 1024} MB limit)`))); return }
        chunks.push(d)
      })
      res.on('error', fail)
      res.on('end', () => {
        clearTimeout(timer)
        const status = res.statusCode ?? 0
        if (status >= 300 && status < 400) return reject(new Error(L(`sunucu başka bir adrese yönlendiriyor (HTTP ${status}); yönlendirme izlenmez, kaynağın adresini son adresle yazın`, `the server redirects to another address (HTTP ${status}); a redirect is not followed, write the final address as the address of the source`)))
        if (status < 200 || status >= 300) return reject(new Error(`HTTP ${status}`))
        resolve(parsePayload(Buffer.concat(chunks)))
      })
    })
    // one limit for the whole answer: a server that sends a byte now and then does not hold the round
    timer = setTimeout(() => req.destroy(Object.assign(new Error(L(`${timeoutMs / 1000} saniyede yanıt gelmedi`, `no answer in ${timeoutMs / 1000} seconds`)), { code: 'ETIMEDOUT' })), timeoutMs)
    req.on('error', fail)
    onRequest(req)
    req.end()
  })
}

/** A value short enough to show beside a tag on the page. */
export function shortValue(value, max = 240) {
  const text = typeof value === 'object' && value !== null ? JSON.stringify(value) : null
  if (text !== null) return text.length > max ? `${text.slice(0, max)}…` : value
  return typeof value === 'string' && value.length > max ? `${value.slice(0, max)}…` : value
}

export function startHttpSource({ source, tags, onReading, onDrop, onState, log, say, retryMs, refreshMs }) {
  const cfg = withDefaults(HTTP_DEFAULTS, source)
  const headers = requestHeaders(cfg)
  // one request an address a round, however many tags read from it
  const byUrl = new Map()
  const lost = []
  for (const t of tags) {
    const url = tagUrl(cfg, t)
    if (!url) { lost.push(t); continue }
    if (!byUrl.has(url)) byUrl.set(url, [])
    byUrl.get(url).push(t)
  }
  const where = t => (t.path ? String(t.path) : new URL(cfg.url).pathname)
  let inFlight = null

  async function read(_link, io) {
    let first = null
    for (const t of lost) io.bad(t, L(`"${t.path}" kaynağın adresiyle birleşmiyor`, `"${t.path}" does not join the address of the source`))
    for (const [url, list] of byUrl) {
      if (io.stopping()) return null
      let data
      try {
        data = await httpGet(url, { headers, timeoutMs: cfg.timeoutMs, allowSelfSigned: cfg.allowSelfSigned === true, onRequest: r => { inFlight = r } })
      } catch (e) {
        if (io.stopping()) return null
        for (const t of list) io.bad(t, L(`${where(t)} okunamadı (${e.message})`, `${where(t)} could not be read (${e.message})`))
        // a refused user name or key is not sent again every few seconds
        if (/^HTTP 40[13]$/.test(e.message)) io.slow(REFUSED_WAIT_MS)
        first ??= e.message
        continue
      } finally { inFlight = null }
      for (const t of list) {
        const value = pickField(data, t.field)
        if (value === undefined) io.bad(t, L(`"${t.field}" alanı yanıtta yok (${where(t)})`, `field "${t.field}" is not in the answer (${where(t)})`))
        else io.good(t, value)
      }
    }
    return first
  }

  return startPollLoop({
    source, tags, pollMs: cfg.pollMs, read, abort: () => inFlight?.destroy(),
    onReading, onDrop, onState, log, say, ...(retryMs ? { retryMs } : {}), ...(refreshMs ? { refreshMs } : {}),
  })
}
