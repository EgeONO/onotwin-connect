/**
 * appTags: the energy source's tag list, fetched online.
 *
 * With a tagSource ({ url, key }) on the energy source in config.json, every energy round asks
 * the collector-config function for this factory's active tags, with this collector's own key.
 * The energy source's password stays in config.json and never goes there. The list is edited
 * in the app, so a renamed or added meter needs no visit to this computer.
 *
 * Which list a round uses, in order:
 *   1. the online list, when it answers, belongs to this factory and is not empty;
 *   2. the last online list that did (kept in a file beside config.json), when the function
 *      cannot be reached;
 *   3. the local tags of config.json (no tagSource, a bad key, an empty online list, or
 *      nothing cached yet).
 * Online tag names are letters, digits and _ only: they go into the source's reading address
 * as they are. After a round the collector reports which tags the source answered.
 */
import fs from 'node:fs'

const TAG_RE = /^[A-Za-z0-9_]{1,64}$/;      // the same rule as the server's
const KEY_RE = /^ock_[A-Za-z0-9_-]{43}$/;

/**
 * May the settings be asked here, with this key? ONO's function over https with a Connect key; or
 * the plant's own server on this computer (server-kit), which also takes the collector's own token.
 * Plain http goes no further than this computer: the key would cross the network in the clear.
 */
function sourceOk(source) {
  const url = String(source?.url ?? ''), key = String(source?.key ?? '');
  if (/^https:\/\//.test(url)) return KEY_RE.test(key);
  return /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(url) && (KEY_RE.test(key) || /^[\x21-\x7e]{32,200}$/.test(key));
}
/** Is the answer about this factory? The plant's own server names it both ways: by its id at ONO and by its own name. */
const isAbout = (json, factoryId) => json.factoryId === factoryId || (typeof json.boxFactory === 'string' && json.boxFactory === factoryId);

/** Online tags as the collector keeps them: valid names, once each, { tag, label, unit }. */
function cleanTags(list) {
  const seen = new Set();
  const out = [];
  for (const t of Array.isArray(list) ? list : []) {
    const tag = typeof t?.tag === 'string' ? t.tag : null;
    if (!tag || !TAG_RE.test(tag) || seen.has(tag)) continue;
    seen.add(tag);
    out.push({ tag, label: typeof t.label === 'string' ? t.label : null, unit: typeof t.unit === 'string' ? t.unit : null });
  }
  return out;
}

/** The difference between two lists by tag: { added, removed }. */
function diffTags(before, after) {
  const a = new Set((before ?? []).map(t => t.tag)), b = new Set((after ?? []).map(t => t.tag));
  return { added: [...b].filter(t => !a.has(t)).sort(), removed: [...a].filter(t => !b.has(t)).sort() };
}

function createTagSource({ source, factoryId: boxFactoryId, localTags, cacheFile, fetchImpl, log = () => {} }) {
  const local = Array.isArray(localTags) ? localTags : [];
  // The key belongs to a factory in the app (its id, a UUID). The top-level config factoryId
  // is the server's name for the factory (a short name), which every row is labelled with, so
  // the two can differ. tagSource.factoryId names the factory in the app; without it the
  // top-level id is compared.
  const factoryId = (source && source.factoryId) || boxFactoryId;
  const wanted = !!(source && (source.url || source.key));
  const enabled = wanted && sourceOk(source);
  if (wanted && !enabled) log('ENERGY-TAGS', 'tagSource eksik ya da hatalı (https adresi ve ock_ ile başlayan anahtar gerekli): yerel liste kullanılıyor');

  const readCache = () => {
    try { const c = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); return c && c.factoryId === factoryId ? c : null; } catch (_) { return null; }
  };
  const writeCache = tags => {
    try { fs.writeFileSync(cacheFile, JSON.stringify({ factoryId, fetchedAt: new Date().toISOString(), tags }, null, 1)); } catch (e) { log('ENERGY-TAGS', `önbellek yazılamadı: ${e.message}`); }
  };
  const call = async body => {
    const res = await fetchImpl(source.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${source.key}` },
      body: JSON.stringify(body),
      timeout: source.timeoutMs ?? 10000,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`HTTP ${res.status}${json && json.error ? ` (${json.error})` : ''}`);
    return json;
  };

  /** This round's list: { tags, from: 'online' | 'cache' | 'local', note? }. */
  async function current() {
    if (!enabled) return { tags: local, from: 'local' };
    try {
      const body = await call({ action: 'tags' });
      if (!isAbout(body, factoryId)) throw new Error(`anahtar başka bir fabrikanın (${body.factoryId})`);
      const tags = cleanTags(body.tags);
      if (!tags.length) return { tags: local, from: 'local', note: 'çevrimiçi liste boş' };
      writeCache(tags);
      return { tags, from: 'online' };
    } catch (e) {
      const cached = readCache();
      const tags = cached ? cleanTags(cached.tags) : [];
      if (tags.length) return { tags, from: 'cache', note: `çevrimiçi liste alınamadı: ${e.message}` };
      return { tags: local, from: 'local', note: `çevrimiçi liste alınamadı: ${e.message}` };
    }
  }

  /** Tells the app which tags the source answered this round. Never throws. */
  async function report(results) {
    if (!enabled || !Array.isArray(results) || !results.length) return;
    try { await call({ action: 'status', results: results.slice(0, 500) }); }
    catch (e) { log('ENERGY-TAGS', `durum gönderilemedi: ${e.message}`); }
  }

  return { enabled, current, report };
}

export { createTagSource, cleanTags, diffTags, TAG_RE, KEY_RE, sourceOk, isAbout }
