import { get, toPath } from 'es-toolkit/compat'
import { eventHandler } from './eventHandler'
import { fireLiveEvent } from './events'
import { liveChannelKey } from './liveChannel'
import { setPathPreservingIdentity } from './objectUtils'
import { page as currentPage } from './page'
import { propRefreshes } from './propRefreshes'
import type { Router } from './router'
import { socketId } from './socketId'
import {
  AnyLiveTransport,
  LiveChannel,
  LiveChannelTransport,
  LiveEnvelope,
  LiveEventHandler,
  LiveOption,
  LiveOptions,
  LiveProp,
  LiveTransport,
  Page,
} from './types'
import { visibility } from './visibility'

const DEFAULT_THROTTLE = 1000

/**
 * How long to keep gathering props before sending the first request of a burst.
 * Long enough for the frames of one server action, which arrive as separate
 * tasks a few milliseconds apart, and short enough to go unnoticed.
 */
const COLLECT_WINDOW = 32

/**
 * Zero the moment the throttle window has elapsed, and zero for a prop that has
 * never been flushed.
 */
export const throttleWait = (throttle: number, flushedAt: number | undefined, now: number): number => {
  return Math.max(0, throttle - (now - (flushedAt ?? -Infinity)))
}

/**
 * Keyed by `subscriptionKey`, which is what the transport is asked to subscribe
 * to.
 */
type Subscription = {
  channel: LiveChannel
  event: string
  props: Set<string>
}

const subscriptionKey = (channel: LiveChannel, event: string): string => `${liveChannelKey(channel)}::${event}`

/**
 * Compared the way `pendingDeferredProps` compares its own, since a partial
 * reload replaces the page object without changing which page it is.
 */
const pageKey = (page: Page): string => `${page.component}::${page.url}`

const isTransport = (live: LiveOption): live is AnyLiveTransport => {
  return (
    typeof (live as LiveTransport).subscribe === 'function' ||
    typeof (live as LiveChannelTransport).subscribeToChannel === 'function'
  )
}

const isChannelTransport = (transport: AnyLiveTransport): transport is LiveChannelTransport => {
  return typeof (transport as LiveChannelTransport).subscribeToChannel === 'function'
}

const envelope = (payload: unknown): LiveEnvelope['__inertia'] =>
  (payload as LiveEnvelope | null | undefined)?.__inertia

/**
 * Keyed by prop dot path. A payload that carries none, or that isn't an object
 * at all, reads as an empty set, which leaves every prop of the subscription to
 * reload as it always has.
 */
const propValues = (payload: unknown): Record<string, unknown> => {
  const props = envelope(payload)?.props

  return props && typeof props === 'object' ? props : {}
}

/**
 * The event name a channel transport's message carries, unless the transport
 * reads it from somewhere of its own.
 */
const liveEventName = (payload: unknown): string | undefined => envelope(payload)?.event

/**
 * Every page swap diffs the server's live props against the active
 * subscriptions, and an incoming event marks the props it feeds for reload in
 * one throttled partial request.
 */
class LiveFrame {
  protected liveProps: Record<string, LiveProp> = {}
  protected subscriptions = new Map<string, Subscription>()
  protected unsubscribers = new Map<string, VoidFunction>()
  protected dirty = new Set<string>()
  protected flushedAt = new Map<string, number>()
  protected pending: { at: number; timeoutId: number } | null = null
  protected incoming = new Map<string, unknown>()
  protected incomingPage: string | null = null
  protected pendingWrite: number | null = null
  protected disposed = false

  constructor(
    protected readonly router: Router,
    protected readonly transport: AnyLiveTransport,
    protected readonly throttle: number,
    protected readonly pauseWhenHidden: boolean,
  ) {}

  public reconnect(): void {
    Object.keys(this.liveProps)
      .filter((prop) => this.isRequested(prop))
      .forEach((prop) => this.markDirty(prop, { force: true }))
    this.scheduleFlush()
  }

  public destroy(): void {
    this.disposed = true
    this.clearTimeout()
    if (this.pendingWrite !== null) {
      window.clearTimeout(this.pendingWrite)
      this.pendingWrite = null
    }
    this.unsubscribers.forEach((unsubscribe) => unsubscribe())
    this.unsubscribers.clear()
    this.subscriptions.clear()
    this.dirty.clear()
    this.incoming.clear()
  }

  /**
   * A hidden tab is not worth a request, while a value a broadcast already
   * delivered is free to apply either way.
   */
  protected isPaused(): boolean {
    return this.pauseWhenHidden && visibility.isHidden()
  }

  public sync(page: Page): void {
    if (this.disposed) {
      return
    }

    const transport = this.transport

    this.liveProps = page.liveProps ?? {}

    // Queued values and reloads belong to the page on which they arrived.
    if (this.incomingPage !== pageKey(page)) {
      this.incoming.clear()
      this.dirty.clear()
      this.clearTimeout()
      this.flushedAt.clear()
      this.incomingPage = pageKey(page)
    }

    const desired = new Map<string, Subscription>()

    Object.entries(this.liveProps).forEach(([prop, entry]) => {
      entry.listeners.forEach(({ channel, events }) => {
        events.forEach((event) => {
          const key = subscriptionKey(channel, event)
          const existing = desired.get(key)

          if (existing) {
            existing.props.add(prop)
          } else {
            desired.set(key, { channel, event, props: new Set([prop]) })
          }
        })
      })
    })

    // Replace the index before touching the transport, so an event delivered
    // synchronously from `subscribe()` already resolves to its subscription
    this.subscriptions = desired

    const wanted = this.pendingSubscriptions(transport, desired)

    // Subscribe before unsubscribing so refcounted transports keep shared
    // channels alive while the event set changes.
    wanted.forEach((subscribe, key) => {
      if (this.disposed || this.unsubscribers.has(key)) {
        return
      }

      const unsubscribe = subscribe()
      if (this.disposed) {
        unsubscribe()
      } else {
        this.unsubscribers.set(key, unsubscribe)
      }
    })

    this.unsubscribers.forEach((unsubscribe, key) => {
      if (!wanted.has(key)) {
        unsubscribe()
        this.unsubscribers.delete(key)
      }
    })

    this.dirty.forEach((prop) => {
      if (!(prop in this.liveProps)) {
        this.dirty.delete(prop)
      }
    })

    this.incoming.forEach((_value, prop) => {
      if (!(prop in this.liveProps)) {
        this.incoming.delete(prop)
      }
    })
  }

  /**
   * Keyed by what the transport holds: one entry per channel for a channel
   * transport, which cannot route events of its own, and one per channel and
   * event for a transport that can.
   */
  protected pendingSubscriptions(
    transport: AnyLiveTransport,
    desired: Map<string, Subscription>,
  ): Map<string, () => VoidFunction> {
    const pending = new Map<string, () => VoidFunction>()

    if (isChannelTransport(transport)) {
      desired.forEach(({ channel }) => {
        pending.set(liveChannelKey(channel), () => this.subscribeToChannel(transport, channel))
      })

      return pending
    }

    desired.forEach(({ channel, event }, key) => {
      pending.set(key, () => transport.subscribe(channel, event, (payload) => this.handleEvent(key, payload)))
    })

    return pending
  }

  protected subscribeToChannel(transport: LiveChannelTransport, channel: LiveChannel): VoidFunction {
    const readEvent = transport.eventName?.bind(transport) ?? liveEventName

    return transport.subscribeToChannel(channel, (payload) => {
      const event = readEvent(payload)

      if (event === undefined) {
        return
      }

      // Routed back through the same index an event transport resolves
      // against, so the props a subscription feeds stay its own
      this.handleEvent(subscriptionKey(channel, event), payload)
    })
  }

  protected handleEvent(key: string, payload: unknown): void {
    const subscription = this.subscriptions.get(key)

    if (!subscription) {
      return
    }

    // A broadcaster that cannot exclude a connection says which one caused the
    // event instead, so the client that caused it drops its own
    const origin = envelope(payload)?.socketId

    if (typeof origin === 'string' && origin === socketId.resolve()) {
      return
    }

    const props = Array.from(subscription.props).filter((prop) => this.isRequested(prop))

    if (props.length === 0) {
      return
    }

    const cancelled = !fireLiveEvent({
      props,
      channel: subscription.channel,
      event: subscription.event,
      payload,
      frame: this.router.frame,
    })

    if (cancelled) {
      return
    }

    // The manifest is the whitelist. Only the props this subscription feeds can
    // be written, so a payload can never reach a prop the event has no say over.
    const values = propValues(payload)
    let received = false

    props.forEach((prop) => {
      // A request already claims this prop and read the database after the
      // broadcast did, so let the reload win and drop the value.
      const usable = prop in values && !propRefreshes.isRefreshing(prop, this.router.frame)

      if (usable) {
        // A value supersedes a reload this prop was still queued for
        this.dirty.delete(prop)
        this.incoming.set(prop, values[prop])
        received = true

        return
      }

      this.incoming.delete(prop)
      this.markDirty(prop)
    })

    this.scheduleFlush()

    if (received) {
      this.scheduleWrite()
    }
  }

  /**
   * A prop the page has, or a request is still fetching, such as a deferred
   * prop on its way. An optional prop nobody asked for stays out of the page,
   * even though the server sends its listeners along.
   */
  protected isRequested(prop: string): boolean {
    return (
      get(currentPage.get(this.router.frame).props, prop) !== undefined ||
      propRefreshes.isRefreshing(prop, this.router.frame)
    )
  }

  /**
   * Every write replaces the history entry, and one per event trips the
   * browser's rate limit, so a burst of events becomes a single write.
   */
  protected scheduleWrite(): void {
    if (this.pendingWrite !== null || typeof window === 'undefined') {
      return
    }

    this.pendingWrite = window.setTimeout(() => {
      this.pendingWrite = null
      this.write()
    }, COLLECT_WINDOW)
  }

  protected write(): void {
    const values = Array.from(this.incoming.entries())

    this.incoming.clear()

    // `sync()` prunes values whose prop left the manifest, so a burst can be
    // emptied out before it ever gets written
    if (values.length === 0) {
      return
    }

    // Ancestors first. `setPathPreservingIdentity` rebuilds every container
    // along the path, so writing `order` after `order.total` would rebuild
    // `order` from the payload and lose the narrower write.
    values.sort(([a], [b]) => toPath(a).length - toPath(b).length)

    this.router.replace({
      preserveScroll: true,
      preserveState: true,
      preserveFlash: true,
      props: (props) => values.reduce((carry, [path, value]) => setPathPreservingIdentity(carry, path, value), props),
    })
  }

  /**
   * Forcing a prop clears the throttle debt it owes, and nothing else. It stays
   * that prop's business, so forcing one never lets another skip its throttle.
   */
  protected markDirty(prop: string, { force = false }: { force?: boolean } = {}): void {
    this.dirty.add(prop)

    if (force) {
      this.flushedAt.delete(prop)
    }
  }

  /**
   * Keeps whichever deadline comes first, so a prop that owes nothing never
   * waits out a slower neighbour's timer.
   */
  public scheduleFlush(): void {
    if (this.dirty.size === 0 || this.isPaused() || typeof window === 'undefined') {
      return
    }

    const wait = this.shortestWait()

    if (wait === null) {
      // Every dirty prop is in flight. The refresh registry reports when those
      // requests finish, which schedules the next attempt for us.
      return
    }

    // Even a flush that owes the throttle nothing waits out the collect window,
    // so props still on their way join the request rather than following it
    const delay = Math.max(COLLECT_WINDOW, wait)
    const at = Date.now() + delay

    // Strictly earlier, or a burst of events a millisecond apart would keep
    // pushing the deadline out and never fire
    if (this.pending && at >= this.pending.at) {
      return
    }

    this.clearTimeout()

    this.pending = {
      at,
      timeoutId: window.setTimeout(() => {
        this.pending = null
        this.attemptFlush()
      }, delay),
    }
  }

  /**
   * Null for a prop a request in flight already claims, since reloading it risks
   * overwriting fresher data with an older response.
   */
  protected waitFor(prop: string, now: number): number | null {
    if (propRefreshes.isRefreshing(prop, this.router.frame)) {
      return null
    }

    return throttleWait(this.throttleFor(prop), this.flushedAt.get(prop), now)
  }

  protected shortestWait(): number | null {
    const now = Date.now()

    const waits = Array.from(this.dirty)
      .map((prop) => this.waitFor(prop, now))
      .filter((wait): wait is number => wait !== null)

    return waits.length > 0 ? Math.min(...waits) : null
  }

  protected attemptFlush(): void {
    if (this.isPaused()) {
      return
    }

    const now = Date.now()
    const ready = Array.from(this.dirty).filter((prop) => this.waitFor(prop, now) === 0)

    if (ready.length > 0) {
      ready.forEach((prop) => this.flushedAt.set(prop, now))
      this.flush(ready)
    }

    this.scheduleFlush()
  }

  protected flush(only: string[]): void {
    only.forEach((prop) => this.dirty.delete(prop))

    this.router.reload({ only, preserveErrors: true })
  }

  protected throttleFor(prop: string): number {
    return this.liveProps[prop]?.throttle ?? this.throttle
  }

  protected clearTimeout(): void {
    if (this.pending) {
      window.clearTimeout(this.pending.timeoutId)
      this.pending = null
    }
  }
}

class Live {
  protected options: LiveOptions | null = null
  protected transport: AnyLiveTransport | null = null
  protected frames = new Map<string, { router: Router; live: LiveFrame | null }>()
  protected subscriptions = new Map<string, { handlers: Set<LiveEventHandler>; unsubscribe: VoidFunction }>()

  public register(router: Router): void {
    if (typeof window === 'undefined') {
      return
    }

    this.frames.get(router.frame)?.live?.destroy()
    this.frames.set(router.frame, { router, live: this.createFrame(router) })
  }

  public unregister(router: Router): void {
    const frame = this.frames.get(router.frame)
    if (frame?.router === router) {
      frame.live?.destroy()
      this.frames.delete(router.frame)
    }
  }

  public configure(live: LiveOption): void {
    if (typeof window === 'undefined' || this.options) {
      return
    }

    this.options = isTransport(live) ? { transport: live } : live
    const transport = this.options.transport

    if (transport.socketId) {
      socketId.resolveUsingDefault(transport.socketId.bind(transport))
    }

    this.transport = isChannelTransport(transport)
      ? {
          subscribeToChannel: (channel, handler) =>
            this.subscribe(liveChannelKey(channel), handler, (deliver) =>
              transport.subscribeToChannel(channel, deliver),
            ),
          eventName: transport.eventName?.bind(transport),
        }
      : {
          subscribe: (channel, event, handler) =>
            this.subscribe(subscriptionKey(channel, event), handler, (deliver) =>
              transport.subscribe(channel, event, deliver),
            ),
        }

    eventHandler.on('pageUpdated', (page: Page, frame: string) => this.frames.get(frame)?.live?.sync(page))
    propRefreshes.onChange(() => this.frames.forEach(({ live }) => live?.scheduleFlush()))
    visibility.onChange((hidden) => {
      if (!hidden) {
        this.frames.forEach(({ live }) => live?.scheduleFlush())
      }
    })

    let wasConnected = false
    let hasConnected = false
    transport.onStatusChange?.((connected) => {
      const reconnected = connected && !wasConnected && hasConnected
      wasConnected = connected
      hasConnected ||= connected
      if (reconnected) {
        this.frames.forEach(({ live }) => live?.reconnect())
      }
    })

    this.frames.forEach((frame, name) => {
      frame.live = this.createFrame(frame.router)
      const page = currentPage.get(name)
      if (page) {
        frame.live?.sync(page)
      }
    })
  }

  protected createFrame(router: Router): LiveFrame | null {
    if (!this.options || !this.transport) {
      return null
    }

    return new LiveFrame(
      router,
      this.transport,
      this.options.throttle ?? DEFAULT_THROTTLE,
      this.options.pauseWhenHidden ?? true,
    )
  }

  protected subscribe(
    key: string,
    handler: LiveEventHandler,
    subscribe: (deliver: LiveEventHandler) => VoidFunction,
  ): VoidFunction {
    let subscription = this.subscriptions.get(key)
    if (!subscription) {
      subscription = { handlers: new Set(), unsubscribe: () => {} }
      this.subscriptions.set(key, subscription)
      subscription.handlers.add(handler)
      const handlers = subscription.handlers
      try {
        subscription.unsubscribe = subscribe((payload) => {
          Array.from(handlers).forEach((listener) => listener(payload))
        })
      } catch (error) {
        this.subscriptions.delete(key)
        throw error
      }
    } else {
      subscription.handlers.add(handler)
    }

    const active = subscription
    return () => {
      active.handlers.delete(handler)
      if (active.handlers.size === 0 && this.subscriptions.get(key) === active) {
        this.subscriptions.delete(key)
        active.unsubscribe()
      }
    }
  }
}

export const live = new Live()

export const configureLive = (option: LiveOption): void => live.configure(option)
