// What runs, and from which settings. Starts the engine from config.json and, when the page
// saves new settings, replaces it: check, stop the old one, start the new one, and only then
// write the file. If the new one cannot start the old one runs again and the file is untouched.
import { L, getLanguage, setLanguage, saveLanguage } from './lang.mjs'
import { existsSync, copyFileSync, writeFileSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { checkConfig, readJsonFile, fromFirstCollector } from './config.mjs'
import { redact, restore } from './pageSecrets.mjs'
import { machineRow, ROW_FIELDS, REQUIRED_FIELDS, NO_CONSTANT } from './onoRow.mjs'

export const DEFAULT_PAGE_PORT = 18880

/** The page's own settings (config.json "ui"): { enabled, port } and what is wrong with them. */
export function pageSettings(raw) {
  const ui = raw && typeof raw === 'object' && raw.ui && typeof raw.ui === 'object' ? raw.ui : {}
  const port = ui.port ?? DEFAULT_PAGE_PORT
  const errors = Number.isInteger(port) && port >= 1 && port <= 65535 ? [] : [L('ui.port: 1 ile 65535 arasında bir tam sayı gerekli', 'ui.port: A whole number between 1 and 65535 is needed')]
  return { enabled: ui.enabled !== false, port, errors }
}

/**
 * @param {object} o
 * @param {string} o.cfgPath
 * @param {string} o.version
 * @param {Function} o.log
 * @param {Function} o.say
 * @param {Function} o.startEngine  ({ config, dataDir, version, log, say }) => Promise<engine>
 */
export function createController({ cfgPath, version, log, say, startEngine }) {
  const dataDir = dirname(cfgPath)
  // phase: 'setup' (no file yet) · 'invalid' (the file has errors) · 'failed' (could not start) · 'running'
  const st = { phase: 'setup', raw: null, errors: [], warnings: [], engine: null, changedAt: null, page: null }
  let busy = Promise.resolve()   // one change at a time
  const serial = fn => { const next = busy.then(fn, fn); busy = next.catch(() => {}); return next }

  const start = config => startEngine({ config, dataDir, version, log, say })

  async function boot() {
    if (!existsSync(cfgPath)) { st.phase = 'setup'; return st.phase }
    try { st.raw = readJsonFile(cfgPath) } catch (e) {
      st.phase = 'invalid'; st.errors = [L(`${cfgPath} okunamadı: ${e.message}`, `${cfgPath} could not be read: ${e.message}`)]
      return st.phase
    }
    const { config, errors, warnings } = checkConfig(st.raw)
    st.warnings = warnings
    const page = pageSettings(st.raw)
    st.errors = [...errors, ...page.errors]
    if (st.errors.length) { st.phase = 'invalid'; return st.phase }
    try { st.engine = await start(config); st.phase = 'running' } catch (e) { st.phase = 'failed'; st.errors = [e.message] }
    return st.phase
  }

  /** A file in the first collector's format is shown, never rewritten: its own program must still read it. */
  const readOnly = () => !!fromFirstCollector(st.raw)

  function snapshot() {
    return {
      version, configPath: cfgPath, phase: st.phase, errors: st.errors, warnings: st.warnings,
      readOnly: readOnly(), changedAt: st.changedAt, page: st.page,
      status: st.engine ? st.engine.status() : null,
    }
  }

  /** The settings as the page may see them. */
  function settings() {
    // the fields a machine's row can carry, for the page's forms
    const meta = { fields: Object.keys(ROW_FIELDS), required: REQUIRED_FIELDS, noConstant: [...NO_CONSTANT] }
    if (!st.raw) return { exists: false, readOnly: false, config: null, meta }
    if (readOnly()) return { exists: true, readOnly: true, config: null, meta }
    return { exists: true, readOnly: false, config: redact(st.raw), meta }
  }

  /** Checks what the page sent, saved secrets filled in. Changes nothing. */
  function check(candidate) {
    const { config: full, errors: secretErrors } = restore(candidate, st.raw)
    const { config, errors, warnings } = checkConfig(full)
    // the page may have moved (pagePort.mjs): an output cannot have the port it is on now
    const at = st.page?.port
    const onPage = [['local', config?.local], ['api', config?.api]]
      .filter(([name, o]) => at && o?.enabled && o.port === at && !errors.some(e => e.startsWith(`${name}.port: `)))
      .map(([name]) => L(`${name}.port: Kurulum ekranı bu portta açık; başka bir port seçin`, `${name}.port: The setup page is open on this port; choose another one`))
    return { full, config, errors: [...secretErrors, ...errors, ...onPage, ...pageSettings(full).errors], warnings }
  }

  function writeFile(raw) {
    if (existsSync(cfgPath)) copyFileSync(cfgPath, join(dataDir, 'config.backup.json'))
    const tmp = `${cfgPath}.tmp`
    writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`)
    renameSync(tmp, cfgPath)
  }

  /**
   * Makes new settings the running ones. { ok, errors, warnings, restored, down }. `down` names the
   * outputs that could not open (a taken port): the settings are saved and everything else runs.
   * `replace` says the candidate is a whole file (loaded from disk by the user), which may take
   * the place of a first collector's file; anything else never touches one.
   */
  const apply = (candidate, { replace = false } = {}) => serial(async () => {
    if (readOnly() && !replace) return { ok: false, errors: [L('Bu ayar dosyası ilk toplayıcının biçiminde; bu ekrandan değiştirilmez', 'This settings file is in the format of the first collector; it is not changed from this page')], warnings: [] }
    const { full, config, errors, warnings } = check(candidate)
    if (errors.length) return { ok: false, errors, warnings }
    const before = st.engine ? checkConfig(st.raw).config : null
    if (st.engine) { say(L('Ayarlar değişti: Connect yeniden başlatılıyor', 'Settings changed: Restarting Connect')); await st.engine.stop(); st.engine = null }
    let engine
    try {
      engine = await start(config)
      writeFile(full)
    } catch (e) {
      await engine?.stop().catch(() => {})
      log(L('AYAR', 'SETTINGS'), L(`yeni ayarlar uygulanamadı: ${e.message}`, `new settings could not be applied: ${e.message}`))
      // the old settings run again; the file was not changed
      let restored = false
      if (before) {
        try { st.engine = await start(before); restored = true } catch (again) { st.phase = 'failed'; st.errors = [again.message] }
      }
      return { ok: false, errors: [L(`Yeni ayarlar başlatılamadı: ${e.message}`, `The new settings could not start: ${e.message}`)], warnings, restored }
    }
    Object.assign(st, { engine, raw: full, phase: 'running', errors: [], warnings, changedAt: new Date().toISOString() })
    say(L('Yeni ayarlar uygulandı ve config.json dosyasına yazıldı', 'New settings applied and written to config.json'))
    const now = engine.status()
    return { ok: true, errors: [], warnings, down: ['local', 'api'].filter(k => now[k]?.enabled && !now[k].open) }
  })

  /** The row a machine would send now, from the values being read: { row } or { problem }. */
  function previewRow(machine) {
    if (!st.engine) return { problem: L('Connect çalışmıyor', 'Connect is not running') }
    // only what a row can carry, in a form machineRow can read
    const fields = Object.fromEntries(Object.entries(machine?.fields && typeof machine.fields === 'object' ? machine.fields : {})
      .filter(([name, spec]) => ROW_FIELDS[name] && spec && typeof spec === 'object' && ('tag' in spec || 'value' in spec)))
    return machineRow({ id: String(machine?.id ?? ''), sectionId: null, sectionLabel: null, fields }, st.engine.latest, { factoryId: L('önizleme', 'preview') })
  }

  /** A source as the page sent it, with its saved secrets, for a one-off look at what it offers. */
  function sourceForDiscovery(source) {
    const { config, errors } = restore({ sources: [source] }, st.raw)
    return { source: config.sources[0], errors }
  }

  /**
   * The language of the page, the problems and the log from now on. What the settings check said
   * at start is said again in the new one; a source's own last error follows at its next try.
   */
  function chooseLanguage(value) {
    if (!setLanguage(value)) return { ok: false }
    try { saveLanguage(dataDir) } catch (e) { log(L('AYAR', 'SETTINGS'), e.message) }
    if (st.raw && (st.phase === 'running' || st.phase === 'invalid')) {
      const { errors, warnings } = checkConfig(st.raw)
      st.warnings = warnings
      if (st.phase === 'invalid') st.errors = [...errors, ...pageSettings(st.raw).errors]
    }
    return { ok: true, language: value }
  }

  /** Where the page is: { port, wanted, connect }. `connect`: another Connect holds the wanted port. */
  const setPage = page => { st.page = page }

  const stop = () => serial(async () => { await st.engine?.stop(); st.engine = null })

  return { boot, snapshot, settings, check, apply, previewRow, sourceForDiscovery, setPage, stop, language: getLanguage, chooseLanguage, dataDir, phase: () => st.phase, raw: () => st.raw }
}
