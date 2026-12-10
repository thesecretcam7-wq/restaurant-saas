type RefreshAuth = {
  initialize(): Promise<unknown>
  startAutoRefresh(): Promise<void>
  stopAutoRefresh(): Promise<void>
}

/** Serialize lifecycle transitions: concurrent SDK starts can orphan a ticker. */
export function createRefreshLifecycle(auth: RefreshAuth) {
  let desired = false
  let applied: boolean | undefined
  let pending: Promise<void> | undefined

  function setActive(active: boolean): Promise<void> {
    desired = active
    if (pending) return pending
    if (applied === desired) return Promise.resolve()

    let completed = false
    pending = Promise.resolve().then(async () => {
      // SDK initialization installs its visibility listener. Take ownership only
      // afterwards, so it cannot install another listener/ticker over ours.
      await auth.initialize()
      while (applied !== desired) {
        const next = desired
        if (next) await auth.startAutoRefresh()
        else await auth.stopAutoRefresh()
        applied = next
      }
      completed = true
    }).catch(() => {
      applied = undefined // A later lifecycle event may retry; no retry loop.
    }).finally(() => {
      pending = undefined
      // An event can arrive between the last await and this completion handler.
      if (completed && applied !== desired) void setActive(desired)
    })
    return pending
  }
  return setActive
}
