import { expect, it, vi } from 'vitest'
import { prefetchedRequests } from '../src/prefetched'
import type { ActiveVisit, InFlightPrefetch } from '../src/types'

it('interrupts cached visits only in the originating frame', () => {
  const firstCancel = vi.fn()
  const secondCancel = vi.fn()
  const visit = (id: string, onCancel: () => void) =>
    ({
      id,
      url: new URL('http://localhost/test'),
      async: false,
      onStart: vi.fn(),
      onCancel,
      onFinish: vi.fn(),
    }) as ActiveVisit
  const first = visit('first', firstCancel)
  const second = visit('second', secondCancel)
  const pending = (params: ActiveVisit): InFlightPrefetch => ({
    params,
    response: new Promise(() => {}),
    staleTimestamp: null,
    inFlight: true,
  })

  prefetchedRequests.use(pending(first), first, 'first-frame')
  prefetchedRequests.use(pending(second), second, 'second-frame')

  prefetchedRequests.interruptInFlight({ async: false, frame: 'first-frame' })
  expect(firstCancel).toHaveBeenCalledOnce()
  expect(secondCancel).not.toHaveBeenCalled()

  prefetchedRequests.interruptInFlight({ async: false, frame: 'second-frame' })
  expect(secondCancel).toHaveBeenCalledOnce()
})
