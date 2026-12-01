import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ActiveVisit, LiveEventHandler } from '../src/types'
import { listeners, orders, ordersPage, settle, stubBrowser, withEvent } from './liveHarness'

beforeEach(() => {
  vi.resetModules()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

it('shares channel transports and isolates refreshes and teardown across frames', async () => {
  const requests = stubBrowser()
  vi.stubGlobal('CSS', { escape: (value: string) => value })
  vi.stubGlobal('document', { ...document, querySelector: () => null })
  const { router, createRouter } = await import('../src/index')
  const { configureLive } = await import('../src/live')
  const { page } = await import('../src/page')
  const { trackPropRefresh, untrackPropRefresh } = await import('../src/propRefreshes')
  const first = createRouter('first')
  const second = createRouter('second')
  let handler: LiveEventHandler = () => {}
  const unsubscribe = vi.fn()
  const subscribe = vi.fn((_channel, deliver: LiveEventHandler) => {
    handler = deliver
    return unsubscribe
  })

  router.init({
    initialPage: ordersPage(),
    swapComponent: () => Promise.resolve(),
    resolveComponent: (name) => name,
  })
  configureLive({ transport: { subscribeToChannel: subscribe }, throttle: 0 })

  for (const [frame, name] of [
    [first, 'first'],
    [second, 'second'],
  ] as const) {
    frame.init({
      initialPage: ordersPage({
        url: `/orders/${name}`,
        props: { order: name },
        liveProps: { order: listeners(orders, 'OrderUpdated') },
      }),
      swapComponent: () => Promise.resolve(),
      resolveComponent: (component) => component,
    })
  }
  await settle()
  requests.length = 0

  expect(subscribe).toHaveBeenCalledOnce()

  const visit = {
    id: 'first-refresh',
    frame: 'first',
    url: new URL('http://localhost/orders/first'),
    only: ['order'],
    except: [],
    reset: [],
  } as ActiveVisit
  trackPropRefresh(visit)
  handler(withEvent('OrderUpdated', { props: { order: 'broadcast' } }))
  await settle()

  expect(page.get('first').props.order).toBe('first')
  expect(page.get('second').props.order).toBe('broadcast')
  expect(requests).toHaveLength(0)

  untrackPropRefresh(visit)
  await settle()
  expect(requests).toHaveLength(1)
  expect(requests[0].url).toBe('http://localhost/orders/first')
  expect(requests[0].headers['X-Inertia-Frame']).toBe('first')

  first.destroy()
  expect(unsubscribe).not.toHaveBeenCalled()
  second.destroy()
  expect(unsubscribe).toHaveBeenCalledOnce()
})

it('drops queued reloads when a frame navigates to another page with the same live prop', async () => {
  const requests = stubBrowser()
  vi.stubGlobal('CSS', { escape: (value: string) => value })
  vi.stubGlobal('document', { ...document, querySelector: () => null })
  const { createRouter } = await import('../src/index')
  const { configureLive } = await import('../src/live')
  const { page } = await import('../src/page')
  const frame = createRouter('nested')
  let handler: LiveEventHandler = () => {}

  configureLive({
    transport: {
      subscribe: (_channel, _event, deliver) => {
        handler = deliver
        return () => {}
      },
    },
    throttle: 0,
  })
  frame.init({
    initialPage: ordersPage({ props: { order: 'first' }, liveProps: { order: listeners(orders, 'OrderUpdated') } }),
    swapComponent: () => Promise.resolve(),
    resolveComponent: (component) => component,
  })
  await settle()
  requests.length = 0

  handler(null)
  await page.set(
    { ...page.get('nested'), component: 'Other', url: '/other', props: { order: 'other' } },
    { preserveScroll: true },
    'nested',
  )
  await settle()

  expect(requests).toHaveLength(0)
  frame.destroy()
})

it('unsubscribes if a synchronous broadcast destroys its frame during subscription', async () => {
  stubBrowser()
  vi.stubGlobal('CSS', { escape: (value: string) => value })
  const { createRouter } = await import('../src/index')
  const { configureLive } = await import('../src/live')
  const frame = createRouter('nested')
  vi.stubGlobal('document', {
    ...document,
    querySelector: () => null,
    dispatchEvent: (event: Event) => {
      if (event.type === 'inertia:live') frame.destroy()
      return true
    },
  })
  const unsubscribe = vi.fn()
  configureLive({
    subscribe: (_channel, _event, handler) => {
      handler(null)
      return unsubscribe
    },
  })

  frame.init({
    initialPage: ordersPage({ props: { order: 'first' }, liveProps: { order: listeners(orders, 'OrderUpdated') } }),
    swapComponent: () => Promise.resolve(),
    resolveComponent: (component) => component,
  })

  expect(unsubscribe).toHaveBeenCalledOnce()
  await settle()
})
