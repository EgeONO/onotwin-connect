// The values over HTTP: the collector's second local output, for a program that asks instead of
// subscribing. Read-only, GET only:
//
//   GET /values            { "values": [ { "tag": "pres1.sayac", "value": 1234, "at": "<ISO time>" }, … ] }
//   GET /values/<tag id>   { "tag": "pres1.sayac", "value": 1234, "at": "<ISO time>" }
//
// A tag that has no reading (not read yet, or its source dropped) answers "value": null and
// "at": null; a tag that is not in the settings answers 404. Nothing else is said: no address of
// a source, no setting.
//
// On this computer only unless config.api.host says otherwise, and then only with a key
// (checked in config.mjs). A key, when one is set, is asked of every caller. It comes in a header
// ("Authorization: Bearer <key>" or "X-API-Key: <key>"), never in the address, where logs keep it.
// While it listens on this computer alone a request must name this address in its Host header
// (another site's name pointed at 127.0.0.1 is refused), and no cross-origin header is ever
// sent: a page of another site cannot read the values through the person's browser.
// No dependencies (node:http).
import { L } from './lang.mjs'
import http from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { isLoopback } from './config.mjs'
import { isTaken } from './pagePort.mjs'

const HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Content-Type': 'application/json; charset=utf-8',
}

const same = (a, b) => {
  const x = Buffer.from(String(a ?? '')), y = Buffer.from(String(b ?? ''))
  return x.length === y.length && timingSafeEqual(x, y)
}

/** The key a request carries, from either header. */
function keyOf(req) {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(String(req.headers.authorization ?? ''))
  return m ? m[1] : String(req.headers['x-api-key'] ?? '')
}

/**
 * @param {object} o
 * @param {{ host: string, port: number, key: string | null }} o.api   config.api (0 picks a free port: tests)
 * @param {string[]} o.tagIds   every tag in the settings, in their order
 * @param {Map<string, { value: any, at: string }>} o.latest   read at each request, never copied
 * @param {string} o.version
 * @param {(ctx: string, msg: string) => void} [o.log]
 * @returns {Promise<{ port: number, stop: () => Promise<void> }>}
 */
export async function startValuesApi({ api, tagIds, latest, version, log = () => {} }) {
  const known = new Set(tagIds)
  const local = isLoopback(api.host)
  let hosts = new Set()
  let refusedAt = 0   // a wrong key is written to the log at most once a minute

  const send = (res, code, body, extra = {}) => {
    res.writeHead(code, { ...HEADERS, ...extra })
    res.end(JSON.stringify(body))
  }
  const one = id => { const r = latest.get(id); return { tag: id, value: r ? r.value ?? null : null, at: r ? r.at : null } }

  const server = http.createServer((req, res) => {
    try {
      if (local && !hosts.has(String(req.headers.host ?? '').toLowerCase())) return send(res, 403, { error: L('Yasak', 'Forbidden') })
      if (api.key && !same(keyOf(req), api.key)) {
        if (Date.now() - refusedAt > 60000) { refusedAt = Date.now(); log('API', L(`istek reddedildi: ${req.socket.remoteAddress ?? ''} (anahtar yok ya da yanlış)`, `request refused: ${req.socket.remoteAddress ?? ''} (no key or a wrong one)`)) }
        return send(res, 401, { error: L('Anahtar gerekli', 'A key is needed') }, { 'WWW-Authenticate': 'Bearer' })
      }
      if (req.method !== 'GET') return send(res, 405, { error: L('Yalnız GET desteklenir', 'Only GET is supported') }, { Allow: 'GET' })
      const path = new URL(req.url, 'http://x').pathname.replace(/\/+$/, '') || '/'
      if (path === '/') return send(res, 200, { name: 'OnoTwin Connect', version, values: '/values', value: '/values/<tag>' })
      if (path === '/values') return send(res, 200, { values: tagIds.map(one) })
      if (path.startsWith('/values/')) {
        let id = null
        try { id = decodeURIComponent(path.slice('/values/'.length)) } catch { /* not an address of a tag */ }
        if (id !== null && known.has(id)) return send(res, 200, one(id))
        return send(res, 404, { error: L('Bu adda bir etiket yok', 'There is no tag with this name') })
      }
      return send(res, 404, { error: L('Yok', 'Not found') })
    } catch (e) {
      if (!res.headersSent) send(res, 500, { error: e.message }); else res.end()
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', e => reject(Object.assign(new Error(isTaken(e)
      ? L(`HTTP API açılamadı: ${api.host}:${api.port} başka bir program tarafından kullanılıyor; Çıkışlar bölümünden başka bir port seçin (api.port)`, `the HTTP API could not open: ${api.host}:${api.port} is used by another program; choose another port under Outputs (api.port)`)
      : L(`HTTP API açılamadı: ${e.message}`, `the HTTP API could not open: ${e.message}`)), { code: e.code })))
    server.listen(api.port, api.host, resolve)
  })
  const port = server.address().port
  hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`])

  return {
    port,
    stop: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(() => resolve()) }),
  }
}
