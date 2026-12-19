import { getAddress, isAddress } from 'viem'

/**
 * Prefilled swap links: dmdswap.xyz/?in=DMD&out=0x…&amount=10 opens the Swap tab with those tokens and amount.
 * The Telegram bot and partner sites use them. A link only fills in the form: the user still reviews the trade and
 * confirms it in their own wallet. `in` and `out` are "DMD", "WDMD" or a token contract address (never a symbol,
 * which anyone can copy); `amount` is what the user pays, in whole tokens.
 */
export type SwapLink = { in?: string; out?: string; amount?: string }

export const SITE_URL = 'https://dmdswap.xyz'

const AMOUNT = /^\d{1,30}(\.\d{1,36})?$/

/** "DMD", "WDMD" or a checksummed address; null for anything else. */
export function normalizeLinkToken(value: string | null | undefined): string | null {
  const v = (value ?? '').trim()
  if (/^dmd$/i.test(v)) return 'DMD'
  if (/^wdmd$/i.test(v)) return 'WDMD'
  return isAddress(v, { strict: false }) ? getAddress(v) : null
}

/** A positive plain decimal ("10", "0.5"); null for anything else. */
export function normalizeLinkAmount(value: string | null | undefined): string | null {
  const v = (value ?? '').trim()
  if (!AMOUNT.test(v) || !/[1-9]/.test(v)) return null
  return v
}

/** The swap a page address asks for, or null when it has none of the swap parameters. Invalid values are dropped. */
export function parseSwapLink(search: string): SwapLink | null {
  const q = new URLSearchParams(search)
  if (!q.has('in') && !q.has('out') && !q.has('amount')) return null
  const link: SwapLink = {}
  const tokenIn = normalizeLinkToken(q.get('in'))
  const tokenOut = normalizeLinkToken(q.get('out'))
  const amount = normalizeLinkAmount(q.get('amount'))
  if (tokenIn) link.in = tokenIn
  if (tokenOut && tokenOut !== tokenIn) link.out = tokenOut
  if (amount) link.amount = amount
  return link
}

/** The page address without the swap parameters, so a reload doesn't fill the form again. */
export function withoutSwapLink(search: string): string {
  const q = new URLSearchParams(search)
  for (const k of ['in', 'out', 'amount']) q.delete(k)
  const rest = q.toString()
  return rest ? `?${rest}` : ''
}

/** A link that opens the Swap tab prefilled. Invalid parts are left out. */
export function swapLinkUrl(link: SwapLink, base = SITE_URL): string {
  const q = new URLSearchParams()
  const tokenIn = normalizeLinkToken(link.in)
  const tokenOut = normalizeLinkToken(link.out)
  const amount = normalizeLinkAmount(link.amount)
  if (tokenIn) q.set('in', tokenIn)
  if (tokenOut && tokenOut !== tokenIn) q.set('out', tokenOut)
  if (amount) q.set('amount', amount)
  const s = q.toString()
  return `${base.replace(/\/+$/, '')}/${s ? `?${s}` : ''}`
}
