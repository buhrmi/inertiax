import { get } from 'es-toolkit/compat'
import { page as currentPage } from './page'
import { RefreshFilter, visitRefreshesProp } from './partialReload'
import { ActiveVisit, Page } from './types'
import { isSameUrlWithoutQueryOrHash } from './url'

const activeVisits = new Map<string, { frame: string; filter: RefreshFilter }>()
const listeners = new Set<VoidFunction>()

const pendingDeferredProps = new Map<string, RefreshFilter>()

const notify = (): void => {
  listeners.forEach((listener) => listener())
}

/**
 * Prefetches and requests aimed at another page are ignored, since neither
 * refreshes the props you're looking at.
 */
export const trackPropRefresh = (visit: ActiveVisit): void => {
  if (typeof window === 'undefined' || visit.prefetch) {
    return
  }

  const frame = visit.frame ?? '_top'
  const pageUrl = frame === '_top' ? window.location : currentPage.get(frame)?.url

  if (!pageUrl || !isSameUrlWithoutQueryOrHash(visit.url, new URL(pageUrl.toString(), window.location.href))) {
    return
  }

  activeVisits.set(visit.id, { frame, filter: { only: visit.only, except: visit.except, reset: visit.reset } })

  notify()
}

/**
 * Deferred props are only requested once their page has rendered, so the ones
 * a page is about to load count as refreshing until those requests start.
 */
export const setPendingDeferredProps = (
  props: Page['props'],
  deferredProps: Page['deferredProps'],
  frame = '_top',
): void => {
  if (typeof window === 'undefined') {
    return
  }

  const missing = Object.values(deferredProps ?? {})
    .flat()
    .filter((prop) => get(props, prop) === undefined)

  if (missing.length === 0) {
    clearPendingDeferredProps(frame)

    return
  }

  pendingDeferredProps.set(frame, { only: missing, except: [], reset: [] })

  notify()
}

export const clearPendingDeferredProps = (frame = '_top'): void => {
  if (pendingDeferredProps.delete(frame)) {
    notify()
  }
}

export const untrackPropRefresh = (visit: ActiveVisit): void => {
  if (activeVisits.delete(visit.id)) {
    notify()
  }
}

/**
 * The write side stays private so callers cannot register visits they never finish.
 */
export const propRefreshes = {
  isRefreshing(prop: string, frame = '_top'): boolean {
    for (const visit of activeVisits.values()) {
      if (visit.frame === frame && visitRefreshesProp(visit.filter, prop)) {
        return true
      }
    }

    const pending = pendingDeferredProps.get(frame)
    return pending !== undefined && visitRefreshesProp(pending, prop)
  },

  onChange(listener: VoidFunction): VoidFunction {
    listeners.add(listener)

    return () => {
      listeners.delete(listener)
    }
  },
}
