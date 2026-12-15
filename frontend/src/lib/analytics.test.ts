import type { Address } from 'viem'
import { describe, expect, it } from 'vitest'
import { BlockClock, bucketOf, DAY, mapLimit, poolTvl, priceTokens, scanLogs, swapValue, utcDay, type Rpc } from './analytics'

const W = '0x2B1Bb4D22309af4330C216D797298b63Dbe97eA6' as Address
const A = '0x00000000000000000000000000000000000000aa' as Address
const B = '0x00000000000000000000000000000000000000bb' as Address
const C = '0x00000000000000000000000000000000000000cc' as Address

describe('priceTokens', () => {
  it('prices a token from its WDMD pool', () => {
    const p = priceTokens([{ token0: W, token1: A, r0: 1_000, r1: 10_000 }], W)
    expect(p.get(W.toLowerCase())).toBe(1)
    expect(p.get(A.toLowerCase())).toBeCloseTo(0.1)
  })
  it('prices a token two hops away and uses the deepest pool', () => {
    const p = priceTokens([
      { token0: A, token1: W, r0: 100_000, r1: 10_000 }, // A = 0.1 DMD
      { token0: A, token1: B, r0: 50_000, r1: 25_000 }, // B = 0.2 DMD (5,000 DMD deep)
      { token0: B, token1: W, r0: 10, r1: 50 }, // shallow direct pool says B = 5 DMD, but only 50 DMD deep
    ], W)
    // The 5,000-DMD-deep route through A wins over the 50-DMD direct pool.
    expect(p.get(B.toLowerCase())).toBeCloseTo(0.2)
    const q = priceTokens([
      { token0: A, token1: W, r0: 100_000, r1: 10_000 },
      { token0: A, token1: B, r0: 50_000, r1: 25_000 },
      { token0: B, token1: W, r0: 1, r1: 5 }, // 5 DMD deep: too shallow to set a price
    ], W)
    expect(q.get(B.toLowerCase())).toBeCloseTo(0.2)
  })
  it('leaves tokens without a priced route unpriced', () => {
    const p = priceTokens([{ token0: B, token1: C, r0: 1, r1: 1 }], W)
    expect(p.has(B.toLowerCase())).toBe(false)
    expect(p.has(C.toLowerCase())).toBe(false)
  })
})

describe('values', () => {
  it('pool TVL counts both sides, or doubles the only priced side', () => {
    expect(poolTvl(100, 1_000, 1, 0.1)).toBe(200)
    expect(poolTvl(100, 1_000, 1, undefined)).toBe(200)
    expect(poolTvl(100, 1_000, undefined, 0.1)).toBe(200)
    expect(poolTvl(100, 1_000, undefined, undefined)).toBeNull()
  })
  it('swap value averages in and out when both are priced', () => {
    const s = { a0in: 10n * 10n ** 18n, a1in: 0n, a0out: 0n, a1out: 95n * 10n ** 6n }
    expect(swapValue(s, 18, 6, 1, 0.1)).toBeCloseTo((10 + 9.5) / 2)
    expect(swapValue(s, 18, 6, 1, undefined)).toBeCloseTo(10)
    expect(swapValue(s, 18, 6, undefined, 0.1)).toBeCloseTo(9.5)
    expect(swapValue(s, 18, 6, undefined, undefined)).toBe(0)
  })
  it('buckets blocks into days and finds UTC midnight', () => {
    const b = [100n, 200n, 300n]
    expect(bucketOf(99n, b)).toBe(-1)
    expect(bucketOf(100n, b)).toBe(0)
    expect(bucketOf(250n, b)).toBe(1)
    expect(bucketOf(10_000n, b)).toBe(2)
    expect(utcDay(1_797_256_679)).toBe(1_797_206_400)
    expect(utcDay(1_797_206_400) % DAY).toBe(0)
  })
  it('mapLimit keeps order and limits concurrency', async () => {
    let running = 0
    let peak = 0
    const out = await mapLimit([5, 1, 4, 2, 3], 2, async (x) => {
      running++
      peak = Math.max(peak, running)
      await new Promise((r) => setTimeout(r, x))
      running--
      return x * 10
    })
    expect(out).toEqual([50, 10, 40, 20, 30])
    expect(peak).toBeLessThanOrEqual(2)
  })
})

/** Chain with uneven block times: 5 s blocks, a 6-hour pause, then 1 s blocks, then 60 s blocks. */
function fakeChain() {
  const ts: number[] = []
  let t = 1_700_000_000
  for (let i = 0; i < 20_000; i++) ts.push((t += 5))
  t += 6 * 3600
  for (let i = 0; i < 30_000; i++) ts.push((t += 1))
  for (let i = 0; i < 10_000; i++) ts.push((t += 60))
  let calls = 0
  const rpc = {
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => {
      calls++
      return { number: blockNumber, timestamp: BigInt(ts[Number(blockNumber)]) }
    },
  } as unknown as Rpc
  return { ts, rpc, calls: () => calls }
}

describe('BlockClock', () => {
  it('finds the first block at or after a time, matching a brute-force search', async () => {
    const { ts, rpc, calls } = fakeChain()
    const clock = new BlockClock(rpc)
    const head = { n: BigInt(ts.length - 1), t: ts[ts.length - 1] }
    const targets = [ts[0] - 10, ts[0], ts[123] + 2, ts[19_999] + 100, ts[20_000] - 1, ts[20_000], ts[35_000] + 0.5, ts[55_555] - 30, head.t, head.t + 1]
    for (let i = 0; i < 40; i++) targets.push(ts[0] + Math.floor(((head.t - ts[0]) * i) / 40) + 7)
    for (const target of targets) {
      const expected = target > head.t ? ts.length : ts.findIndex((x) => x >= target)
      expect(await clock.firstAtOrAfter(target, head)).toBe(BigInt(expected))
    }
    expect(calls()).toBeLessThan(targets.length * 25)
  })
})

describe('scanLogs', () => {
  it('shrinks the range when the node refuses and still returns every log once, in order', async () => {
    const all = Array.from({ length: 500 }, (_, i) => ({ blockNumber: BigInt(i * 997), logIndex: 0 }))
    let refusals = 0
    const rpc = {
      getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
        if (toBlock - fromBlock > 30_000n) {
          refusals++
          throw new Error('query returned more than 10000 results')
        }
        return all.filter((l) => l.blockNumber >= fromBlock && l.blockNumber <= toBlock)
      },
    } as unknown as Rpc
    const step = { size: 50_000n }
    const logs = await scanLogs(rpc, {} as never, 0n, 500_000n, step)
    expect(logs.map((l) => l.blockNumber)).toEqual(all.map((l) => l.blockNumber))
    expect(refusals).toBeGreaterThan(0)
  })
  it('gives up only when a single block fails', async () => {
    const rpc = { getLogs: async () => { throw new Error('down') } } as unknown as Rpc
    await expect(scanLogs(rpc, {} as never, 10n, 20n, { size: 4n })).rejects.toThrow('down')
  })
})
