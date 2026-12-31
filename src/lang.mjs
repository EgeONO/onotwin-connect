// The language the collector speaks: its page, the problems it names and the lines it logs.
// Every text is written as L(<Turkish>, <English>) where it is said. Turkish until one is chosen,
// so a collector that ran before this file existed changes nothing. The choice is kept beside
// config.json (collector-ui.json), not in it: a first collector's file is never rewritten.
// No dependencies.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const LANGUAGES = ['tr', 'en']
const FILE = 'collector-ui.json'
let language = 'tr'
let chosen = false

export const L = (tr, en) => (language === 'en' ? en : tr)
export const getLanguage = () => ({ language, chosen })

/** Sets the language for this run; anything but a known one is refused. */
export function setLanguage(value) {
  if (!LANGUAGES.includes(value)) return false
  language = value
  chosen = true
  return true
}

/** The choice saved beside the settings, if there is one. */
export function loadLanguage(dir) {
  try { return setLanguage(JSON.parse(readFileSync(join(dir, FILE), 'utf8')).language) } catch { return false }
}

export function saveLanguage(dir) {
  writeFileSync(join(dir, FILE), `${JSON.stringify({ language }, null, 2)}\n`)
}
