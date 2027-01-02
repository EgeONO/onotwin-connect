// Where the setup page listens. Its port may be another program's (18880 is nobody's by right), and
// a person who has just installed Connect has no page to change it on. So when the port is taken the
// page opens on the next free one, always on 127.0.0.1.
//
// The port it moved to is kept beside the settings (collector-page.json) and is the first one tried
// at the next start: the address stays the same, and Connect does not take the first port away from
// the other program by being quicker after a restart. A port written in config.json (ui.port) is
// always tried first: that one was asked for.
// No dependencies.
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_API_PORT, DEFAULT_LOCAL_PORT } from './config.mjs'

const FILE = 'collector-page.json'
const NEXT = 30   // how many ports after the wanted one are tried before Windows picks any free one

/** The port cannot be had: in use, or kept by Windows for something else (that one says EACCES). */
export const isTaken = e => e?.code === 'EADDRINUSE' || e?.code === 'EACCES'

const isPort = p => Number.isInteger(p) && p >= 1 && p <= 65535

/** { port, wanted } of the last time the page had to move, or null. */
export function readMoved(dataDir) {
  try {
    const { port, wanted } = JSON.parse(readFileSync(join(dataDir, FILE), 'utf8'))
    return isPort(port) && isPort(wanted) ? { port, wanted } : null
  } catch { return null }
}

/**
 * The ports to try, in order. Never one that an output of Connect itself is set to: the page opens
 * first and would take it. 0, the last, is any free port.
 * @param {object} o
 * @param {number} o.wanted          ui.port, or the usual one
 * @param {boolean} o.asked          ui.port is written in the settings
 * @param {{ port: number, wanted: number } | null} o.moved
 * @param {object | null} o.raw      the settings file as read
 */
export function pagePorts({ wanted, asked, moved, raw }) {
  const own = new Set([DEFAULT_LOCAL_PORT, DEFAULT_API_PORT, raw?.local?.port, raw?.api?.port])
  const before = moved && moved.wanted === wanted && !own.has(moved.port) ? [moved.port] : []
  const next = Array.from({ length: NEXT }, (_, i) => wanted + 1 + i).filter(p => isPort(p) && !own.has(p))
  return [...new Set([...(asked ? [wanted, ...before] : [...before, wanted]), ...next, 0])]
}

/**
 * Opens the page on the first port it can have. Any other reason it cannot open is thrown at once.
 * @param {object} o
 * @param {(port: number) => Promise<{ port: number, url: string }>} o.start   startPage with everything but the port
 * @param {string} o.dataDir
 * @returns {Promise<object>} what `start` returned
 */
export async function openPage({ start, wanted, asked, raw, dataDir }) {
  let run = null, last = null
  for (const port of pagePorts({ wanted, asked, moved: readMoved(dataDir), raw })) {
    try { run = await start(port); break } catch (e) { if (!isTaken(e)) throw e; last = e }
  }
  if (!run) throw last
  // a folder that cannot be written costs the memory, not the page
  try {
    if (run.port === wanted) rmSync(join(dataDir, FILE), { force: true })
    else writeFileSync(join(dataDir, FILE), `${JSON.stringify({ port: run.port, wanted }, null, 2)}\n`)
  } catch { /* the next start looks again */ }
  return run
}

/** Is the program at this port another Connect? Two that read the same sources send everything twice. */
export async function isConnect(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000), redirect: 'error' })
    return (await res.text()).includes('name="collector-token"')
  } catch { return false }
}
