// OnoTwin veri toplayıcısı
//
//   node collector.mjs [config.json]            çalıştırır
//   node collector.mjs [config.json] --check    ayarları denetler, hiçbir yere bağlanmaz
//   node collector.mjs [config.json] --no-ui    ekranı açmadan çalıştırır
//
// Kaynaklardan okur (MQTT ve Sparkplug B, OPC UA, Modbus TCP, S7, HTTP/JSON, CSV dosyası,
// PostgreSQL). Her etiketi yerleşik MQTT sunucusundan yayınlar, açıksa HTTP üzerinden de verir
// (src/valuesApi.mjs), açıksa başka bir MQTT sunucusuna da yayınlar (src/mqttOutput.mjs) ve,
// açıksa, her makinenin son hâlini OnoTwin sunucusuna gönderir. Bir MES'i (mes-soap) ve bir
// enerji kaynağını (energy-rest) okuyan sürümünde bunlar yalnız sunucuya gider (src/plant.mjs).
// İlk toplayıcının config.json dosyasını olduğu gibi alır.
// Ayarlar yanındaki config.json dosyasındadır; adresler, şifreler ve anahtar oradan başka bir
// yere yazılmaz.
//
// Ekran: Toplayıcı yalnız bu bilgisayardan açılan bir sayfa sunar (http://127.0.0.1:18880):
// Ne okuduğunu, ne gönderdiğini gösterir ve ayarları oradan değiştirilir (src/pageServer.mjs).
// config.json yokken de açılır: Kurulum o sayfadan yapılır. Port doluysa bir sonraki boş porta geçer
// (src/pagePort.mjs); kısayollar sayfanın o anki yerini gösteren dosyayı açar (src/pageLink.mjs).
import { existsSync, readFileSync } from 'node:fs'
import { createLogFile } from './src/logFile.mjs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkConfig, readJsonFile, localTopic } from './src/config.mjs'
import { createController, pageSettings } from './src/controller.mjs'
import { startEngine } from './src/engine.mjs'
import { L, loadLanguage } from './src/lang.mjs'
import { openPage, isConnect } from './src/pagePort.mjs'
import { writeLink } from './src/pageLink.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const VERSION = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8')).version
const args = process.argv.slice(2)
const checkOnly = args.includes('--check')
const cfgPath = resolve(args.find(a => !a.startsWith('--')) ?? join(here, 'config.json'))
// The language chosen on the page, if one was: before the first line is said.
loadLanguage(dirname(cfgPath))
// Two files beside the settings, each kept under a limit (logFile.mjs): every line, and the
// errors alone under the name the first collector used. A check writes nothing.
const toLog = checkOnly ? () => {} : createLogFile(join(dirname(cfgPath), 'collector.log'))
const toErrLog = checkOnly ? () => {} : createLogFile(join(dirname(cfgPath), 'collector-errors.log'))

// The last lines, for the page.
const recent = []
const keep = entry => { recent.push(entry); if (recent.length > 300) recent.shift() }

const stamp = () => new Date().toISOString()
const say = msg => { const at = stamp(); keep({ at, msg }); console.log(`[${at}] ${msg}`); toLog(`[${at}] ${msg}`) }
function log(ctx, msg) {
  const at = stamp()
  keep({ at, ctx, msg, error: true })
  const line = `[${at}] [${ctx}] ${msg}\n`
  process.stderr.write(line)
  toLog(line)
  toErrLog(line)
}

function banner(config, pageUrl) {
  const { sources, tags, local, api, publish, database, ono, plant } = config
  const sendable = ono.enabled ? ono.machines.filter(m => !m.missing.length) : []
  const mes = plant?.mes ?? null, energy = plant?.energy ?? null
  console.log('')
  console.log(`  OnoTwin Connect v${VERSION}`)
  console.log(L(`  Ayarlar          : ${cfgPath}`, `  Settings         : ${cfgPath}`))
  console.log(L(`  Kaynaklar        : ${sources.map(s => `${s.id} (${s.type})`).join(', ')}`, `  Sources          : ${sources.map(s => `${s.id} (${s.type})`).join(', ')}`))
  console.log(L(`  Etiketler        : ${tags.length}`, `  Tags             : ${tags.length}`))
  console.log(L(`  Yerleşik sunucu  : ${local.enabled ? `mqtt://${local.host}:${local.port} (${local.username ? 'şifreli' : 'yalnız bu bilgisayar'}), konular: ${localTopic(local.prefix, '<etiket>')}` : 'kapalı'}`, `  Built-in server  : ${local.enabled ? `mqtt://${local.host}:${local.port} (${local.username ? 'with a password' : 'this computer only'}), topics: ${localTopic(local.prefix, '<tag>')}` : 'off'}`))
  console.log(L(`  HTTP API         : ${api.enabled ? `http://${api.host}:${api.port}/values (${api.key ? 'anahtarla' : 'yalnız bu bilgisayar'})` : 'kapalı'}`, `  HTTP API         : ${api.enabled ? `http://${api.host}:${api.port}/values (${api.key ? 'with a key' : 'this computer only'})` : 'off'}`))
  console.log(L(`  Dış MQTT sunucu  : ${publish.enabled ? `${publish.url}${publish.username ? ' (şifreyle)' : ''}, konular: ${localTopic(publish.prefix, '<etiket>')}` : 'kapalı'}`, `  Outside MQTT     : ${publish.enabled ? `${publish.url}${publish.username ? ' (with a password)' : ''}, topics: ${localTopic(publish.prefix, '<tag>')}` : 'off'}`))
  console.log(L(`  Veritabanı       : ${database.enabled ? `${database.host}:${database.port}, tablo ${database.table}` : 'kapalı'}`, `  Database         : ${database.enabled ? `${database.host}:${database.port}, table ${database.table}` : 'off'}`))
  console.log(L(`  OnoTwin sunucusu : ${ono.enabled ? `${ono.url}, fabrika ${ono.factoryId}${ono.machines.length ? `, etiketlerden ${sendable.length} / ${ono.machines.length} makine, ${ono.intervalMs / 1000} sn` : ''}` : 'kapalı'}`, `  OnoTwin server   : ${ono.enabled ? `${ono.url}, factory ${ono.factoryId}${ono.machines.length ? `, from tags ${sendable.length} / ${ono.machines.length} machines, ${ono.intervalMs / 1000} s` : ''}` : 'off'}`))
  if (mes) console.log(L(`  MES              : ${mes.soap.host}:${mes.soap.port}, ${mes.machines.length} makine (config.json), ${mes.intervalMs} ms, makineler arası ${mes.machineDelayMs} ms`, `  MES              : ${mes.soap.host}:${mes.soap.port}, ${mes.machines.length} machines (config.json), ${mes.intervalMs} ms, between machines ${mes.machineDelayMs} ms`))
  if (energy) {
    console.log(L(`  Enerji           : ${energy.url} (${energy.intervalMs ?? 300000} ms), giriş: ${energy.auth?.tokenUrl ? energy.auth.tokenUrl : 'yok (oturumsuz)'}`, `  Energy           : ${energy.url} (${energy.intervalMs ?? 300000} ms), sign-in: ${energy.auth?.tokenUrl ? energy.auth.tokenUrl : 'none (no session)'}`))
    if (energy.backfillDays) console.log(L(`  Enerji geçmişi   : İlk çalıştırmada ${energy.backfillDays} gün geriden, turda en çok ${energy.maxBucketsPerRun ?? 12} kova`, `  Energy history   : On the first run from ${energy.backfillDays} days back, at most ${energy.maxBucketsPerRun ?? 12} buckets a round`))
  }
  if (plant) console.log(L(`  Kalp atışı       : ${plant.url}/collector/heartbeat (dakikada bir)`, `  Heartbeat        : ${plant.url}/collector/heartbeat (once a minute)`))
  if (pageUrl) console.log(L(`  Ekran            : ${pageUrl} (yalnız bu bilgisayardan)`, `  Page             : ${pageUrl} (from this computer only)`))
  console.log('')
}

// ── read the settings ──
let raw = null, readError = null
if (existsSync(cfgPath)) {
  try { raw = readJsonFile(cfgPath) } catch (e) { readError = e.message }
}
const page = pageSettings(raw)
const wantPage = !checkOnly && !args.includes('--no-ui') && page.enabled && !page.errors.length

// Without the page the collector is what it was: a missing or wrong file stops it.
if (!wantPage || checkOnly) {
  if (!raw) {
    console.error(L(`[FATAL] ${cfgPath} okunamadı: ${readError ?? 'dosya yok'}`, `[FATAL] ${cfgPath} could not be read: ${readError ?? 'no file'}`))
    process.exit(1)
  }
  const { config, errors, warnings } = checkConfig(raw)
  errors.push(...page.errors)
  for (const w of warnings) console.warn(L(`[UYARI] ${w}`, `[WARNING] ${w}`))
  if (errors.length) {
    for (const e of errors) console.error(L(`[HATA] ${e}`, `[ERROR] ${e}`))
    console.error(L(`[FATAL] ${cfgPath}: ${errors.length} hata; Connect başlamadı`, `[FATAL] ${cfgPath}: ${errors.length} error(s); Connect did not start`))
    process.exit(1)
  }
  if (checkOnly) {
    banner(config, page.enabled && !args.includes('--no-ui') ? `http://127.0.0.1:${page.port}` : null)
    console.log(L('  Ayarlar geçerli.', '  Settings are valid.'))
    process.exit(0)
  }
}

// The first line of every start in collector.log: a restart after a crash shows there too.
say(L(`OnoTwin Connect v${VERSION} başladı (${cfgPath})`, `OnoTwin Connect v${VERSION} started (${cfgPath})`))
const controller = createController({ cfgPath, version: VERSION, log, say, startEngine })

// ── the page first: it must be there to say what is wrong ──
let pageRun = null
// The file the shortcuts open. Something may have it open at that moment (a browser, a virus
// scanner), so a write that fails is said once and tried again; Connect runs without it.
let linkError = null, linkTimer = null
function link(state, port) {
  clearTimeout(linkTimer)
  const error = writeLink(dirname(cfgPath), state, port)
  if (error && !linkError) log(L('EKRAN', 'PAGE'), L(`kısayolların açtığı dosya yazılamadı: ${error}`, `the file the shortcuts open could not be written: ${error}`))
  linkError = error
  if (error) linkTimer = setTimeout(() => link(state, port), 5000).unref()
}
if (wantPage) {
  try {
    const { startPage } = await import('./src/pageServer.mjs')
    pageRun = await openPage({
      start: port => startPage({ controller, port, staticDir: join(here, 'page'), recentLog: () => recent }),
      wanted: page.port, asked: raw?.ui?.port != null, raw, dataDir: dirname(cfgPath),
    })
    const { port } = pageRun, wanted = page.port
    controller.setPage({ port, wanted, connect: false })
    if (port !== wanted) {
      say(L(`Ekran ${pageRun.url} adresinde açıldı (${wanted} portunu başka bir program tutuyordu)`, `The page opened at ${pageRun.url} (another program held port ${wanted})`))
      isConnect(wanted).then(connect => {
        if (!connect) return
        controller.setPage({ port, wanted, connect })
        say(L(`${wanted} portunda başka bir OnoTwin Connect çalışıyor; aynı kaynakları okuyorlarsa veriler iki kez gönderilir`, `Another OnoTwin Connect is running on port ${wanted}; if they read the same sources, the data is sent twice`))
      })
    }
  } catch (e) { log(L('EKRAN', 'PAGE'), e.message) }
}
link(pageRun ? 'open' : wantPage ? 'waiting' : 'off', pageRun?.port)

if (raw) {
  const { config, errors, warnings } = checkConfig(raw)
  for (const w of warnings) console.warn(L(`[UYARI] ${w}`, `[WARNING] ${w}`))
  if (!errors.length) banner(config, pageRun?.url)
}
const phase = await controller.boot()
if (phase !== 'running') {
  const snap = controller.snapshot()
  for (const e of snap.errors) console.error(L(`[HATA] ${e}`, `[ERROR] ${e}`))
  // With the page up the collector stays, so the settings can be put right there.
  if (!pageRun) {
    console.error(L(`[FATAL] ${cfgPath}: Connect başlamadı`, `[FATAL] ${cfgPath}: Connect did not start`))
    process.exit(1)
  }
  console.log('')
  console.log(`  OnoTwin Connect v${VERSION}`)
  console.log(phase === 'setup' ? L(`  Ayar dosyası yok (${cfgPath}).`, `  No settings file (${cfgPath}).`) : L('  Connect bu ayarlarla başlamadı.', '  Connect did not start with these settings.'))
  console.log(L(`  Kurulum ekranı   : ${pageRun.url} (yalnız bu bilgisayardan)`, `  Setup page       : ${pageRun.url} (from this computer only)`))
  console.log('')
}

let stopping = false
async function shutdown() {
  if (stopping) return
  stopping = true
  say(L('Durduruluyor', 'Stopping'))
  if (pageRun) link('waiting')
  await pageRun?.stop().catch(() => {})
  await controller.stop().catch(() => {})
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
