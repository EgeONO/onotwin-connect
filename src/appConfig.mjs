/**
 * appConfig: what the company set in OnoTwin Studio, and the heartbeat.
 *
 *   1. The collector reads the settings the company keeps in the app from the collector-config
 *      function, { action: 'config' }, with its own key: how often the MES and the energy source
 *      are read, and the machine list when the company takes it from the twin. Every few
 *      minutes; applied without a restart. What never comes from there stays in config.json:
 *      the addresses, user names and passwords of the sources, the server token, this key.
 *   2. It tells the server it is alive (POST /collector/heartbeat, every minute): its version,
 *      when it started, the settings version it runs, what it reads, and the last error per
 *      machine and per tag. The app can then tell "applied" from "waiting", and say when the
 *      collector itself went quiet.
 *
 * Which settings a round uses: the online answer when it came and belongs to this factory;
 * else the last answer that did (collector-config.json next to this file); else config.json.
 * A setting the company left empty (null) keeps config.json's; an empty machine list keeps
 * config.json's too (never stop reading everything). Intervals are kept inside the app's
 * bounds here as well (MES 30 s to 5 min, energy 1 to 60 min).
 *
 * The key is never logged.
 */
import fs from 'node:fs'
import { KEY_RE } from './appTags.mjs'

const MES_MS = [30_000, 300_000];
const ENERGY_MS  = [60_000, 3_600_000];
const CODE_RE = /^[A-Za-z0-9_.İŞÇĞÖÜışçğöü-]{1,64}$/;   // the same rule as the server's
const MAX_ERRORS = 50;

const clamp = (v, [lo, hi]) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : null);
const str = (v, n) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);

/** The function's answer as the collector keeps it: { version, mesIntervalMs, energyIntervalMs, machines|null }. */
function cleanConfig(body) {
  const machines = Array.isArray(body?.machines)
    ? body.machines
      .map(m => ({ id: str(m?.id, 64), workcenterRef: str(m?.workcenterRef, 64), label: str(m?.label, 120), sectionId: str(m?.sectionId, 64), sectionLabel: str(m?.sectionLabel, 120) }))
      .filter((m, i, all) => m.id && m.workcenterRef && CODE_RE.test(m.id) && CODE_RE.test(m.workcenterRef) && all.findIndex(x => x.id === m.id) === i)
    : null;
  return {
    version: Number.isInteger(body?.version) && body.version >= 0 ? body.version : 0,
    mesIntervalMs: body?.poll?.intervalMs == null ? null : clamp(Number(body.poll.intervalMs), MES_MS),
    energyIntervalMs: body?.powerhud?.intervalMs == null ? null : clamp(Number(body.powerhud.intervalMs), ENERGY_MS),
    machines,
  };
}

/**
 * What the collector runs: the company's settings over config.json's.
 * @param {{ mesIntervalMs: number, energyIntervalMs: number|null, machines: object[] }} local
 * @param {{ version: number, mesIntervalMs: number|null, energyIntervalMs: number|null, machines: object[]|null }|null} remote
 * @returns {{ mesIntervalMs, energyIntervalMs, machines, configVersion, machinesFrom: 'twin'|'local', note: string|null }}
 */
function effectiveSettings(local, remote) {
  const r = remote ?? { version: 0, mesIntervalMs: null, energyIntervalMs: null, machines: null };
  const emptyTwin = Array.isArray(r.machines) && r.machines.length === 0;
  const fromTwin = Array.isArray(r.machines) && r.machines.length > 0;
  return {
    mesIntervalMs: r.mesIntervalMs ?? local.mesIntervalMs,
    energyIntervalMs: r.energyIntervalMs ?? local.energyIntervalMs,
    machines: fromTwin ? r.machines : local.machines,
    configVersion: r.version ?? 0,
    machinesFrom: fromTwin ? 'twin' : 'local',
    note: emptyTwin ? 'ikizden gelen makine listesi boş: config.json listesi kullanılıyor' : null,
  };
}

/** The difference between two machine lists by id: { added, removed }. */
function diffMachines(before, after) {
  const a = new Set((before ?? []).map(m => m.id)), b = new Set((after ?? []).map(m => m.id));
  return { added: [...b].filter(x => !a.has(x)).sort(), removed: [...a].filter(x => !b.has(x)).sort() };
}

/** Last error per source, as the heartbeat carries it: [{ id, error, at }], newest first, capped. */
function errorList(map) {
  return [...(map ?? new Map())]
    .map(([id, e]) => ({ id: String(id).slice(0, 64), error: String(e.error ?? '').slice(0, 200), at: e.at }))
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    .slice(0, MAX_ERRORS);
}

/**
 * The heartbeat body (POST /collector/heartbeat). factoryId: the server's name for the factory.
 * The two blocks keep the names the server has always known them by.
 */
function heartbeatBody(s) {
  return {
    factoryId: s.factoryId,
    version: s.version,
    startedAt: s.startedAt,
    intervalMs: s.heartbeatMs,
    configVersion: s.configVersion ?? 0,
    configFrom: s.configFrom ?? 'local',
    mas: {
      intervalMs: s.mesIntervalMs,
      machines: (s.machines ?? []).map(m => m.id),
      lastRoundAt: s.mesLastRoundAt ?? null,
      errors: errorList(s.mesErrors),
    },
    powerhud: s.powerhud ? {
      intervalMs: s.energyIntervalMs,
      tags: (s.energyTags ?? []).map(t => t.tag),
      lastRoundAt: s.energyLastRoundAt ?? null,
      errors: errorList(s.energyErrors),
    } : null,
  };
}

/**
 * The online settings. source: { url, key, factoryId } (configSource, else the energy source's
 * tagSource); factoryId: the factory the key belongs to in the app (its UUID), else the server's
 * name for it.
 */
function createRemoteConfig({ source, factoryId: boxFactoryId, cacheFile, fetchImpl, log = () => {} }) {
  const factoryId = (source && source.factoryId) || boxFactoryId;
  const enabled = !!source && typeof source.url === 'string' && /^https:\/\//.test(source.url) && KEY_RE.test(String(source.key ?? ''));
  const readCache = () => {
    try { const c = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); return c && c.factoryId === factoryId ? c : null; } catch (_) { return null; }
  };
  const writeCache = config => {
    try { fs.writeFileSync(cacheFile, JSON.stringify({ factoryId, fetchedAt: new Date().toISOString(), config }, null, 1)); } catch (e) { log('CONFIG', `önbellek yazılamadı: ${e.message}`); }
  };

  /** { config: cleanConfig()|null, from: 'online' | 'cache' | 'local', note? } */
  async function refresh() {
    if (!enabled) return { config: null, from: 'local' };
    try {
      const res = await fetchImpl(source.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${source.key}` },
        body: JSON.stringify({ action: 'config' }),
        timeout: source.timeoutMs ?? 10000,
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`HTTP ${res.status}${json && json.error ? ` (${json.error})` : ''}`);
      if (json.factoryId !== factoryId) throw new Error(`anahtar başka bir fabrikanın (${json.factoryId})`);
      const config = cleanConfig(json);
      writeCache(config);
      return { config, from: 'online' };
    } catch (e) {
      // a file saved by an earlier version has the two intervals under their old names
      const cached = readCache();
      if (cached?.config) return { config: cleanConfig({ version: cached.config.version, poll: { intervalMs: cached.config.mesIntervalMs ?? cached.config.masIntervalMs }, powerhud: { intervalMs: cached.config.energyIntervalMs ?? cached.config.phIntervalMs }, machines: cached.config.machines }), from: 'cache', note: `ayarlar alınamadı: ${e.message}` };
      return { config: null, from: 'local', note: `ayarlar alınamadı: ${e.message}` };
    }
  }

  return { enabled, refresh };
}

export { createRemoteConfig, cleanConfig, effectiveSettings, diffMachines, errorList, heartbeatBody, MES_MS, ENERGY_MS }
