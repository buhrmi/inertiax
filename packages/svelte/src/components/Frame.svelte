<script module lang="ts">
  import { type Page, type PageProps, type Router } from 'inertiax-core'
  import type { ComponentResolver, ResolvedComponent } from '../types'

  export interface InertiaFrameProps<SharedProps extends PageProps = PageProps> {
    id?: string
    src?: string
    router?: Router
    initialComponent?: ResolvedComponent
    initialPage?: Page<SharedProps>
    resolveComponent: ComponentResolver
    defaultLayout?: (name: string, page: Page) => unknown
    renderLayout?: boolean
    /** When `true`, restores the frame's page data from the history stack on mount instead of making a request. Falls back to a request when no matching history entry is available. Defaults to `false`. */
    restore?: boolean
    /** When `false`, the frame's page is never written to (or read from) the browser history entry, and back/forward navigation leaves it untouched. Defaults to `true`. */
    historyState?: boolean
    /** When `false`, back/forward navigation does not update this frame. The frame still stores and restores its own state. Defaults to `true`. */
    historyNavigation?: boolean
    /** Visit options applied to all navigations within this frame. Link/form-level options take precedence. Non-top frames default to `{ replace: true, updateBrowserUrl: false }`, top frame defaults to `{ replace: false, updateBrowserUrl: true }`. */
    visitOptions?: import('inertiax-core').VisitOptions
    /** Called when a plain <a> inside the frame is clicked. Call event.preventDefault() to prevent the default Inertia navigation. */
    onClickLink?: (event: MouseEvent, href: string) => void
    /** When `false`, plain <a> clicks inside this frame are not intercepted by this frame — the event bubbles to the nearest ancestor frame, which handles it. Defaults to `true`. */
    interceptLinks?: boolean
    children?: import('svelte').Snippet
  }

  export type { InertiaFrameProps as InertiaAppProps }
</script>

<script lang="ts">
  import { createRouter, HttpResponseError, http, isPropsObject, isPropsObjectOrCallback, normalizeLayouts, shouldIntercept } from 'inertiax-core'
  import { onDestroy, onMount } from 'svelte'
  import { toStore } from 'svelte/store'
  import type { Component } from 'svelte'
  import { DEFAULT_FRAME, registerFrameVisitOptions, setFrameContext, useFrameContext, useFrameVisitOptions, useGlobalResolveComponent } from '../frameContext.svelte'
  import { resetLayoutProps, storeState } from '../layoutProps.svelte'
  import globalPage, { setPage } from '../page.svelte'
  import type { LayoutResolver, LayoutType } from '../types'
  import Render, { h, type RenderProps } from './Render.svelte'
  import FrameInitial from './FrameInitial.svelte'

  interface Props {
    id?: string
    src?: string
    router?: InertiaFrameProps['router']
    initialComponent?: InertiaFrameProps['initialComponent']
    initialPage?: InertiaFrameProps['initialPage']
    resolveComponent?: InertiaFrameProps['resolveComponent']
    defaultLayout?: InertiaFrameProps['defaultLayout']
    renderLayout?: InertiaFrameProps['renderLayout']
    restore?: InertiaFrameProps['restore']
    historyState?: InertiaFrameProps['historyState']
    historyNavigation?: InertiaFrameProps['historyNavigation']
    visitOptions?: InertiaFrameProps['visitOptions']
    onClickLink?: InertiaFrameProps['onClickLink']
    interceptLinks?: InertiaFrameProps['interceptLinks']
    children?: InertiaFrameProps['children']
  }

  const {
    id = undefined,
    src = undefined,
    router = undefined,
    initialComponent = undefined,
    initialPage = undefined,
    resolveComponent = undefined,
    defaultLayout,
    renderLayout = undefined,
    restore = false,
    historyState = true,
    historyNavigation = true,
    visitOptions,
    onClickLink,
    interceptLinks = true,
    children,
    ...restProps
  }: Props & Record<string, unknown> = $props()

  const parentFrameContext = useFrameContext()
  // svelte-ignore state_referenced_locally
  const frameResolveComponent = resolveComponent ?? parentFrameContext?.resolveComponent ?? useGlobalResolveComponent()

  function createFrameName(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID()
    }

    return `frame-${Math.random().toString(36).slice(2, 10)}`
  }

  // Use explicit id > src > random UUID.  Using src as the frame gives
  // frames a deterministic identity — remounts with the same src share
  // history state, so the history-restore optimisation works naturally.
  const frame = id ?? src ?? createFrameName()
  const shouldRenderLayout = renderLayout ?? frame === DEFAULT_FRAME

  function resolveFrameComponent(name: string, page?: Page) {
    if (!frameResolveComponent) {
      throw new Error(`No resolveComponent available for frame "${frame}"`)
    }

    // Empty component names occur during initial frame setup when the router
    // is initialised with a placeholder page before the real data arrives.
    // Return null so the frame renders nothing until the real page loads.
    if (!name) {
      return null as unknown as ResolvedComponent
    }

    return frameResolveComponent(name, page)
  }

  const frameRouter = router ?? createRouter(frame)

  // Frame-level history participation. Applied before the router boots so it
  // can decide whether to register popstate/pageshow handlers.
  frameRouter.setHistoryState(historyState)
  frameRouter.setHistoryNavigation(historyNavigation)

  // Frame-level visit options: non-top frames default to { replace: true, updateBrowserUrl: false }
  const defaultFrameVisitOptions = frame !== DEFAULT_FRAME
    ? { replace: true, updateBrowserUrl: false }
    : { replace: false, updateBrowserUrl: true }
  const frameVisitOptions = $derived({ ...defaultFrameVisitOptions, ...visitOptions })

  // Expose this frame's resolved visit options so links targeting it via
  // `data-frame` can use them as their defaults.
  $effect(() => registerFrameVisitOptions(frame, frameVisitOptions))

  const emptyPage: Page = {
    component: '',
    props: { errors: {} },
    url: '',
    version: null,
    rescuedProps: [],
    flash: {},
    rememberedState: {},
  }

  let booted = $state(false)
  let destroyed = false
  // When true, the next component mount triggers a scroll-restore (used by the
  // history-decrypt path so scroll is restored after content has rendered).
  let pendingRestoreScroll = $state(false)

  // svelte-ignore state_referenced_locally
  let component = $state<ResolvedComponent | null>(initialComponent ?? null)
  let key = $state<number | null>(null)
  // svelte-ignore state_referenced_locally
  let page = $state<Page | null>(initialPage ? { ...initialPage, flash: initialPage.flash ?? {} } : null)
  let renderProps = $derived.by<RenderProps | null>(() => {
    if (!component || !page) {
      return null
    }

    return resolveRenderProps(component, page, key)
  })

  // When a frame is created with an `initialPage` but no `initialComponent`, its
  // component still has to be resolved from that page. Doing it here would make
  // `Frame` async (top-level `await`), which delays the first render of every
  // frame on the client, so it's delegated to the `FrameInitial` child instead.
  // svelte-ignore state_referenced_locally
  const useInitialResolver = !initialComponent && !!page?.component && !!frameResolveComponent

  const initialFrameResolver = useInitialResolver ? (frameResolveComponent as ComponentResolver) : null

  const buildRenderProps = (resolved: ResolvedComponent, resolvedPage: Page): RenderProps =>
    resolveRenderProps(resolved, resolvedPage, key)

  setFrameContext({
    id: frame,
    router: frameRouter,
    resolveComponent: frameResolveComponent,
    page: toStore(() => page ?? emptyPage),
    visitOptions: frameVisitOptions,
  })

  if (frame === DEFAULT_FRAME && page) {
    setPage(page)
  }

  $effect.pre(() => {
    if (frame === DEFAULT_FRAME && page) {
      setPage(page)
    }
  })

  // Restore scroll position after the frame's component has been swapped
  // and rendered (used by the history-decrypt path in onMount).
  $effect(() => {
    if (pendingRestoreScroll && component) {
      pendingRestoreScroll = false
      frameRouter.restoreScroll()
    }
  })

  const isServer = typeof window === 'undefined'

  function initRouter(initial: Page): void {
    if (isServer || booted || destroyed) {
      return
    }

    frameRouter.init<ResolvedComponent>({
      initialPage: initial,
      resolveComponent: resolveFrameComponent,
      swapComponent: async (args) => {
        // Sync the global page store for the top frame so usePage()
        // outside of any Frame context stays up to date.
        if (frame === DEFAULT_FRAME) {
          setPage(args.page)
        }
        component = args.component
        page = args.page
        key = args.preserveState ? key : Date.now()

        if (!args.preserveState) {
          resetLayoutProps()
        }
      },
      onFlash: (flash) => {
        page = { ...(page ?? initial), flash }
      },
    })

    booted = true
  }

  if (!isServer && initialPage) {
    initRouter(initialPage)
  }

  onDestroy(() => {
    destroyed = true
    // Only destroy routers that were created by this Frame instance (not ones
    // passed in via the router prop — the caller owns those).
    if (!router) {
      frameRouter.destroy()
    } else {
      frameRouter.deactivateLive()
    }
  })

  onMount(() => {
    if (isServer || !src || initialPage) {
      return
    }

    const load = async () => {
      // The asset version the server is currently on, as known from the page
      // this document was booted with. This is what a fresh request would send.
      const currentVersion =
        page?.version ?? globalPage.version ?? (window as any)?.initialPage?.version ?? null

      // A frame mounts with a fresh HTTP request by default. The `restore` prop
      // opts into reusing the frame's page data from the history stack instead
      // — avoiding a request when it's already there.
      let restoreUrl: string | undefined

      if (restore && historyState) {
        try {
          const historyPage = await frameRouter.decryptHistory()

          if (historyPage && historyPage.component) {
            // A frame's history entry also stores the asset version it was
            // rendered with. After a deploy, a full-document reload serves the
            // top-level page at the new version while this frame's entry still
            // holds the old one. Restoring it would pin the frame to the stale
            // version: the next visit within the frame would 409 and reload the
            // page again, restoring the same stale entry forever. So only
            // restore when the versions match. Otherwise re-fetch, keeping the
            // frame's own URL (which may have changed through in-frame
            // navigation) so it isn't reset back to `src`.
            if (historyPage.version === currentVersion) {
              initRouter(historyPage)
              pendingRestoreScroll = true

              return
            }

            restoreUrl = historyPage.url || undefined
          }
        } catch {
          // No history state available, fall through to HTTP request.
        }
      }

      const version = currentVersion
      const url = restoreUrl ?? src

      let data: any
      try {
        const response = await http.getClient().request({
          method: 'get',
          url,
          headers: {
            Accept: 'text/html, application/xhtml+xml',
            'X-Requested-With': 'XMLHttpRequest',
            'X-Inertia': true,
            'X-Inertia-Frame': frame,
            ...(version ? { 'X-Inertia-Version': version } : {}),
          },
        })

        data = response.data
      } catch (error: unknown) {
        // The HTTP client rejects on status >= 400, so 409 responses arrive
        // here as HttpResponseError rather than through the normal flow.
        if (error instanceof HttpResponseError && error.response.status === 409) {
          const location = error.response.headers?.['x-inertia-location']
          const redirect = error.response.headers?.['x-inertia-redirect']

          if (frame !== DEFAULT_FRAME) {
            // Non-top frames can't redirect the browser — reload the page so
            // the app recovers at the document level.
            window.location.reload()
          } else if (location || redirect) {
            window.location.href = location || redirect
          } else {
            window.location.reload()
          }

          return
        }

        throw error
      }
      if (typeof data === 'string') {
        try {
          data = JSON.parse(data)
        } catch {
          return
        }
      }

      const loadedPage = {
        ...data,
        flash: data.flash ?? {},
        rescuedProps: data.rescuedProps ?? [],
      } as Page

      initRouter(loadedPage)
    }

    void load()
  })

  function isComponent(value: unknown): value is Component {
    if (!value) {
      return false
    }

    if (typeof value === 'function') {
      const fn = value as Function & { name?: string }
      return fn.name !== ''
    }

    if (typeof value === 'object' && '$$' in value) {
      return true
    }

    return false
  }

  function isRenderFunction(value: unknown): boolean {
    return (
      typeof value === 'function' &&
      (value as Function).length === 2 &&
      typeof (value as Function).prototype === 'undefined'
    )
  }

  function resolveRenderProps(component: ResolvedComponent, page: Page, key: number | null = null): RenderProps {
    const child = h(component.default, { ...page.props, ...restProps }, [], key)

    if (!shouldRenderLayout) {
      return child
    }

    if (component.layout && isRenderFunction(component.layout)) {
      return (component.layout as LayoutResolver)(h, child)
    }

    let effectiveLayout: LayoutType | undefined
    let callbackProps: Record<string, unknown> | null = null
    const layoutValue = component.layout

    if (
      typeof layoutValue === 'function' &&
      (layoutValue as Function).length <= 1 &&
      typeof (layoutValue as Function).prototype === 'undefined'
    ) {
      const result = (layoutValue as Function)(page.props)

      if (isPropsObjectOrCallback(result, isComponent)) {
        effectiveLayout = defaultLayout?.(page.component, page) as LayoutType | undefined
        callbackProps = result as Record<string, unknown>
      } else {
        effectiveLayout = result as LayoutType | undefined
      }
    } else if (isPropsObject(layoutValue, isComponent)) {
      effectiveLayout = defaultLayout?.(page.component, page) as LayoutType | undefined
      callbackProps = layoutValue as Record<string, unknown>
    } else {
      effectiveLayout = (layoutValue ?? defaultLayout?.(page.component, page)) as LayoutType | undefined
    }

    return effectiveLayout
      ? resolveLayout(effectiveLayout, child, page.props, key, !!component.layout && !callbackProps, callbackProps)
      : child
  }

  function resolveLayout(
    layout: LayoutType,
    child: RenderProps,
    pageProps: PageProps,
    key: number | null,
    isFromPage: boolean = true,
    callbackProps: Record<string, unknown> | null = null,
  ): RenderProps {
    if (isFromPage && isRenderFunction(layout)) {
      return (layout as LayoutResolver)(h, child)
    }

    let layouts = normalizeLayouts(layout, isComponent, isFromPage ? isRenderFunction : undefined)

    if (callbackProps) {
      layouts = layouts.map((l) => ({ ...l, props: { ...l.props, ...callbackProps } }))
    }

    if (layouts.length > 0) {
      const dynamicProps = isServer ? { shared: {}, named: {} } : { shared: storeState.shared, named: storeState.named }

      return layouts.reduceRight((child, layout) => {
        return {
          ...h(
            layout.component,
            {
              ...pageProps,
              ...layout.props,
              ...dynamicProps.shared,
              ...(layout.name ? dynamicProps.named[layout.name] || {} : {}),
            },
            [child],
            key,
          ),
          name: layout.name,
        }
      }, child)
    }

    return child
  }

  function attachClickHandler(node: HTMLElement) {
    node.addEventListener('click', handleClick)
    return () => {
      node.removeEventListener('click', handleClick)
    }
  }

  function handleClick(event: MouseEvent): void {
    // When interception is disabled the event is left to bubble, so the nearest
    // ancestor frame (e.g. the top frame) can handle the click instead.
    if (!interceptLinks) {
      return
    }

    // Find the closest anchor from the click target (handles clicks on child elements)
    const target = (event.target as HTMLElement).closest('a')

    if (!target) {
      return
    }

    const href = target.getAttribute('href')

    // Ignore: no href, fragment-only, mailto/tel/other non-http schemes
    if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:')) {
      return
    }

    // Ignore: opens in a new context
    if (target.hasAttribute('target')) {
      return
    }

    // Ignore: file download
    if (target.hasAttribute('download')) {
      return
    }

    // Ignore: explicitly opted out
    if (target.hasAttribute('data-inertia-ignore')) {
      return
    }

    // Ignore: external URLs (different origin)
    try {
      const url = new URL(href, window.location.href)
      if (url.origin !== window.location.origin) {
        return
      }
    } catch {
      return
    }

    // Honour modifier keys, non-left-button clicks, content-editable, and
    // already-prevented events (shouldIntercept checks all of these)
    if (!shouldIntercept({ ...event, currentTarget: target })) {
      return
    }

    onClickLink?.(event, href)

    if (event.defaultPrevented) {
      return
    }

    event.preventDefault()

    // Support data-method, data-replace, data-preserve-url, data-preserve-scroll,
    // data-preserve-state, and data-frame on plain <a> elements
    const dataMethod = target.getAttribute('data-method')
    const method = dataMethod ? (dataMethod.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete') : undefined
    const replace = target.hasAttribute('data-replace')
      ? target.getAttribute('data-replace') !== 'false'
      : undefined
    const preserveUrl = target.hasAttribute('data-preserve-url')
      ? target.getAttribute('data-preserve-url') !== 'false'
      : undefined
    const preserveScroll = target.hasAttribute('data-preserve-scroll')
      ? target.getAttribute('data-preserve-scroll') !== 'false'
      : undefined
    const preserveState = target.hasAttribute('data-preserve-state')
      ? target.getAttribute('data-preserve-state') !== 'false'
      : undefined
    const dataFrame = target.getAttribute('data-frame')

    // When a link targets another frame, use that frame's visit options as the
    // defaults (falling back to this frame's options when the target isn't
    // mounted) so e.g. a nested target doesn't adopt the top frame's defaults.
    const baseVisitOptions = dataFrame ? (useFrameVisitOptions(dataFrame) ?? frameVisitOptions) : frameVisitOptions

    frameRouter.visit(href, {
      ...baseVisitOptions,
      ...(method ? { method } : {}),
      ...(replace !== undefined ? { replace } : {}),
      ...(preserveUrl !== undefined ? { updateBrowserUrl: !preserveUrl } : {}),
      ...(preserveScroll !== undefined ? { preserveScroll } : {}),
      ...(preserveState !== undefined ? { preserveState } : {}),
      ...(dataFrame ? { frame: dataFrame } : {}),
    })
  }
</script>

<!--
  `data-inertia-frame` is the anchor core's Scroll uses to locate the nearest
  `[scroll-region]` ancestor when resetting/restoring scroll for this frame.
  It must not be removed — `Scroll.regionsForFrame()` queries it.
-->
<div class="frame" data-inertia-frame={frame} style="display: contents" {@attach attachClickHandler}>
  {#if initialFrameResolver && page}
    <FrameInitial {page} {component} resolveComponent={initialFrameResolver} build={buildRenderProps} />
  {:else if renderProps}
    <Render {...renderProps} />
  {:else}
    {@render children?.()}
  {/if}
</div>
