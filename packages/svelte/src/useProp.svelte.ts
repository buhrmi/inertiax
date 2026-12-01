import { propRefreshes } from 'inertiax-core'
import { get } from 'es-toolkit/compat'
import { onDestroy, onMount } from 'svelte'
import { get as getStore } from 'svelte/store'
import { DEFAULT_FRAME, useFrameContext } from './frameContext.svelte'
import { getHydrationContext } from './hydration'
import page from './page.svelte'

export interface InertiaProp<T> {
  readonly value: T | undefined
  readonly loading: boolean
  readonly loaded: boolean
}

export default function useProp<T = unknown>(name: string): InertiaProp<T> {
  // The server renders nothing as loading, so hydration has to match it before
  // the client catches up on mount
  const isHydrating = getHydrationContext()?.hydrated === false
  const context = useFrameContext()
  const frame = context?.id ?? DEFAULT_FRAME
  let framePage = $state(context && frame !== DEFAULT_FRAME ? getStore(context.page) : null)

  let loading = $state(isHydrating ? false : propRefreshes.isRefreshing(name, frame))

  const value = $derived(get(framePage?.props ?? page.props, name) as T | undefined)

  const sync = () => {
    loading = propRefreshes.isRefreshing(name, frame)
  }

  if (context && frame !== DEFAULT_FRAME) {
    onDestroy(context.page.subscribe((updated) => (framePage = updated)))
  }

  if (typeof window !== 'undefined') {
    onDestroy(propRefreshes.onChange(sync))
  }

  if (isHydrating) {
    onMount(sync)
  }

  return {
    get value() {
      return value
    },
    get loading() {
      return loading
    },
    get loaded() {
      return value !== undefined
    },
  }
}
