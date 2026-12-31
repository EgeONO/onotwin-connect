// The server side of a plant: the MES round, the energy round, the settings the company keeps
// in the app, and the heartbeat. It behaves as the first collector did, so that a plant that ran
// that one sees no difference on the server: the same rows on the same rule, the same energy
// buckets from the same saved place, the same heartbeat.
//
// Files beside config.json, under the names the first collector gave them (so it can be
// replaced in its own folder): powerhud-state.json (where each meter's last bucket ended: lose
// it and energy is counted twice or left out), powerhud-tags.json and collector-config.json
// (the last answers from the app, for when it cannot be reached).
import fs from 'node:fs'
import { join } from 'node:path'
import { rowFromXml, soapRequest } from './mesSoap.mjs'
import { rowChanged } from './onoRow.mjs'
import { createEnergyClient, nextBuckets, tagState, readAnchored } from './energyRest.mjs'
import { readJsonFile } from './config.mjs'
import { createTagSource, diffTags } from './appTags.mjs'
import { createRemoteConfig, effectiveSettings, diffMachines, heartbeatBody } from './appConfig.mjs'
import { createAlarmLoop } from './energyAlarms.mjs'

export const HEARTBEAT_MS = 60_000        // the heartbeat: once a minute
export const CONFIG_MS = 5 * 60_000       // the settings in the app: every five minutes
const DEFAULT_ENERGY_MS = 300000

const delay = ms => new Promise(r => setTimeout(r, ms))
const stamp = () => new Date().toISOString()

/**
 * A loop: when a round ends the next starts an interval after this one began (the interval is
 * read again every round: it can change from the app). Rounds never overlap; after a round
 * longer than the interval the next starts at once. Returns a function that stops it; what that
 * returns resolves when the round in flight (if any) has ended, so whoever starts the collector
 * again never has two rounds of the same kind running.
 */
export function loop(name, intervalOf, round, log) {
  let stopped = false, timer = null, inFlight = null
  const tick = async () => {
    if (stopped) return
    const t0 = Date.now()
    try { await round() } catch (e) { log(name, e.message) }
    if (!stopped) timer = setTimeout(() => { inFlight = tick() }, Math.max(1000, intervalOf() - (Date.now() - t0)))
  }
  inFlight = tick()
  return () => { stopped = true; clearTimeout(timer); return inFlight }
}

/**
 * The alarm loop of a settings file, kept for as long as this process runs. Saving on the page
 * starts the plant again; a new loop each time would forget that a sign-in was refused and try
 * the password again on every save. So the loop (its sign-in, and its wait after a refusal) is
 * kept while its own settings file, the factory and the server stay the same; a changed file
 * starts afresh. Rounds never overlap: one that is still in flight when the plant starts again
 * is waited for first.
 */
const ALARM_LOOPS = new Map()
function alarmLoopFor({ file, factoryId, api, fetchImpl, log, say }) {
  let text = null
  try { text = fs.readFileSync(file, 'utf8') } catch { /* no file: no alarm loop */ }
  const key = JSON.stringify([text, factoryId, api.url, api.token])
  let kept = ALARM_LOOPS.get(file)
  if (!kept || kept.key !== key) {
    const to = { fetchImpl, log, say }   // whoever runs the plant now
    kept = { key, to, inFlight: Promise.resolve(), loop: null }
    kept.loop = createAlarmLoop({
      file, factoryId, api,
      fetchImpl: (...a) => to.fetchImpl(...a),
      logError: (...a) => to.log(...a),
      info: line => to.say(line.replace(/^\[[^\]]*\] /, '')),   // say() stamps the line itself
    })
    ALARM_LOOPS.set(file, kept)
  }
  Object.assign(kept.to, { fetchImpl, log, say })
  const k = kept
  return { ...k.loop, round: () => (k.inFlight = k.inFlight.then(() => k.loop.round()).catch(e => { k.to.log('ENERGY-ALARM-FATAL', e.message) })) }
}

/**
 * @param {object} o
 * @param {{ url: string, token: string, factoryId: string, intervalMs: number, mes: object|null, energy: object|null, configSource: object|null }} o.plant  config.plant (config.mjs)
 * @param {string} o.dataDir     the folder of config.json
 * @param {string} o.version
 * @param {Function} o.fetchImpl fetch with a `timeout` option (fetchWithTimeout.mjs)
 * @param {(ctx: string, msg: string) => void} o.log   an error line
 * @param {(msg: string) => void} o.say                a plain line
 * @param {() => { machines: string[], lastRoundAt: string|null, errors: Map }} [o.tagMachines]
 *        the machines built from tags (MQTT, OPC UA), for the heartbeat
 * @param {Function} [o.soap]    soapRequest (a stand-in in tests)
 */
export function startPlant({ plant, dataDir, version, fetchImpl, log, say, tagMachines = null, soap = soapRequest, timers = { heartbeatDelayMs: 15_000 } }) {
  const MES = plant.mes, ENERGY = plant.energy
  const startedAt = stamp()
  const stops = []
  let stopping = false   // a round in flight ends at its next machine or meter
  const auth = { 'Content-Type': 'application/json', Authorization: `Bearer ${plant.token}` }

  // What runs now. config.json's values are the start; the settings in the app are read every
  // five minutes and applied without a restart. The loops read the interval here every round.
  const localMes = MES ? MES.intervalMs : plant.intervalMs
  const localEnergy = ENERGY ? (ENERGY.intervalMs ?? DEFAULT_ENERGY_MS) : null
  const run = {
    machines: MES ? MES.machines : [],
    mesIntervalMs: localMes,
    energyIntervalMs: localEnergy,
    configVersion: 0, configFrom: 'local', machinesFrom: 'local',
    mesLastRoundAt: null, energyLastRoundAt: null,
    mesErrors: new Map(),   // machine → { error, at } (the last error; gone on a good read)
    energyErrors: new Map(),    // tag → { error, at }
    energyTags: [],
  }

  async function post(path, body) {
    const res = await fetchImpl(`${plant.url}${path}`, { method: 'POST', headers: auth, body: JSON.stringify(body), timeout: 10000 })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`${path === '/collect' ? '' : 'API '}HTTP ${res.status}: ${text.slice(0, path === '/collect' ? 200 : 160)}`)
    }
  }

  // ── the MES round ──
  const sent = new Map()   // machine id → { row, hour }: moved only after the server took the row

  async function pollMachine(machine) {
    try {
      const xml = await soap(MES.soap, machine.workcenterRef, { timeoutMs: MES.timeoutMs })
      const now = new Date()
      const row = rowFromXml(xml, machine, { factoryId: plant.factoryId, now })
      if (rowChanged(sent.get(machine.id), row, now)) {
        await post('/collect', row)
        sent.set(machine.id, { row, hour: now.getUTCHours() })
        run.mesErrors.delete(machine.id)
        return 'sent'
      }
      run.mesErrors.delete(machine.id)
      return 'skipped'
    } catch (e) {
      log(machine.id, e.message)
      run.mesErrors.set(machine.id, { error: e.message, at: stamp() })
      return 'error'
    }
  }

  async function pollAll() {
    const t0 = Date.now()
    let nSent = 0, skipped = 0, errors = 0
    const list = run.machines
    for (const machine of list) {
      if (stopping) return
      const r = await pollMachine(machine)
      if (r === 'sent') nSent++
      else if (r === 'skipped') skipped++
      else errors++
      await delay(MES.machineDelayMs)
    }
    run.mesLastRoundAt = stamp()
    // a machine no longer in the list keeps no error
    for (const id of run.mesErrors.keys()) if (!run.machines.some(m => m.id === id)) run.mesErrors.delete(id)
    say(`Poll — gönderilen:${nSent} atlanan:${skipped} hata:${errors} (${((Date.now() - t0) / 1000).toFixed(1)}s)`)
  }

  // ── the energy round ──
  // The source answers a date RANGE with one total, not a series. So regular BUCKETS are
  // written: each round, from where the last bucket ended up to now. They touch and never
  // overlap, so any window's use (a shift, a stop) is their sum. Each bucket is read as
  // C(end) - C(start) from one anchor (energyRest.mjs readAnchored); the saved place holds the
  // anchor and C at the last bucket's end.
  const ENERGY_STATE = join(dataDir, 'powerhud-state.json')
  const loadEnergyState = () => { try { return readJsonFile(ENERGY_STATE) } catch { return {} } }
  const saveEnergyState = s => { try { fs.writeFileSync(ENERGY_STATE, JSON.stringify(s, null, 1)) } catch (e) { log('ENERGY-STATE', e.message) } }

  const CLIENT = ENERGY ? createEnergyClient(ENERGY, fetchImpl) : null
  const TAGS = ENERGY ? createTagSource({
    source: ENERGY.tagSource,
    factoryId: plant.factoryId,
    localTags: ENERGY.tags,
    cacheFile: join(dataDir, 'powerhud-tags.json'),
    fetchImpl,
    log,
  }) : null
  let lastTagList = null, lastTagFrom = null

  function postResource(t, from, to, reading) {
    // cost comes with electricity only; gas and water have no such field and stay null
    return post('/collect-resource', {
      factoryId: plant.factoryId,
      tag: t.tag,
      machineId: t.machineId ?? null,
      sectionId: t.sectionId ?? null,
      label: t.label ?? null,
      unit: t.unit ?? null,
      periodStart: from,
      periodEnd: to,
      consumption: reading.consumption,
      cost: reading.cost,
    })
  }

  async function pollResource(t, state, nowMs) {
    // Live: one bucket (from the last read to now). Behind (a first run with backfillDays, or
    // after a stop): larger buckets, a few a round.
    let st = tagState(state[t.tag])
    const buckets = nextBuckets(st.to, nowMs, ENERGY)
    if (!buckets.length) return 'skipped'
    for (const k of buckets) {
      const { reading, next } = await readAnchored(CLIENT, t.tag, k, st)
      // a counter reset inside the bucket: stored as no reading, said in the log
      if (reading.reset) log(`ENERGY:${t.tag}`, `sayaç geri sardı (${k.from} – ${k.to}): kova boş kaydedildi`)
      await postResource(t, k.from, k.to, reading)
      // The bucket moves on only after the server took it; on an error the same range is tried
      // again next round (safe: the server keys a bucket on its exact start and end).
      st = next
      state[t.tag] = next
      if (buckets.length > 1) await delay(ENERGY.tagDelayMs ?? 300)
    }
    return 'sent'
  }

  async function pollResourcesAll() {
    const { tags, from, note } = await TAGS.current()
    if (note) log('ENERGY-TAGS', note)
    // Said once when the list or where it came from changes: which tags came and which went.
    if (from !== lastTagFrom || lastTagList == null || JSON.stringify(diffTags(lastTagList, tags)) !== '{"added":[],"removed":[]}') {
      const d = lastTagList ? diffTags(lastTagList, tags) : null
      const change = d && (d.added.length || d.removed.length) ? ` · eklenen: ${d.added.join(', ') || '-'} · çıkan: ${d.removed.join(', ') || '-'}` : ''
      say(`Enerji etiketleri: ${tags.length} (${{ online: 'çevrimiçi liste', cache: 'son alınan çevrimiçi liste', local: 'yerel liste' }[from]})${change}`)
      lastTagList = tags; lastTagFrom = from
    }
    run.energyTags = tags
    if (!tags.length) return
    const state = loadEnergyState()
    const now = Date.now()
    let nSent = 0, errors = 0, skipped = 0
    const results = []
    for (const t of tags) {
      // stopped mid-round: what was sent so far is saved below, the rest waits for the next start
      if (stopping) break
      try {
        const r = await pollResource(t, state, now)
        if (r === 'sent') { nSent++; results.push({ tag: t.tag, ok: true }) } else skipped++
        run.energyErrors.delete(t.tag)
      } catch (e) {
        errors++
        log(`ENERGY:${t.tag}`, e.message)
        results.push({ tag: t.tag, ok: false, error: e.message })
        run.energyErrors.set(t.tag, { error: e.message, at: stamp() })
      }
      await delay(ENERGY.tagDelayMs ?? 300)
    }
    saveEnergyState(state)
    if (stopping) return
    // a tag no longer in the list keeps no error
    for (const tag of run.energyErrors.keys()) if (!tags.some(t => t.tag === tag)) run.energyErrors.delete(tag)
    run.energyLastRoundAt = stamp()
    await TAGS.report(results)
    say(`Enerji: gönderilen:${nSent} atlanan:${skipped} hata:${errors}`)
  }

  // ── the settings in the app ──
  const REMOTE = createRemoteConfig({
    source: plant.configSource || (ENERGY && ENERGY.tagSource) || null,
    factoryId: plant.factoryId,
    cacheFile: join(dataDir, 'collector-config.json'),
    fetchImpl,
    log,
  })
  let lastConfigNote = null

  async function applyConfig() {
    if (!REMOTE.enabled) return
    const { config, from, note } = await REMOTE.refresh()
    const eff = effectiveSettings({ mesIntervalMs: localMes, energyIntervalMs: localEnergy, machines: MES ? MES.machines : [] }, config)
    const notes = [note, MES ? eff.note : null].filter(Boolean).join('; ') || null
    if (notes !== lastConfigNote) { if (notes) log('CONFIG', notes); lastConfigNote = notes }
    const t = stamp()
    if (eff.configVersion !== run.configVersion || from !== run.configFrom) {
      say(`Ayarlar: sürüm ${eff.configVersion} (${{ online: 'uygulamadan', cache: 'son alınan ayarlar', local: 'config.json' }[from]})`)
    }
    if (MES && eff.mesIntervalMs !== run.mesIntervalMs) say(`MES aralığı: ${run.mesIntervalMs}ms → ${eff.mesIntervalMs}ms`)
    if (ENERGY && eff.energyIntervalMs !== run.energyIntervalMs) say(`Enerji aralığı: ${run.energyIntervalMs}ms → ${eff.energyIntervalMs}ms`)
    Object.assign(run, { configVersion: eff.configVersion, configFrom: from, energyIntervalMs: ENERGY ? eff.energyIntervalMs : null })
    // The MES round's interval and the machine list from the twin belong to the MES source alone.
    if (!MES) return
    const d = diffMachines(run.machines, eff.machines)
    if (d.added.length || d.removed.length || eff.machinesFrom !== run.machinesFrom) {
      say(`Makineler: ${eff.machines.length} (${eff.machinesFrom === 'twin' ? 'ikizden' : 'config.json'}) · eklenen: ${d.added.join(', ') || '-'} · çıkan: ${d.removed.join(', ') || '-'}`)
    }
    Object.assign(run, { machines: eff.machines, mesIntervalMs: eff.mesIntervalMs, machinesFrom: eff.machinesFrom })
  }

  // ── the energy source's alarms ──
  // Read by energyAlarms.mjs and sent to /collect-alarms. Their settings are not in config.json
  // but in a file of their own beside it: no file, no alarm loop; a broken file switches only
  // this loop off. The page never reads or shows that file.
  const ALARMS = alarmLoopFor({
    file: join(dataDir, 'powerhud-web.json'),
    factoryId: plant.factoryId,
    api: { url: plant.url, token: plant.token },
    fetchImpl, log, say,
  })

  // ── the heartbeat ──
  // Once a minute the server hears: the version, the settings version, what is read, the last
  // error per machine and per meter. Said in the log once when its state changes.
  function heartbeat() {
    const tag = tagMachines ? tagMachines() : { machines: [], lastRoundAt: null, errors: new Map() }
    return heartbeatBody({
      factoryId: plant.factoryId, version, startedAt, heartbeatMs: HEARTBEAT_MS,
      configVersion: run.configVersion, configFrom: run.configFrom,
      machines: [...run.machines, ...tag.machines.map(id => ({ id }))],
      mesIntervalMs: run.mesIntervalMs,
      mesLastRoundAt: MES ? run.mesLastRoundAt : tag.lastRoundAt,
      mesErrors: new Map([...tag.errors, ...run.mesErrors]),
      powerhud: !!ENERGY, energyIntervalMs: run.energyIntervalMs, energyTags: run.energyTags, energyLastRoundAt: run.energyLastRoundAt, energyErrors: run.energyErrors,
    })
  }
  let lastHeartbeat = 'ok'
  async function sendHeartbeat() {
    let state = 'ok'
    try {
      const res = await fetchImpl(`${plant.url}/collector/heartbeat`, { method: 'POST', headers: auth, body: JSON.stringify(heartbeat()), timeout: 10000 })
      if (!res.ok) state = `HTTP ${res.status}`
    } catch (e) { state = e.message }
    if (state !== lastHeartbeat) {
      if (state === 'ok') say('Kalp atışı yeniden gidiyor')
      else log('HEARTBEAT', `kalp atışı gönderilemedi: ${state}`)
      lastHeartbeat = state
    }
  }

  // ── start ──
  const ready = (async () => {
    // First the settings in the app; then the loops start with them.
    await applyConfig().catch(e => log('CONFIG', e.message))
    if (stopping) return
    const cfgTimer = setInterval(() => applyConfig().catch(e => log('CONFIG', e.message)), CONFIG_MS)
    stops.push(() => clearInterval(cfgTimer))
    if (MES) stops.push(loop('POLL-FATAL', () => run.mesIntervalMs, pollAll, log))
    // Its own loop: an energy source that fails must not hold the MES round up.
    if (ENERGY) stops.push(loop('ENERGY-FATAL', () => run.energyIntervalMs ?? DEFAULT_ENERGY_MS, pollResourcesAll, log))
    // The alarms: their own loop, every fifteen minutes (when their settings file is there).
    // Stopping does not wait for an alarm round in flight (a web page that hangs would hold a
    // save on the page for a minute): the round ends on its own and the next one waits for it.
    if (ALARMS.enabled) { const stopAlarms = loop('ENERGY-ALARM-FATAL', () => ALARMS.intervalMs, ALARMS.round, log); stops.push(() => { stopAlarms() }) }
    // The heartbeat: a little after the first rounds, then once a minute.
    let hbTimer = null
    const first = setTimeout(() => { sendHeartbeat(); hbTimer = setInterval(sendHeartbeat, HEARTBEAT_MS) }, timers.heartbeatDelayMs)
    stops.push(() => { clearTimeout(first); clearInterval(hbTimer) })
  })()

  return {
    ready,
    run,
    remoteEnabled: REMOTE.enabled,
    tagsOnline: !!TAGS?.enabled,
    alarms: { enabled: ALARMS.enabled, url: ALARMS.url, intervalMs: ALARMS.intervalMs, status: ALARMS.status },
    heartbeat,
    /** Stops the loops. Resolves when the rounds in flight have ended and the energy state is saved. */
    async stop() {
      stopping = true
      await ready
      await Promise.all(stops.splice(0).map(s => s()))
    },
  }
}
