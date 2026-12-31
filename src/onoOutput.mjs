// The OnoTwin server output: once a round, each machine's latest values as one row, sent only
// when something changed or the hour turned. Never a row a message. No dependencies (global fetch).
import { L } from './lang.mjs'
import { machineRow, rowChanged } from './onoRow.mjs'

export function createOnoOutput({ ono, latest, fetchImpl = fetch, log = () => {}, say = () => {}, clock = () => new Date() }) {
  const machines = ono.machines.filter(m => !m.missing.length)
  const sent = new Map()        // machine id → { row, hour }: moved only after the server took the row
  const problems = new Map()    // machine id → last problem, so each is said once

  function note(id, problem) {
    if (problems.get(id) === problem) return
    if (problem) { problems.set(id, problem); log(`ONO:${id}`, problem) }
    else if (problems.delete(id)) say(L(`${id}: Yeniden gönderiliyor`, `${id}: Sending again`))
  }

  async function post(row) {
    const res = await fetchImpl(`${ono.url}/collect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ono.token}` },
      body: JSON.stringify(row),
      signal: AbortSignal.timeout(10000),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`)
    }
  }

  async function round() {
    const counts = { sent: 0, skipped: 0, waiting: 0, errors: 0 }
    for (const m of machines) {
      const now = clock()
      const { row, problem } = machineRow(m, latest, { factoryId: ono.factoryId, now })
      if (problem) { counts.waiting++; note(m.id, problem); continue }
      if (!rowChanged(sent.get(m.id), row, now)) { counts.skipped++; note(m.id, null); continue }
      try {
        await post(row)
        sent.set(m.id, { row, hour: now.getUTCHours() })
        counts.sent++
        note(m.id, null)
      } catch (e) {
        counts.errors++
        note(m.id, L(`gönderilemedi: ${e.message}`, `could not send: ${e.message}`))
      }
    }
    return counts
  }

  return { round, machines, problems }
}
