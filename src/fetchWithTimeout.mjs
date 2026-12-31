// The modules carried over from the first collector were written for node-fetch. Two things it
// did that Node's own fetch does not:
//   - the `timeout` option: without it a source that hangs would stall its loop for good;
//   - errors that say what went wrong. Node's fetch says only "fetch failed" and keeps the reason
//     in `cause`. These messages reach the error log, the heartbeat and the tag report, so they
//     keep the first collector's wording: "request to <url> failed, reason: <why>" and
//     "network timeout at: <url>".
export const DEFAULT_TIMEOUT_MS = 10000

export function withTimeout(fetchImpl = globalThis.fetch) {
  return async (url, { timeout, ...init } = {}) => {
    const signal = AbortSignal.timeout(Number(timeout) > 0 ? Number(timeout) : DEFAULT_TIMEOUT_MS)
    try {
      return await fetchImpl(url, { ...init, signal })
    } catch (e) {
      if (signal.aborted) throw new Error(`network timeout at: ${url}`, { cause: e })
      const why = e?.cause?.message || e?.cause?.code
      if (e instanceof TypeError && why) throw new Error(`request to ${url} failed, reason: ${why}`, { cause: e })
      throw e
    }
  }
}
