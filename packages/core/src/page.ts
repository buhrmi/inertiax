import { cloneDeep, isEqual } from 'es-toolkit'
import { get, set } from 'es-toolkit/compat'
import { eventHandler } from './eventHandler'
import { fireNavigateEvent } from './events'
import { history } from './history'
import { prefetchedRequests } from './prefetched'
import { setPendingDeferredProps } from './propRefreshes'
import { Scroll } from './scroll'
import { Component, FlashData, Page, PageEvent, PageHandler, PageResolver, RouterInitParams, Visit } from './types'
import { hrefToUrl, isSameUrlWithoutHash } from './url'

const DEFAULT_FRAME = '_top'

class CurrentFramePage {
  protected page!: Page
  protected swapComponent!: PageHandler<any>
  protected resolveComponent!: PageResolver
  protected onFlashCallback?: (flash: Page['flash']) => void
  protected componentId = {}
  protected listeners: {
    event: PageEvent
    callback: VoidFunction
  }[] = []
  protected isFirstPageLoad = true
  protected cleared = false
  protected pendingDeferredProps: Pick<Page, 'deferredProps' | 'url' | 'component'> | null = null
  protected historyQuotaExceeded = false
  protected optimisticBaseline: Partial<Page['props']> = {}
  protected pendingOptimistics: { id: number; callback: (props: Page['props']) => Partial<Page['props']> | void }[] = []
  protected optimisticCounter = 0
  protected confirmedOptimisticId = 0

  constructor(protected readonly frame: string) {}

  public init<ComponentType = Component>({
    initialPage,
    swapComponent,
    resolveComponent,
    onFlash,
  }: RouterInitParams<ComponentType>) {
    const prevRemembered = this.page?.rememberedState ?? {}
    this.assignPage({
      ...initialPage,
      flash: initialPage.flash ?? {},
      rescuedProps: initialPage.rescuedProps ?? [],
      rememberedState: {
        ...prevRemembered,
        ...(initialPage.rememberedState ?? {}),
      },
    }, initialPage.deferredProps)
    this.swapComponent = swapComponent
    this.resolveComponent = resolveComponent
    this.onFlashCallback = onFlash

    eventHandler.on('historyQuotaExceeded', (frame?: string) => {
      if (!frame || frame === this.frame) {
        this.historyQuotaExceeded = true
      }
    })

    return this
  }

  public set(
    page: Page,
    {
      replace = false,
      updateBrowserUrl = this.frame === DEFAULT_FRAME,
      preserveScroll = false,
      preserveState = false,
      viewTransition = false,
      cached = false,
      initialRender = false,
      clientSide = false,
      visitId,
      isCancelled = () => false,
      onCommit = () => {},
    }: {
      replace?: boolean
      updateBrowserUrl?: boolean
      preserveScroll?: boolean
      preserveState?: boolean
      viewTransition?: Visit['viewTransition']
      cached?: boolean
      initialRender?: boolean
      clientSide?: boolean
      visitId?: string
      isCancelled?: () => boolean
      onCommit?: () => void
    } = {},
  ): Promise<void> {
    const previousPendingDeferredProps = this.pendingDeferredProps

    // A client-side visit copies the current page's deferred props, which that
    // page already requested
    const isClientVisitToSamePage = clientSide && this.isTheSame(page) && page.url === this.page.url

    if (!isClientVisitToSamePage && Object.keys(page.deferredProps || {}).length) {
      this.pendingDeferredProps = {
        deferredProps: page.deferredProps,
        component: page.component,
        url: page.url,
      }

      if (page.initialDeferredProps === undefined) {
        page.initialDeferredProps = page.deferredProps
      }
    }

    const pendingDeferredProps = this.pendingDeferredProps

    this.componentId = {}

    const componentId = this.componentId

    if (page.clearHistory) {
      history.clear()
      prefetchedRequests.removeAll()
    }

    return this.resolve(page.component, page).then((component) => {
      if (componentId !== this.componentId || isCancelled()) {
        // A newer page may still load our deferred props, but those of a cancelled visit shouldn't outlive it
        if (isCancelled() && this.pendingDeferredProps === pendingDeferredProps) {
          this.pendingDeferredProps = previousPendingDeferredProps
        }

        return
      }

      onCommit()

      page.rememberedState ??= {}

      const isServer = typeof window === 'undefined'
      const location = !isServer ? window.location : new URL(page.url)
      const currentFrameUrl = hrefToUrl(this.page?.url ?? page.url)
      const comparisonTarget = updateBrowserUrl ? location : currentFrameUrl
      const scrollRegions = !isServer ? Scroll.getScrollRegions() : []
      replace = replace || isSameUrlWithoutHash(hrefToUrl(page.url), comparisonTarget)

      const pageForHistory = { ...page, flash: {} }
      const browserUrl = !isServer && !updateBrowserUrl ? window.location.href : page.url

      // A new page replaces the one we booted on, so restore() must stop falling back to its state
      history.clearInitialState(history.rememberedState, this.frame)

      return new Promise<void>((resolve) =>
        replace
          ? history.replaceState(pageForHistory, resolve, this.frame, browserUrl)
          : history.pushState(pageForHistory, resolve, this.frame, browserUrl),
      ).then(() => {
        const isNewComponent = !this.isTheSame(page)

        if (!isNewComponent && Object.keys(page.props.errors || {}).length > 0) {
          viewTransition = false
        }

        this.cleared = false
        this.assignPage(page, this.pendingDeferredPropsFor(page))

        if (this.hasOnceProps()) {
          prefetchedRequests.updateCachedOncePropsFromCurrentPage(this.frame)
        }

        if (isNewComponent) {
          this.fireEventsFor('newComponent')
        }

        if (this.isFirstPageLoad) {
          this.fireEventsFor('firstLoad')
        }

        this.isFirstPageLoad = false

        if (this.historyQuotaExceeded) {
          this.historyQuotaExceeded = false
          return
        }

        return this.swap({
          component,
          page,
          preserveState,
          viewTransition,
          initialRender,
        }).then(() => {
          if (preserveScroll) {
            window.requestAnimationFrame(() => Scroll.restoreScrollRegions(scrollRegions))
          } else {
            // A frame's initial render must not move the document scroll
            // position (e.g. mounting a frame into an already-scrolled page).
            Scroll.reset(this.frame, { scrollDocument: !initialRender })
          }

          const deferredProps = this.pendingDeferredPropsFor(page)

          if (deferredProps) {
            eventHandler.fireInternalEvent('loadDeferredProps', this.frame, deferredProps)
          }

          this.pendingDeferredProps = null

          if (!replace) {
            fireNavigateEvent(page, this.frame, { type: 'visit', cached, visitId })
          }
        })
      })
    })
  }

  public setQuietly(
    page: Page,
    {
      preserveState = false,
    }: {
      preserveState?: boolean
    } = {},
  ) {
    // A restored history entry supersedes any page update still resolving its component
    this.componentId = {}

    history.setCurrent(page, this.frame)

    if (!this.cleared && isEqual(this.page, page)) {
      return Promise.resolve()
    }

    return this.resolve(page.component, page).then((component) => {
      this.cleared = false
      this.assignPage(page)
      return this.swap({ component, page, preserveState, viewTransition: false })
    })
  }

  public clear(): void {
    this.cleared = true
  }

  public isCleared(): boolean {
    return this.cleared
  }

  public get(): Page {
    return this.page
  }

  public getWithoutFlashData(): Page {
    return { ...this.page, flash: {} }
  }

  public hasOnceProps(): boolean {
    return Object.keys(this.page.onceProps ?? {}).length > 0
  }

  /**
   * Replace the whole page object and announce it. The partial mutations below
   * deliberately do not, except `merge()`, which takes a `Partial<Page>` and is
   * handed a whole page by `history.replaceState`.
   */
  protected assignPage(page: Page, pendingDeferredProps?: Page['deferredProps']): void {
    this.page = page

    setPendingDeferredProps(page.props, pendingDeferredProps, this.frame)
    if (this.frame === DEFAULT_FRAME) {
      eventHandler.fireInternalEvent('pageUpdated', page)
    }
  }

  protected pendingDeferredPropsFor(page: Page): Page['deferredProps'] {
    const pending = this.pendingDeferredProps

    if (!pending || pending.component !== page.component || pending.url !== page.url) {
      return undefined
    }

    return pending.deferredProps
  }

  public merge(data: Partial<Page>): void {
    this.page = { ...this.page, ...data }
  }

  public setPropsQuietly(props: Page['props']): Promise<unknown> {
    this.page = { ...this.page, props }

    return this.resolve(this.page.component, this.page).then((component) => {
      return this.swap({ component, page: this.page, preserveState: true, viewTransition: false })
    })
  }

  public setFlash(flash: FlashData): void {
    this.page = { ...this.page, flash }
    this.onFlashCallback?.(flash)
  }

  public setUrlHash(hash: string): void {
    if (!this.page.url.includes(hash)) {
      this.page.url += hash
    }
  }

  public remember(data: Page['rememberedState']): void {
    this.page.rememberedState = data
  }

  public swap({
    component,
    page,
    preserveState,
    viewTransition,
    initialRender = false,
  }: {
    component: Component
    page: Page
    preserveState: boolean
    viewTransition: Visit['viewTransition']
    initialRender?: boolean
  }): Promise<unknown> {
    const doSwap = () => this.swapComponent({ component, page, preserveState, initialRender })

    if (!viewTransition || !document?.startViewTransition || document.visibilityState === 'hidden') {
      return doSwap()
    }

    const viewTransitionCallback = typeof viewTransition === 'boolean' ? () => null : viewTransition

    // The browser skips this transition when a newer one supersedes it, when the tab goes hidden
    // mid-flight, or when the swap times out, always rejecting with a DOMException. That's
    // expected, so swallow it and let a failing swap reject as it normally would.
    const ignoreSkippedTransition = (promise: Promise<unknown>) => {
      promise.catch((error) => {
        if (!(error instanceof DOMException)) {
          throw error
        }
      })
    }

    return new Promise((resolve) => {
      const transitionResult = document.startViewTransition(() => doSwap().then(resolve))

      ignoreSkippedTransition(transitionResult.ready)
      ignoreSkippedTransition(transitionResult.finished)
      ignoreSkippedTransition(transitionResult.updateCallbackDone)

      viewTransitionCallback(transitionResult)
    })
  }

  public resolve(component: string, page?: Page): Promise<Component> {
    return Promise.resolve(this.resolveComponent(component, page))
  }

  public nextOptimisticId(): number {
    return ++this.optimisticCounter
  }

  public markOptimisticConfirmed(id: number): void {
    this.confirmedOptimisticId = Math.max(this.confirmedOptimisticId, id)
  }

  public hasConfirmedOptimisticAfter(id: number): boolean {
    return this.confirmedOptimisticId > id
  }

  public setBaseline(key: string, value: unknown): void {
    if (!(key in this.optimisticBaseline)) {
      this.optimisticBaseline[key] = value
    }
  }

  public updateBaseline(key: string, value: unknown): void {
    if (key in this.optimisticBaseline) {
      this.optimisticBaseline[key] = value
    }
  }

  public hasBaseline(key: string): boolean {
    return key in this.optimisticBaseline
  }

  public registerOptimistic(id: number, callback: (props: Page['props']) => Partial<Page['props']> | void): void {
    this.pendingOptimistics.push({ id, callback })
  }

  public unregisterOptimistic(id: number): void {
    this.pendingOptimistics = this.pendingOptimistics.filter((entry) => entry.id !== id)
  }

  public replayOptimistics(): Partial<Page['props']> {
    const baselineKeys = Object.keys(this.optimisticBaseline)

    if (baselineKeys.length === 0) {
      return {}
    }

    const props = cloneDeep(this.page.props)

    for (const key of baselineKeys) {
      props[key] = cloneDeep(this.optimisticBaseline[key])
    }

    for (const { callback } of this.pendingOptimistics) {
      const result = callback(cloneDeep(props))

      if (result) {
        Object.assign(props, result)
      }
    }

    const replayedProps: Partial<Page['props']> = {}

    for (const key of baselineKeys) {
      replayedProps[key] = props[key]
    }

    return replayedProps
  }

  public pendingOptimisticCount(): number {
    return this.pendingOptimistics.length
  }

  public clearOptimisticState(): void {
    this.optimisticBaseline = {}
    this.pendingOptimistics = []
    this.confirmedOptimisticId = 0
  }

  public isTheSame(page: Page): boolean {
    return this.page.component === page.component
  }

  public on(event: PageEvent, callback: VoidFunction): VoidFunction {
    this.listeners.push({ event, callback })

    return () => {
      this.listeners = this.listeners.filter((listener) => listener.event !== event && listener.callback !== callback)
    }
  }

  public fireEventsFor(event: PageEvent): void {
    this.listeners.filter((listener) => listener.event === event).forEach((listener) => listener.callback())
  }

  public mergeOncePropsIntoResponse(response: Page, { force = false }: { force?: boolean } = {}): void {
    Object.entries(response.onceProps ?? {}).forEach(([key, onceProp]) => {
      const existingOnceProp = this.page.onceProps?.[key]

      if (existingOnceProp === undefined) {
        return
      }

      if (force || get(response.props, onceProp.prop) === undefined) {
        set(response.props, onceProp.prop, get(this.page.props, existingOnceProp.prop))
        response.onceProps![key].expiresAt = existingOnceProp.expiresAt
      }
    })
  }
}

class PageStore {
  protected frames = new Map<string, CurrentFramePage>()

  protected forFrame(frame = DEFAULT_FRAME): CurrentFramePage {
    if (!this.frames.has(frame)) {
      this.frames.set(frame, new CurrentFramePage(frame))
    }

    return this.frames.get(frame)!
  }

  public init<ComponentType = Component>(params: RouterInitParams<ComponentType>, frame = DEFAULT_FRAME) {
    return this.forFrame(frame).init(params)
  }

  public set(page: Page, options?: Parameters<CurrentFramePage['set']>[1], frame = DEFAULT_FRAME): Promise<void> {
    return this.forFrame(frame).set(page, options)
  }

  public setQuietly(
    page: Page,
    options?: Parameters<CurrentFramePage['setQuietly']>[1],
    frame = DEFAULT_FRAME,
  ): Promise<unknown> {
    return this.forFrame(frame).setQuietly(page, options)
  }

  public clear(frame = DEFAULT_FRAME): void {
    this.forFrame(frame).clear()
  }

  public isCleared(frame = DEFAULT_FRAME): boolean {
    return this.forFrame(frame).isCleared()
  }

  public get(frame = DEFAULT_FRAME): Page {
    return this.forFrame(frame).get()
  }

  public getWithoutFlashData(frame = DEFAULT_FRAME): Page {
    return this.forFrame(frame).getWithoutFlashData()
  }

  public hasOnceProps(frame = DEFAULT_FRAME): boolean {
    return this.forFrame(frame).hasOnceProps()
  }

  public merge(data: Partial<Page>, frame = DEFAULT_FRAME): void {
    this.forFrame(frame).merge(data)
  }

  public setPropsQuietly(props: Page['props'], frame = DEFAULT_FRAME): Promise<unknown> {
    return this.forFrame(frame).setPropsQuietly(props)
  }

  public setFlash(flash: FlashData, frame = DEFAULT_FRAME): void {
    this.forFrame(frame).setFlash(flash)
  }

  public setUrlHash(hash: string, frame = DEFAULT_FRAME): void {
    this.forFrame(frame).setUrlHash(hash)
  }

  public remember(data: Page['rememberedState'], frame = DEFAULT_FRAME): void {
    this.forFrame(frame).remember(data)
  }

  public swap(args: Parameters<CurrentFramePage['swap']>[0], frame = DEFAULT_FRAME): Promise<unknown> {
    return this.forFrame(frame).swap(args)
  }

  public resolve(component: string, page?: Page, frame = DEFAULT_FRAME): Promise<Component> {
    return this.forFrame(frame).resolve(component, page)
  }

  public nextOptimisticId(frame = DEFAULT_FRAME): number {
    return this.forFrame(frame).nextOptimisticId()
  }

  public markOptimisticConfirmed(id: number, frame = DEFAULT_FRAME): void {
    this.forFrame(frame).markOptimisticConfirmed(id)
  }

  public hasConfirmedOptimisticAfter(id: number, frame = DEFAULT_FRAME): boolean {
    return this.forFrame(frame).hasConfirmedOptimisticAfter(id)
  }

  public setBaseline(key: string, value: unknown, frame = DEFAULT_FRAME): void {
    this.forFrame(frame).setBaseline(key, value)
  }

  public updateBaseline(key: string, value: unknown, frame = DEFAULT_FRAME): void {
    this.forFrame(frame).updateBaseline(key, value)
  }

  public hasBaseline(key: string, frame = DEFAULT_FRAME): boolean {
    return this.forFrame(frame).hasBaseline(key)
  }

  public registerOptimistic(
    id: number,
    callback: (props: Page['props']) => Partial<Page['props']> | void,
    frame = DEFAULT_FRAME,
  ): void {
    this.forFrame(frame).registerOptimistic(id, callback)
  }

  public unregisterOptimistic(id: number, frame = DEFAULT_FRAME): void {
    this.forFrame(frame).unregisterOptimistic(id)
  }

  public replayOptimistics(frame = DEFAULT_FRAME): Partial<Page['props']> {
    return this.forFrame(frame).replayOptimistics()
  }

  public pendingOptimisticCount(frame = DEFAULT_FRAME): number {
    return this.forFrame(frame).pendingOptimisticCount()
  }

  public clearOptimisticState(frame = DEFAULT_FRAME): void {
    this.forFrame(frame).clearOptimisticState()
  }

  public isTheSame(page: Page, frame = DEFAULT_FRAME): boolean {
    return this.forFrame(frame).isTheSame(page)
  }

  public on(event: PageEvent, callback: VoidFunction, frame = DEFAULT_FRAME): VoidFunction {
    return this.forFrame(frame).on(event, callback)
  }

  public fireEventsFor(event: PageEvent, frame = DEFAULT_FRAME): void {
    this.forFrame(frame).fireEventsFor(event)
  }

  public mergeOncePropsIntoResponse(
    response: Page,
    options: { force?: boolean } = {},
    frame = DEFAULT_FRAME,
  ): void {
    this.forFrame(frame).mergeOncePropsIntoResponse(response, options)
  }

  public deleteFrame(frame: string): void {
    this.frames.delete(frame)
  }
}

export const page = new PageStore()
