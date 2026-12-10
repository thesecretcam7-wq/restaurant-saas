import { afterEach, expect, it, vi } from 'vitest'
import { createDeferredVisibleRefresh } from '../deferred-visible-refresh'
afterEach(() => vi.useRealTimers())
it('coalesces paired return events, staggers work and cancels hidden or unmounted work', async () => {
  vi.useFakeTimers()
  let visible = true
  const orders = vi.fn(), menu = vi.fn()
  const orderTask = createDeferredVisibleRefresh(orders, 350, () => visible), menuTask = createDeferredVisibleRefresh(menu, 1500, () => visible)
  for (let i = 0; i < 10; i++) { orderTask.schedule(); menuTask.schedule() }
  await vi.advanceTimersByTimeAsync(350)
  expect(orders).toHaveBeenCalledTimes(1); expect(menu).not.toHaveBeenCalled()
  visible = false; menuTask.schedule()
  await vi.advanceTimersByTimeAsync(2000); expect(menu).not.toHaveBeenCalled()
  visible = true; menuTask.schedule(); menuTask.cancel()
  await vi.advanceTimersByTimeAsync(2000); expect(menu).not.toHaveBeenCalled()
})
