import { describe, expect, it } from 'vitest'
import { normalizeLinkAmount, normalizeLinkToken, parseSwapLink, swapLinkUrl, withoutSwapLink } from './swapLink'

const DGLD = '0xc6e7DF5E7b4f2A278906862b61205850344D4e7d'

describe('swap links', () => {
  it('builds a link the site reads back', () => {
    const url = swapLinkUrl({ in: 'dmd', out: DGLD.toLowerCase(), amount: '12.5' })
    expect(url).toBe(`https://dmdswap.xyz/?in=DMD&out=${DGLD}&amount=12.5`)
    expect(parseSwapLink(new URL(url).search)).toEqual({ in: 'DMD', out: DGLD, amount: '12.5' })
  })
  it('accepts only DMD, WDMD and addresses as tokens, never symbols', () => {
    expect(normalizeLinkToken('WdMd')).toBe('WDMD')
    expect(normalizeLinkToken('USDC')).toBeNull()
    expect(normalizeLinkToken('0x123')).toBeNull()
    expect(parseSwapLink('?in=USDC&out=DMD')).toEqual({ out: 'DMD' })
  })
  it('accepts only positive plain amounts', () => {
    expect(normalizeLinkAmount('0.001')).toBe('0.001')
    for (const bad of ['0', '0.000', '-1', '1e18', '1,5', ' ', 'abc', '1.']) expect(normalizeLinkAmount(bad)).toBeNull()
  })
  it('drops a token that is the same on both sides', () => {
    expect(parseSwapLink('?in=DMD&out=dmd&amount=1')).toEqual({ in: 'DMD', amount: '1' })
  })
  it('ignores pages without swap parameters and keeps other parameters', () => {
    expect(parseSwapLink('?ref=x')).toBeNull()
    expect(withoutSwapLink('?in=DMD&ref=x&amount=2')).toBe('?ref=x')
    expect(withoutSwapLink('?in=DMD')).toBe('')
  })
})
