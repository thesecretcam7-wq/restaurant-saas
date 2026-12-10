type Entry = { controller: AbortController; users: number; settled: boolean; promise: Promise<unknown> }

/** Share only simultaneous reads, never cache completed financial results. */
export function createReadFlight(limit = 256) {
  const pending = new Map<string, Entry>()
  return function read<T>(key: string, load: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal, timeoutMs = 20_000): Promise<T> {
    signal?.throwIfAborted()
    let entry = pending.get(key)
    if (!entry || entry.controller.signal.aborted) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      const created: Entry = { controller, users: 0, settled: false, promise: Promise.resolve() }
      controller.signal.addEventListener('abort', () => {
        clearTimeout(timer)
        if (pending.get(key) === created) pending.delete(key)
      }, { once: true })
      created.promise = Promise.resolve().then(() => { controller.signal.throwIfAborted(); return load(controller.signal) }).finally(() => {
        created.settled = true
        clearTimeout(timer)
        if (pending.get(key) === created) pending.delete(key)
      })
      // All consumers may leave before the underlying fetch rejects.
      void created.promise.catch(() => {})
      if (pending.size < limit) pending.set(key, created)
      entry = created
    }
    const shared = entry
    shared.users++
    return new Promise<T>((resolve, reject) => {
      let done = false
      const finish = (ok: boolean, value: unknown) => {
        if (done) return
        done = true
        signal?.removeEventListener('abort', abort)
        shared.controller.signal.removeEventListener('abort', timedOut)
        if (--shared.users === 0 && !shared.settled) shared.controller.abort()
        if (ok) resolve(value as T)
        else reject(value)
      }
      const abort = () => finish(false, signal?.reason || new DOMException('Aborted', 'AbortError'))
      const timedOut = () => finish(false, new DOMException('Read deadline exceeded', 'AbortError'))
      signal?.addEventListener('abort', abort, { once: true })
      shared.controller.signal.addEventListener('abort', timedOut, { once: true })
      shared.promise.then(value => finish(true, value), error => finish(false, error))
      if (signal?.aborted) abort()
      else if (shared.controller.signal.aborted) timedOut()
    })
  }
}
