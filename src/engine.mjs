// The collector's working part, as something that can be started and stopped: the sources, the
// built-in broker, the values over HTTP, the MQTT output, the database output, the OnoTwin server output and the plant rounds. collector.mjs starts it once
// from config.json; the local page stops it and starts it again when the settings change.
//
// stop() resolves only when everything has ended: no round in flight, no port open. A second
// engine started before that would send the same energy buckets twice.
import { L } from './lang.mjs'
import { createOnoOutput } from './onoOutput.mjs'
import { keepOutput } from './keepOutput.mjs'

const stamp = () => new Date().toISOString()

// Each tag source type and where its starter lives. A library is loaded only when a source needs
// it: a collector that reads Modbus alone never loads the OPC UA one.
const STARTERS = {
  mqtt: async () => (await import('./mqttSource.mjs')).startMqttSource,
  opcua: async () => (await import('./opcuaSource.mjs')).startOpcuaSource,
  modbus: async () => (await import('./modbusSource.mjs')).startModbusSource,
  s7: async () => (await import('./s7Source.mjs')).startS7Source,
  http: async () => (await import('./httpSource.mjs')).startHttpSource,
  file: async () => (await import('./fileSource.mjs')).startFileSource,
  sql: async () => (await import('./sqlSource.mjs')).startSqlSource,
}

/**
 * @param {object} o
 * @param {object} o.config    what checkConfig returned (no errors)
 * @param {string} o.dataDir   the folder of config.json
 * @param {string} o.version
 * @param {(ctx: string, msg: string) => void} o.log
 * @param {(msg: string) => void} o.say
 * @returns {Promise<{ status: () => object, latest: Map, stop: () => Promise<void> }>}
 *          Rejects when it cannot start; nothing is left running. An output whose port is taken is
 *          no reason not to start: it is down alone and tried again every `retryMs` (keepOutput.mjs).
 */
export async function startEngine({ config, dataDir, version, log, say, retryMs }) {
  const { tagSources, tags, local, api, publish, database, ono, plant } = config
  const sendable = ono.enabled ? ono.machines.filter(m => !m.missing.length) : []
  const startedAt = stamp()
  const latest = new Map()   // tag id → { value, at }

  // The broker and the MQTT client are loaded only when something needs them: a collector that
  // reads a MES alone runs without them.
  let broker = null
  if (local.enabled) {
    const { startLocalBroker } = await import('./localBroker.mjs')
    broker = await keepOutput({
      ctx: 'LOCAL', name: L('Yerleşik MQTT sunucusu', 'Built-in MQTT server'), log, say, retryMs,
      start: () => startLocalBroker({ local, log }),
      // opened late: what was read until now, for those who connect from now on
      onOpen: b => { for (const [id, r] of latest) b.publish(id, r.value, r.at) },
    })
  }

  // The values over HTTP: the same last readings, for a program that asks instead of subscribing.
  let http = null
  if (api?.enabled) {
    const { startValuesApi } = await import('./valuesApi.mjs')
    http = await keepOutput({
      ctx: 'API', name: 'HTTP API', log, say, retryMs,
      start: () => startValuesApi({ api, tagIds: tags.map(t => t.id), latest, version, log }),
    })
  }

  // The MQTT server somewhere else. It connects on its own time: an address that does not answer
  // never keeps the rest from starting.
  let outside = null
  if (publish?.enabled) {
    try {
      outside = (await import('./mqttOutput.mjs')).startMqttOutput({ publish, tagIds: tags.map(t => t.id), latest, log, say })
    } catch (e) {
      await http?.stop().catch(() => {})
      await broker?.stop().catch(() => {})
      throw e
    }
  }

  // The table somewhere. It connects on its own time too, and a reading never waits for it.
  let table = null
  if (database?.enabled) {
    try {
      table = (await import('./sqlOutput.mjs')).startSqlOutput({ database, log, say })
    } catch (e) {
      await outside?.stop().catch(() => {})
      await http?.stop().catch(() => {})
      await broker?.stop().catch(() => {})
      throw e
    }
  }

  function onReading(tagId, value, at) {
    latest.set(tagId, { value, at })
    broker?.now()?.publish(tagId, value, at)
    outside?.publish(tagId, value, at)
    table?.write(tagId, value, at)
  }

  // A source that dropped: its last values are no longer the machines' state. They leave every
  // output until a fresh one comes, so a silent source is never sent on as a running machine.
  function onDrop(tagIds) {
    const had = tagIds.filter(id => latest.delete(id))
    for (const id of had) { broker?.now()?.clear(id); outside?.clear(id) }
    table?.drop(had)   // one row with no value for each: the table says the value ended
  }

  // What each tag source is doing, for the page.
  const sourceState = new Map(tagSources.map(s => [s.id, { connected: false, error: null, since: startedAt }]))

  let running = []
  try {
    const starters = new Map()
    for (const type of new Set(tagSources.map(s => s.type))) starters.set(type, await STARTERS[type]())
    running = tagSources.map(source => {
      const start = starters.get(source.type)
      const onState = st => {
        const prev = sourceState.get(source.id)
        sourceState.set(source.id, { connected: !!st.connected, error: st.error ?? null, since: prev.connected === !!st.connected ? prev.since : stamp() })
      }
      return start({ source, tags: tags.filter(t => t.source === source.id), onReading, onDrop, onState, log, say, dataDir })
    })
  } catch (e) {
    await table?.stop().catch(() => {})
    await outside?.stop().catch(() => {})
    await http?.stop().catch(() => {})
    await broker?.stop().catch(() => {})   // nothing stays open behind a failed start
    throw e
  }

  // The machines built from tags: which, when last sent, what stops each.
  const tagRound = { at: null, errors: new Map(), counts: null }
  let out = null, roundTimer = null, roundInFlight = null, stopped = false
  if (ono.enabled && sendable.length) {
    out = createOnoOutput({ ono, latest, log, say })
    // A round never overlaps the one before; the next starts an interval after this one began.
    const tick = async () => {
      if (stopped) return
      const t0 = Date.now()
      try {
        const c = await out.round()
        say(L(`OnoTwin sunucusu: Gönderilen ${c.sent}, değişmeyen ${c.skipped}, bekleyen ${c.waiting}, hata ${c.errors}`, `OnoTwin server: Sent ${c.sent}, unchanged ${c.skipped}, waiting ${c.waiting}, errors ${c.errors}`))
        tagRound.at = stamp()
        tagRound.counts = c
        tagRound.errors = new Map([...out.problems].map(([id, error]) => [id, { error, at: tagRound.at }]))
      } catch (e) { log('ONO', e.message) }
      if (!stopped) roundTimer = setTimeout(() => { roundInFlight = tick() }, Math.max(1000, ono.intervalMs - (Date.now() - t0)))
    }
    roundTimer = setTimeout(() => { roundInFlight = tick() }, 5000)   // the first readings come in first
  }

  // The MES round, the energy round, the settings in the app and the heartbeat.
  let plantRun = null
  if (plant) {
    const { startPlant } = await import('./plant.mjs')
    const { withTimeout } = await import('./fetchWithTimeout.mjs')
    try {
      plantRun = startPlant({
        plant, dataDir, version, fetchImpl: withTimeout(), log, say,
        tagMachines: () => ({ machines: sendable.map(m => m.id), lastRoundAt: tagRound.at, errors: tagRound.errors }),
      })
    } catch (e) {
      await stop()   // a source type this edition does not have: nothing stays open behind it
      throw e
    }
    say(L(`Uygulamadaki ayarlar: ${plantRun.remoteEnabled ? 'Açık (beş dakikada bir okunur)' : 'Kapalı (anahtar yok): config.json'}`, `Settings in the app: ${plantRun.remoteEnabled ? 'On (read every five minutes)' : 'Off (no key): config.json'}`))
    if (plant.energy) say(L(`Enerji etiket listesi: ${plantRun.tagsOnline ? 'Uygulamadan; ulaşılamazsa son alınan liste, o da yoksa config.json' : `config.json (${plant.energy.tags?.length ?? 0} etiket)`}`, `Energy tag list: ${plantRun.tagsOnline ? 'From the app; if it cannot be reached the last list received, else config.json' : `config.json (${plant.energy.tags?.length ?? 0} tags)`}`))
    if (plant.energy || plantRun.alarms.enabled) say(L(`Enerji alarmları: ${plantRun.alarms.enabled ? `${plantRun.alarms.url} (${plantRun.alarms.intervalMs}ms)` : 'Kapalı (powerhud-web.json yok ya da kullanılamıyor)'}`, `Energy alarms: ${plantRun.alarms.enabled ? `${plantRun.alarms.url} (${plantRun.alarms.intervalMs}ms)` : 'Off (powerhud-web.json is missing or unusable)'}`))
  }

  /** Everything the page shows. No address carries a password, no key or token is in it. */
  function status() {
    const run = plantRun?.run ?? null
    return {
      startedAt,
      sources: config.sources.map(s => {
        const base = { id: s.id, type: s.type }
        if (sourceState.has(s.id)) return { ...base, ...sourceState.get(s.id), tags: tags.filter(t => t.source === s.id).length }
        if (s.type === 'mes-soap') {
          const errors = run ? [...run.mesErrors].map(([id, e]) => ({ id, ...e })) : []
          return { ...base, machines: run?.machines.length ?? 0, lastRoundAt: run?.mesLastRoundAt ?? null, errors, intervalMs: run?.mesIntervalMs ?? null, machinesFrom: run?.machinesFrom ?? 'local' }
        }
        const errors = run ? [...run.energyErrors].map(([id, e]) => ({ id, ...e })) : []
        return { ...base, tags: run?.energyTags.length ?? 0, lastRoundAt: run?.energyLastRoundAt ?? null, errors, intervalMs: run?.energyIntervalMs ?? null }
      }),
      tags: tags.map(t => ({ id: t.id, source: t.source, ...(latest.get(t.id) ?? { value: undefined, at: null }), has: latest.has(t.id) })),
      local: { enabled: local.enabled, host: local.host, port: broker?.now()?.port ?? local.port, prefix: local.prefix, password: !!local.username, ...(broker?.status() ?? { open: false, error: null, since: null }) },
      api: { enabled: !!api?.enabled, host: api?.host ?? null, port: http?.now()?.port ?? api?.port ?? null, key: !!api?.key, ...(http?.status() ?? { open: false, error: null, since: null }) },
      publish: { enabled: !!publish?.enabled, url: publish?.enabled ? publish.url : null, prefix: publish?.prefix ?? null, retain: publish?.retain !== false, ...(outside?.status() ?? { connected: false, error: null, since: null }) },
      database: { enabled: !!database?.enabled, host: database?.enabled ? database.host : null, port: database?.port ?? null, table: database?.table ?? null, ...(table?.status() ?? { connected: false, error: null, since: null, written: 0, waiting: 0, dropped: 0, refused: 0 }) },
      ono: {
        enabled: ono.enabled, url: ono.url, factoryId: ono.factoryId, intervalMs: ono.intervalMs,
        lastRoundAt: tagRound.at, counts: tagRound.counts,
        machines: ono.machines.map(m => ({ id: m.id, missing: m.missing, problem: tagRound.errors.get(m.id)?.error ?? null })),
        mesMachines: plant?.mes ? (run?.machines ?? []).map(m => ({ id: m.id, problem: run.mesErrors.get(m.id)?.error ?? null })) : [],
      },
      app: plant ? { enabled: plantRun.remoteEnabled, version: run.configVersion, from: run.configFrom } : null,
      alarms: plant ? plantRun.alarms.status() : null,
    }
  }

  async function stop() {
    stopped = true
    clearTimeout(roundTimer)
    await Promise.allSettled([roundInFlight, plantRun?.stop(), ...running.map(r => r.stop())])
    await table?.stop().catch(() => {})
    await outside?.stop().catch(() => {})
    await http?.stop().catch(() => {})
    await broker?.stop().catch(() => {})
  }

  return { status, latest, stop }
}
