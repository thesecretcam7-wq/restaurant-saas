/** Coalesce focus/visibility events and let session recovery finish first. */
export function createDeferredVisibleRefresh(task: () => void, delayMs: number,
  eligible = () => document.visibilityState === 'visible' && navigator.onLine !== false) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const cancel = () => { if (timer !== undefined) clearTimeout(timer); timer = undefined }
  return {
    schedule() {
      if (!eligible()) { cancel(); return }
      if (timer !== undefined) return
      timer = setTimeout(() => { timer = undefined; if (eligible()) task() }, delayMs)
    },
    cancel,
  }
}
