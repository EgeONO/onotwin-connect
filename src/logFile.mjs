// A log file that cannot fill the disk: lines are appended, and when the file passes its limit
// it becomes "<name>.1" (the one before it is dropped) and a new file starts. So a log takes at
// most twice its limit. Writing never throws: the log must never stop the collector.
import { appendFileSync, renameSync, statSync } from 'node:fs'

export const DEFAULT_LOG_BYTES = 5 * 1024 * 1024

/**
 * @param {string} file
 * @param {{ maxBytes?: number }} [o]
 * @returns {(line: string) => void} writes one line (a newline is added when missing)
 */
export function createLogFile(file, { maxBytes = DEFAULT_LOG_BYTES } = {}) {
  let size = null   // not known until the first write
  return line => {
    try {
      const text = line.endsWith('\n') ? line : `${line}\n`
      if (size === null) { try { size = statSync(file).size } catch { size = 0 } }
      if (size + Buffer.byteLength(text) > maxBytes && size > 0) {
        renameSync(file, `${file}.1`)
        size = 0
      }
      appendFileSync(file, text)
      size += Buffer.byteLength(text)
    } catch { size = null /* ask the disk again next time */ }
  }
}
