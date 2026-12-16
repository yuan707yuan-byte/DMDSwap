import type { Tab } from '../store'

/**
 * The Analytics tab has its own shareable address: dmdswap.xyz/#analytics.
 * It is a "#" address on purpose: the part after # never reaches the server, so a reload always gets the app,
 * whatever the host's routing rules. The older /analytics address still opens it where the host sends every path
 * to the app (vercel.json's rewrite), and is changed to /#analytics on arrival.
 */
export const ANALYTICS_HASH = '#analytics'

const isLegacyPath = (pathname: string) => pathname.replace(/\/+$/, '') === '/analytics'

/** The tab an address opens on. */
export function tabFromLocation(pathname: string, hash: string): Tab {
  return hash.toLowerCase() === ANALYTICS_HASH || isLegacyPath(pathname) ? 'analytics' : 'swap'
}

/** The address to show for a tab, or null when the current one is already right. */
export function addressForTab(tab: Tab, pathname: string, search: string, hash: string): string | null {
  const onAnalytics = hash.toLowerCase() === ANALYTICS_HASH
  if (tab === 'analytics') {
    return onAnalytics && !isLegacyPath(pathname) ? null : `/${search}${ANALYTICS_HASH}`
  }
  if (onAnalytics || isLegacyPath(pathname)) return `/${search}`
  return null
}
