import { afterEach, expect, it, vi } from 'vitest'
import { history } from '../src/history'
import { InitialVisit } from '../src/initialVisit'
import { navigationType } from '../src/navigationType'
import { page } from '../src/page'
import { Scroll } from '../src/scroll'
import { ordersPage, stubBrowser } from './liveHarness'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('falls back to the nested frame when its restored version differs', async () => {
  stubBrowser()
  const current = ordersPage({ version: 'new' })
  vi.spyOn(navigationType, 'isReload').mockReturnValue(false)
  vi.spyOn(navigationType, 'isBackForward').mockReturnValue(true)
  vi.spyOn(history, 'browserHasHistoryEntry').mockReturnValue(true)
  vi.spyOn(history, 'getScrollRegions').mockReturnValue([])
  vi.spyOn(history, 'decrypt').mockResolvedValue(ordersPage({ version: 'old' }))
  vi.spyOn(page, 'get').mockReturnValue(current)
  vi.spyOn(page, 'setUrlHash').mockImplementation(() => {})
  vi.spyOn(Scroll, 'scrollToAnchor').mockImplementation(() => {})
  const set = vi.spyOn(page, 'set').mockResolvedValue(undefined)

  InitialVisit.handle('nested')

  await vi.waitFor(() => expect(set).toHaveBeenCalledWith(current, expect.any(Object), 'nested'))
})
