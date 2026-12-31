// A source that is read on a clock (Modbus, S7) gets the same value round after round. It is
// handed on when it changes, and otherwise once in a while so its time stays fresh: a machine that
// stands still must not send a message a second for every tag. No imports.

/**
 * @param {(tagId: string, value: any, at: string) => void} onReading
 * @param {number} refreshMs  an unchanged value is handed on again after this long
 * @returns {{ emit: (tagId, value, nowMs?, readAtMs?) => boolean, forget: (tagIds: string[]) => void }}
 *   emit: readAtMs is the time the value carries when that is not now (a file's last change)
 *   forget: the tags dropped; their next value is handed on whatever it is
 */
export function createEmitter(onReading, refreshMs = 30000) {
  const last = new Map()   // tag id → { key, at }
  return {
    emit(tagId, value, nowMs = Date.now(), readAtMs = nowMs) {
      const key = JSON.stringify([value, readAtMs === nowMs ? null : readAtMs])
      const was = last.get(tagId)
      if (was && was.key === key && nowMs - was.at < refreshMs) return false
      last.set(tagId, { key, at: nowMs })
      onReading(tagId, value, new Date(readAtMs).toISOString())
      return true
    },
    forget(tagIds) { for (const id of tagIds) last.delete(id) },
  }
}
