// The collector's own page: what it reads and sends, and its settings. Served by the collector
// to this computer only.
//
// It shows and changes addresses, passwords and the collector key, so:
//  - it listens on 127.0.0.1 and nowhere else; there is no setting that opens it to the network;
//  - a request must name this address in its Host header (another site's name pointed at
//    127.0.0.1 is refused);
//  - every /api call carries a token made at start and written into the page. Another site
//    cannot read the page, so it cannot have the token; and no cross-origin header is ever sent;
//  - passwords and keys never go to the page (pageSecrets.mjs).
// Anyone signed in to this computer can open it. No dependencies (node:http).
import { L } from './lang.mjs'
import http from 'node:http'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { checkSource, checkSourceAndTag } from './config.mjs'
import { isTaken } from './pagePort.mjs'

const MAX_BODY = 1024 * 1024
// the sources a connection test knows how to reach
const TESTABLE = ['mqtt', 'opcua', 'modbus', 's7', 'http', 'file', 'sql']
const STATIC = { '/app.js': 'text/javascript; charset=utf-8', '/app.css': 'text/css; charset=utf-8' }
const HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
}

const same = (a, b) => {
  const x = Buffer.from(String(a ?? '')), y = Buffer.from(String(b ?? ''))
  return x.length === y.length && timingSafeEqual(x, y)
}

/**
 * @param {object} o
 * @param {object} o.controller   controller.mjs
 * @param {number} o.port         0 picks a free one (tests)
 * @param {string} o.staticDir    the folder of index.html, app.js, app.css
 * @param {() => object[]} o.recentLog
 * @param {{ listenMqtt: Function, browseOpcua: Function }} [o.discover]  loaded on first use when not given
 * @returns {Promise<{ port: number, url: string, token: string, stop: () => Promise<void> }>}
 */
export async function startPage({ controller, port, staticDir, recentLog = () => [], discover = null }) {
  const token = randomBytes(24).toString('base64url')
  let hosts = new Set()
  let looking = false   // one look at a source at a time
  // the language the page opens in: the one chosen, or none yet (the browser's then decides)
  const spoken = () => { const l = controller.language?.(); return l?.chosen ? l.language : '' }

  const send = (res, code, body, type = 'application/json; charset=utf-8') => {
    const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)
    res.writeHead(code, { ...HEADERS, 'Content-Type': type })
    res.end(data)
  }
  const readBody = req => new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', d => {
      size += d.length
      if (size > MAX_BODY) { reject(Object.assign(new Error(L('İstek çok büyük', 'Request too large')), { code: 413 })); req.destroy(); return }
      chunks.push(d)
    })
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}) } catch { reject(Object.assign(new Error(L('İstek JSON değil', 'Request is not JSON')), { code: 400 })) }
    })
    req.on('error', reject)
  })

  async function api(req, res, path) {
    // the token, and nothing that a page of another origin could send
    if (!same(req.headers['x-collector-token'], token)) return send(res, 401, { error: L('Yetkisiz', 'Unauthorized') })
    const origin = req.headers.origin
    if (origin && !hosts.has(origin.replace(/^http:\/\//, ''))) return send(res, 403, { error: L('Yasak', 'Forbidden') })
    const site = req.headers['sec-fetch-site']
    if (site && site !== 'same-origin') return send(res, 403, { error: L('Yasak', 'Forbidden') })

    if (req.method === 'GET') {
      if (path === '/api/state') return send(res, 200, { ...controller.snapshot(), log: recentLog() })
      if (path === '/api/config') return send(res, 200, controller.settings())
      return send(res, 404, { error: L('Yok', 'Not found') })
    }
    if (req.method !== 'POST') return send(res, 405, { error: L('Yöntem desteklenmiyor', 'Method not supported') })
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return send(res, 415, { error: L('JSON gerekli', 'JSON needed') })
    const body = await readBody(req)

    if (path === '/api/check') {
      const { errors, warnings } = controller.check(body.config)
      return send(res, 200, { errors, warnings })
    }
    if (path === '/api/language') {
      const r = controller.chooseLanguage?.(body.language)
      return send(res, r?.ok ? 200 : 400, r?.ok ? r : { error: L('Bilinmeyen dil', 'Unknown language') })
    }
    if (path === '/api/apply') return send(res, 200, await controller.apply(body.config, { replace: body.replace === true }))
    if (path === '/api/preview-row') {
      try { return send(res, 200, controller.previewRow(body.machine)) } catch (e) { return send(res, 200, { problem: e.message }) }
    }
    if (path === '/api/discover/mqtt' || path === '/api/discover/opcua') {
      const { source, errors } = controller.sourceForDiscovery(body.source)
      if (errors.length) return send(res, 200, { error: errors.join(' · ') })
      const kind = path.endsWith('mqtt') ? 'mqtt' : 'opcua'
      if (source?.type !== kind || typeof source.url !== 'string' || !(kind === 'mqtt' ? /^(mqtts?|wss?):\/\//.test(source.url) : /^opc\.tcp:\/\//.test(source.url))) {
        return send(res, 200, { error: L('Kaynağın adresi geçerli değil', 'The source address is not valid') })
      }
      if (looking) return send(res, 200, { error: L('Başka bir arama sürüyor; bitince yeniden deneyin', 'Another look is running; try again when it ends') })
      looking = true
      try {
        const d = discover ?? await import('./pageDiscover.mjs')
        const found = kind === 'mqtt'
          ? await d.listenMqtt(source, { seconds: body.seconds })
          : await d.browseOpcua(source, { nodeId: typeof body.nodeId === 'string' ? body.nodeId : null, dataDir: controller.dataDir })
        return send(res, 200, found)
      } catch (e) {
        return send(res, 200, { error: e.code === 'ERR_MODULE_NOT_FOUND' ? L('Bu kaynak türünün paketi kurulu değil (npm install)', 'The package for this source type is not installed (npm install)') : e.message })
      } finally { looking = false }
    }
    // One connection to one source, with what is on the page (saved or not): says whether the
    // address, the port and the sign-in are right before any tag is picked.
    if (path === '/api/test-source') {
      const { source, errors } = controller.sourceForDiscovery(body.source)
      if (errors.length) return send(res, 200, { error: errors.join(' · ') })
      if (!TESTABLE.includes(source?.type)) return send(res, 200, { error: L('Bu kaynak türü buradan denenmez', 'This source type is not tested from here') })
      const wrong = checkSource(source)
      if (wrong.length) return send(res, 200, { error: wrong.join(' · ') })
      if (looking) return send(res, 200, { error: L('Başka bir arama sürüyor; bitince yeniden deneyin', 'Another look is running; try again when it ends') })
      looking = true
      try {
        const d = discover ?? await import('./pageDiscover.mjs')
        const { detail } = await d.testSource(source, { dataDir: controller.dataDir })
        return send(res, 200, { ok: true, detail })
      } catch (e) {
        return send(res, 200, { error: e.code === 'ERR_MODULE_NOT_FOUND' ? L('Bu kaynak türünün paketi kurulu değil (npm install)', 'The package for this source type is not installed (npm install)') : e.message })
      } finally { looking = false }
    }
    // One read of one tag, with what is on the page (saved or not): the sources that cannot be
    // looked through are tried this way.
    if (path === '/api/try-read') {
      const { source, errors } = controller.sourceForDiscovery(body.source)
      if (errors.length) return send(res, 200, { error: errors.join(' · ') })
      const tag = body.tag && typeof body.tag === 'object' ? body.tag : {}
      const once = { modbus: 'readModbusOnce', s7: 'readS7Once', http: 'readHttpOnce', file: 'readFileOnce', sql: 'readSqlOnce' }[source?.type]
      if (!once) return send(res, 200, { error: L('Bu kaynak türü tek tek denenmez', 'This source type is not tried one tag at a time') })
      // said beside the tag's own row: its address needs no "address:" in front
      const wrong = checkSourceAndTag(source, tag).map(w => w.replace(/^address: /, ''))
      if (wrong.length) return send(res, 200, { error: wrong.join(' · ') })
      if (looking) return send(res, 200, { error: L('Başka bir arama sürüyor; bitince yeniden deneyin', 'Another look is running; try again when it ends') })
      looking = true
      try {
        const d = discover ?? await import('./pageDiscover.mjs')
        return send(res, 200, await d[once](source, tag))
      } catch (e) {
        return send(res, 200, { error: e.code === 'ERR_MODULE_NOT_FOUND' ? L('Bu kaynak türünün paketi kurulu değil (npm install)', 'The package for this source type is not installed (npm install)') : e.message })
      } finally { looking = false }
    }
    return send(res, 404, { error: L('Yok', 'Not found') })
  }

  const server = http.createServer((req, res) => {
    (async () => {
      if (!hosts.has(String(req.headers.host ?? '').toLowerCase())) return send(res, 403, 'Forbidden', 'text/plain; charset=utf-8')
      const path = new URL(req.url, 'http://x').pathname
      if (path.startsWith('/api/')) return api(req, res, path)
      if (req.method !== 'GET') return send(res, 405, 'Method Not Allowed', 'text/plain; charset=utf-8')
      if (path === '/' || path === '/index.html') {
        const html = readFileSync(join(staticDir, 'index.html'), 'utf8').replace('__TOKEN__', token).replace('__LANG__', spoken())
        return send(res, 200, html, 'text/html; charset=utf-8')
      }
      if (STATIC[path]) return send(res, 200, readFileSync(join(staticDir, path.slice(1))), STATIC[path])
      return send(res, 404, 'Not Found', 'text/plain; charset=utf-8')
    })().catch(e => { if (!res.headersSent) send(res, e.code === 413 || e.code === 400 ? e.code : 500, { error: e.message }); else res.end() })
  })

  await new Promise((resolve, reject) => {
    server.once('error', e => reject(Object.assign(new Error(isTaken(e)
      ? L(`ekran açılamadı: 127.0.0.1:${port} başka bir program tarafından kullanılıyor; config.json içinde ui.port değerini değiştirin`, `the page could not open: 127.0.0.1:${port} is used by another program; change ui.port in config.json`)
      : L(`ekran açılamadı: ${e.message}`, `the page could not open: ${e.message}`)), { code: e.code })))
    server.listen(port, '127.0.0.1', resolve)
  })
  const actual = server.address().port
  hosts = new Set([`127.0.0.1:${actual}`, `localhost:${actual}`])

  return {
    port: actual,
    url: `http://127.0.0.1:${actual}`,
    token,
    stop: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(() => resolve()) }),
  }
}
