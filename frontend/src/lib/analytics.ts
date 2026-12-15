import { formatUnits, getAbiItem, zeroAddress, type Address, type Hash, type PublicClient } from 'viem'
import { erc20Abi, factoryAbi, nameRouterAbi, pairAbi } from '../abi/generated'

/**
 * DMDSwap analytics, computed only from the chain (no indexer, no third-party API): pools and reserves from the
 * factory, trades from pool Swap events, liquidity changes from Mint/Burn, .dmd payments from the name router's
 * NamePayment events. Values are in DMD, priced with the pools' own current prices.
 *
 * The engine keeps what it has read between refreshes, so a refresh only reads the blocks added since.
 */

export type Rpc = Pick<PublicClient, 'getBlock' | 'getBlockNumber' | 'readContract' | 'getLogs' | 'getTransaction'>

export type AnalyticsConfig = {
  factory: Address
  wdmd: Address
  nameRouter: Address
  maxPools: number
  /** Official USD stablecoins. Used only to show an approximate US-dollar value next to DMD amounts. */
  stables: { address: Address; decimals: number }[]
}

export const DAY = 86_400
/** A pool must hold at least this much DMD value on its priced side before it may set another token's price. */
export const MIN_PRICING_DEPTH_DMD = 10
/** The DMD side of a stablecoin pool must hold at least this much before a US-dollar value is shown. */
export const MIN_USD_DEPTH_DMD = 1_000
/** Most transactions looked up per refresh to count active wallets (each lookup is one RPC call). */
export const MAX_TX_LOOKUPS = 2_000
const FIRST_LOG_STEP = 50_000n
const MAX_LOG_STEP = 1_000_000n

export type PoolStat = {
  pair: Address
  token0: Address
  token1: Address
  decimals0: number
  decimals1: number
  reserve0: bigint
  reserve1: bigint
  /** Value locked in DMD; null when neither token has a DMD price. */
  tvl: number | null
  vol24h: number
  vol7d: number
  swaps24h: number
  fees24h: number
  /** Yearly return for liquidity providers from the last 7 days of trading fees; null without a TVL. */
  lpApr: number | null
}

export type DayStat = { start: number; volume: number; swaps: number }

export type Payment = {
  name: string
  payer: Address
  recipient: Address
  token: Address | 'native'
  amount: bigint
  /** DMD value, when the token has a price. */
  value: number | null
  block: bigint
  timestamp: number
  tx: Hash
}

export type Snapshot = {
  head: { number: bigint; timestamp: number }
  fee: { feeBps: number; lpShareBps: number; protocolShareBps: number }
  /** US dollars per DMD from the deepest official stablecoin pool, or null. */
  dmdUsd: number | null
  pools: PoolStat[]
  poolCount: number
  totals: {
    tvl: number
    /** Some pools hold only tokens without a DMD price, so their value isn't counted. */
    tvlPartial: boolean
    vol24h: number
    volPrev24h: number
    vol7d: number
    volPrev7d: number
    vol30d: number
    fees24h: number
    lpFees24h: number
    protocolFees24h: number
    fees7d: number
    swaps24h: number
    swaps30d: number
    activeWallets30d: number
    /** More transactions than MAX_TX_LOOKUPS: the wallet count is a lower bound. */
    activeWalletsCapped: boolean
    payments24h: number
    payments30d: number
    paymentsValue30d: number
    payers30d: number
  }
  daily: DayStat[]
  recentPayments: Payment[]
  unpricedTokens: Address[]
}

// ─────────────────────────────────────────────────────────────── pure helpers (unit tested)

export const lower = (a: string) => a.toLowerCase()
const toNum = (v: bigint, decimals: number) => Number(formatUnits(v, decimals))

export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i], i)
    }
  }))
  return out
}

export type PricedPool = { token0: Address; token1: Address; r0: number; r1: number }

/**
 * DMD price of each token (DMD per whole token). WDMD is 1. Each token is priced from its DEEPEST pool with a priced
 * token, so a tiny pool set up at a silly price can't move it while a deeper route exists. A pool needs
 * MIN_PRICING_DEPTH_DMD of value on its priced side, and never prices a token from a price it set itself.
 */
export function priceTokens(pools: PricedPool[], wdmd: Address, minDepth = MIN_PRICING_DEPTH_DMD): Map<string, number> {
  type P = { p: number; depth: number; via: number }
  const w = lower(wdmd)
  let price = new Map<string, P>([[w, { p: 1, depth: Infinity, via: -1 }]])
  for (let pass = 0; pass < 6; pass++) {
    const next = new Map<string, P>([[w, price.get(w)!]])
    pools.forEach((pool, i) => {
      const sides: [Address, number, Address, number][] = [[pool.token0, pool.r0, pool.token1, pool.r1], [pool.token1, pool.r1, pool.token0, pool.r0]]
      for (const [known, rKnown, other, rOther] of sides) {
        const k = price.get(lower(known))
        if (!k || k.via === i || lower(other) === w || !(rOther > 0)) continue
        const depth = rKnown * k.p
        if (!(depth >= minDepth)) continue
        const prev = next.get(lower(other))
        if (!prev || depth > prev.depth) next.set(lower(other), { p: depth / rOther, depth, via: i })
      }
    })
    const same = next.size === price.size && [...next].every(([key, v]) => price.get(key)?.p === v.p)
    price = next
    if (same) break
  }
  return new Map([...price].map(([key, v]) => [key, v.p]))
}

/** Value locked in a pool, in DMD. One unpriced side counts as equal to the priced side (x·y=k pools are balanced). */
export function poolTvl(r0: number, r1: number, p0: number | undefined, p1: number | undefined): number | null {
  if (p0 !== undefined && p1 !== undefined) return r0 * p0 + r1 * p1
  if (p0 !== undefined) return 2 * r0 * p0
  if (p1 !== undefined) return 2 * r1 * p1
  return null
}

/** DMD value of one swap: the average of what went in and what came out, or the priced side alone. */
export function swapValue(
  amounts: { a0in: bigint; a1in: bigint; a0out: bigint; a1out: bigint },
  d0: number, d1: number, p0: number | undefined, p1: number | undefined,
): number {
  const v0 = p0 !== undefined ? toNum(amounts.a0in + amounts.a0out, d0) * p0 : undefined
  const v1 = p1 !== undefined ? toNum(amounts.a1in + amounts.a1out, d1) * p1 : undefined
  if (v0 !== undefined && v1 !== undefined) return (v0 + v1) / 2
  return v0 ?? v1 ?? 0
}

/** Start of the UTC day that contains `t`. */
export const utcDay = (t: number) => Math.floor(t / DAY) * DAY

/** Index of the last boundary at or below `block` (boundaries ascending), or -1. */
export function bucketOf(block: bigint, boundaries: bigint[]): number {
  let lo = 0
  let hi = boundaries.length - 1
  let ans = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (boundaries[mid] <= block) {
      ans = mid
      lo = mid + 1
    } else hi = mid - 1
  }
  return ans
}

// ─────────────────────────────────────────────────────────────── chain access

type Sample = { n: bigint; t: number }

/** Finds the block at a given time. DMD blocks are final when produced, so answers are cached for good. */
export class BlockClock {
  private samples = new Map<bigint, number>()
  private found = new Map<number, bigint>()
  constructor(private rpc: Rpc) {}

  note(n: bigint, t: number) {
    this.samples.set(n, t)
  }

  async at(n: bigint): Promise<number> {
    const hit = this.samples.get(n)
    if (hit !== undefined) return hit
    const b = await this.rpc.getBlock({ blockNumber: n })
    const t = Number(b.timestamp)
    this.samples.set(n, t)
    return t
  }

  private bracket(target: number): { lo: Sample | null; hi: Sample | null } {
    let lo: Sample | null = null
    let hi: Sample | null = null
    for (const [n, t] of this.samples) {
      if (t < target) {
        if (!lo || n > lo.n) lo = { n, t }
      } else if (!hi || n < hi.n) hi = { n, t }
    }
    return { lo, hi }
  }

  /** First block whose timestamp is >= target; head + 1 when the target is later than the head. */
  async firstAtOrAfter(target: number, head: Sample): Promise<bigint> {
    if (head.t < target) return head.n + 1n
    const cached = this.found.get(target)
    if (cached !== undefined) return cached
    // Keep memory flat on a page left open for days (rolling windows add new targets every refresh).
    if (this.samples.size > 5_000) this.samples.clear()
    if (this.found.size > 2_000) this.found.clear()
    this.note(head.n, head.t)
    let { lo, hi } = this.bracket(target)
    hi = hi ?? head
    if (!lo) {
      // No block before the target is known yet: step back from the closest later block, estimating from the
      // recent block rate and doubling the distance until a block before the target turns up.
      const ref = head.n > 1_000n ? head.n - 1_000n : 0n
      const refT = await this.at(ref)
      const secsPerBlock = head.n > ref ? Math.max((head.t - refT) / Number(head.n - ref), 0.05) : 1
      let back = BigInt(Math.ceil(((hi.t - target) / secsPerBlock) * 1.1)) + 1n
      for (;;) {
        const n: bigint = hi.n > back ? hi.n - back : 0n
        const t = await this.at(n)
        if (t < target) {
          lo = { n, t }
          break
        }
        hi = { n, t }
        if (n === 0n) {
          this.found.set(target, 0n)
          return 0n
        }
        back *= 2n
      }
    }
    let slow = 0
    while (hi.n - lo.n > 1n) {
      const width = hi.n - lo.n
      let guess: bigint
      if (slow < 2 && hi.t > lo.t) {
        const frac = (target - lo.t) / (hi.t - lo.t)
        guess = lo.n + BigInt(Math.floor(Number(width) * frac))
      } else {
        guess = (lo.n + hi.n) / 2n
        slow = 0
      }
      if (guess <= lo.n) guess = lo.n + 1n
      if (guess >= hi.n) guess = hi.n - 1n
      const t = await this.at(guess)
      if (t < target) lo = { n: guess, t }
      else hi = { n: guess, t }
      slow = hi.n - lo.n > width / 2n ? slow + 1 : 0
    }
    this.found.set(target, hi.n)
    return hi.n
  }
}

type LogQuery = Parameters<Rpc['getLogs']>[0]

/** Reads logs in block ranges that grow while the node keeps up and shrink when it refuses or times out. */
export async function scanLogs(rpc: Rpc, query: Omit<NonNullable<LogQuery>, 'fromBlock' | 'toBlock' | 'blockHash'>, from: bigint, to: bigint, step: { size: bigint }) {
  const out: Awaited<ReturnType<Rpc['getLogs']>> = []
  let start = from
  while (start <= to) {
    const end = start + step.size - 1n < to ? start + step.size - 1n : to
    try {
      const logs = await rpc.getLogs({ ...query, fromBlock: start, toBlock: end } as NonNullable<LogQuery>)
      out.push(...logs)
      start = end + 1n
      if (step.size < MAX_LOG_STEP) step.size *= 2n
    } catch (e) {
      if (end === start) throw e
      step.size = step.size / 4n > 0n ? step.size / 4n : 1n
    }
  }
  return out
}

// ─────────────────────────────────────────────────────────────── engine

const SWAP = getAbiItem({ abi: pairAbi, name: 'Swap' })
const MINT = getAbiItem({ abi: pairAbi, name: 'Mint' })
const BURN = getAbiItem({ abi: pairAbi, name: 'Burn' })
const NAME_PAYMENT = getAbiItem({ abi: nameRouterAbi, name: 'NamePayment' })

type SwapRec = { pair: string; block: bigint; tx: Hash; a0in: bigint; a1in: bigint; a0out: bigint; a1out: bigint }
type TxRec = { block: bigint; tx: Hash }
type PayRec = { block: bigint; tx: Hash; payer: Address; recipient: Address; token: Address; amount: bigint; name: string }
type PairInfo = { pair: Address; token0: Address; token1: Address }

export type Progress = (step: string) => void

export class AnalyticsEngine {
  private clock: BlockClock
  private pairsByIndex: PairInfo[] = []
  private decimals = new Map<string, number>()
  private swaps = new Map<string, SwapRec>()
  private liq = new Map<string, TxRec>()
  private pays = new Map<string, PayRec>()
  private scanned: { from: bigint; to: bigint } | null = null
  private scannedPairs = new Set<string>()
  private txFrom = new Map<string, string>()
  private pairStep = { size: FIRST_LOG_STEP }
  private nameStep = { size: FIRST_LOG_STEP }

  constructor(private rpc: Rpc, private cfg: AnalyticsConfig) {
    this.clock = new BlockClock(rpc)
  }

  private async readPairs(): Promise<PairInfo[]> {
    const n = Number(await this.rpc.readContract({ address: this.cfg.factory, abi: factoryAbi, functionName: 'allPairsLength' }))
    const count = Math.min(n, this.cfg.maxPools)
    const fresh = Array.from({ length: Math.max(0, count - this.pairsByIndex.length) }, (_, i) => this.pairsByIndex.length + i)
    const added = await mapLimit(fresh, 8, async (i) => {
      const pair = await this.rpc.readContract({ address: this.cfg.factory, abi: factoryAbi, functionName: 'allPairs', args: [BigInt(i)] })
      const [token0, token1] = await Promise.all([
        this.rpc.readContract({ address: pair, abi: pairAbi, functionName: 'token0' }),
        this.rpc.readContract({ address: pair, abi: pairAbi, functionName: 'token1' }),
      ])
      return { pair, token0, token1 }
    })
    this.pairsByIndex.push(...added)
    return this.pairsByIndex
  }

  private async decimalsOf(token: Address): Promise<number> {
    const k = lower(token)
    if (k === lower(this.cfg.wdmd)) return 18
    const hit = this.decimals.get(k)
    if (hit !== undefined) return hit
    let d = 18
    try {
      const v = Number(await this.rpc.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }))
      if (Number.isInteger(v) && v >= 0 && v <= 36) d = v
    } catch { /* non-standard token: assume 18 */ }
    this.decimals.set(k, d)
    return d
  }

  private async feeConfig() {
    try {
      const c = await this.rpc.readContract({ address: this.cfg.factory, abi: factoryAbi, functionName: 'swapConfig' })
      // A share whose receiver isn't set stays with the liquidity providers.
      const admin = c.adminFeeTo !== zeroAddress ? Number(c.adminShareBps) : 0
      const dao = c.daoFeeTo !== zeroAddress ? Number(c.daoShareBps) : 0
      const protocol = Math.min(10_000, admin + dao)
      return { feeBps: Number(c.feeBps), lpShareBps: 10_000 - protocol, protocolShareBps: protocol }
    } catch {
      const fee = await this.rpc.readContract({ address: this.cfg.factory, abi: factoryAbi, functionName: 'swapFeeBps' })
      return { feeBps: Number(fee), lpShareBps: 10_000, protocolShareBps: 0 }
    }
  }

  private async readPairLogs(pairs: Address[], from: bigint, to: bigint) {
    if (!pairs.length || from > to) return
    const logs = await scanLogs(this.rpc, { address: pairs, events: [SWAP, MINT, BURN] } as never, from, to, this.pairStep)
    for (const log of logs as unknown as { eventName: string; args: Record<string, bigint>; address: Address; blockNumber: bigint; transactionHash: Hash; logIndex: number }[]) {
      const key = `${log.transactionHash}:${log.logIndex}`
      if (log.eventName === 'Swap') {
        const a = log.args
        this.swaps.set(key, { pair: lower(log.address), block: log.blockNumber, tx: log.transactionHash, a0in: a.amount0In, a1in: a.amount1In, a0out: a.amount0Out, a1out: a.amount1Out })
      } else if (log.eventName === 'Mint' || log.eventName === 'Burn') {
        this.liq.set(key, { block: log.blockNumber, tx: log.transactionHash })
      }
    }
  }

  private async readPaymentLogs(from: bigint, to: bigint) {
    if (from > to) return
    const logs = await scanLogs(this.rpc, { address: this.cfg.nameRouter, event: NAME_PAYMENT } as never, from, to, this.nameStep)
    for (const log of logs as unknown as { args: { sender: Address; recipient: Address; tokenOut: Address; amountOut: bigint; name: string }; blockNumber: bigint; transactionHash: Hash; logIndex: number }[]) {
      const a = log.args
      this.pays.set(`${log.transactionHash}:${log.logIndex}`, {
        block: log.blockNumber, tx: log.transactionHash, payer: a.sender, recipient: a.recipient, token: a.tokenOut, amount: a.amountOut,
        name: String(a.name ?? '').replace(/[^\x20-\x7E]/g, '').slice(0, 64),
      })
    }
  }

  async load(onProgress: Progress = () => {}): Promise<Snapshot> {
    onProgress('Reading the latest block')
    const headBlock = await this.rpc.getBlock({ blockTag: 'latest' })
    const head = { n: headBlock.number ?? (await this.rpc.getBlockNumber()), t: Number(headBlock.timestamp) }
    this.clock.note(head.n, head.t)

    onProgress('Reading pools')
    const [pairs, fee] = await Promise.all([this.readPairs(), this.feeConfig()])
    const reserves = await mapLimit(pairs, 8, (p) => this.rpc.readContract({ address: p.pair, abi: pairAbi, functionName: 'getReserves' }))
    const tokens = [...new Set(pairs.flatMap((p) => [lower(p.token0), lower(p.token1)]))]
    await mapLimit(tokens, 8, (t) => this.decimalsOf(t as Address))
    const dec = (t: Address) => this.decimals.get(lower(t)) ?? 18

    const human = pairs.map((p, i) => ({ token0: p.token0, token1: p.token1, r0: toNum(reserves[i][0], dec(p.token0)), r1: toNum(reserves[i][1], dec(p.token1)) }))
    const price = priceTokens(human, this.cfg.wdmd)
    const priceOf = (t: Address) => price.get(lower(t))

    // ── time windows (UTC days for the chart; rolling windows for the totals)
    onProgress('Finding the last 30 days of blocks')
    const now = head.t
    const firstDay = utcDay(now) - 29 * DAY
    const dayStarts = Array.from({ length: 30 }, (_, i) => firstDay + i * DAY)
    const windowStart = await this.clock.firstAtOrAfter(firstDay, head)
    const rollingTargets = [now - DAY, now - 2 * DAY, now - 7 * DAY, now - 14 * DAY]
    const found = await mapLimit([...dayStarts.slice(1), ...rollingTargets], 6, (t) => this.clock.firstAtOrAfter(t, head))
    const dayBlocks = [windowStart, ...found.slice(0, 29)]
    const [b24, b48, b7, b14] = found.slice(29)

    // ── events (only the blocks not read before)
    onProgress('Reading trades and payments')
    const allPairs = pairs.map((p) => p.pair)
    if (!this.scanned || windowStart < this.scanned.from) {
      this.swaps.clear(); this.liq.clear(); this.pays.clear(); this.scannedPairs.clear()
      await this.readPairLogs(allPairs, windowStart, head.n)
      await this.readPaymentLogs(windowStart, head.n)
    } else {
      const newPairs = allPairs.filter((p) => !this.scannedPairs.has(lower(p)))
      await this.readPairLogs(newPairs, this.scanned.from, this.scanned.to)
      await this.readPairLogs(allPairs, this.scanned.to + 1n, head.n)
      await this.readPaymentLogs(this.scanned.to + 1n, head.n)
    }
    for (const p of allPairs) this.scannedPairs.add(lower(p))
    this.scanned = { from: windowStart, to: head.n > (this.scanned?.to ?? 0n) ? head.n : this.scanned!.to }
    for (const map of [this.swaps, this.liq, this.pays] as Map<string, { block: bigint }>[]) {
      for (const [k, v] of map) if (v.block < windowStart) map.delete(k)
    }

    // ── trading volume
    const byPair = new Map(pairs.map((p, i) => [lower(p.pair), { p, i }]))
    const poolVol = pairs.map(() => ({ v24: 0, v7: 0, s24: 0 }))
    const daily: DayStat[] = dayStarts.map((start) => ({ start, volume: 0, swaps: 0 }))
    let vol24h = 0, volPrev24h = 0, vol7d = 0, volPrev7d = 0, vol30d = 0, swaps24h = 0, swaps30d = 0
    for (const s of this.swaps.values()) {
      const info = byPair.get(s.pair)
      if (!info) continue
      const { p, i } = info
      const v = swapValue(s, dec(p.token0), dec(p.token1), priceOf(p.token0), priceOf(p.token1))
      vol30d += v
      swaps30d++
      const d = bucketOf(s.block, dayBlocks)
      if (d >= 0) {
        daily[d].volume += v
        daily[d].swaps++
      }
      if (s.block >= b24) { vol24h += v; swaps24h++; poolVol[i].v24 += v; poolVol[i].s24++ }
      else if (s.block >= b48) volPrev24h += v
      if (s.block >= b7) { vol7d += v; poolVol[i].v7 += v }
      else if (s.block >= b14) volPrev7d += v
    }

    const feeRate = fee.feeBps / 10_000
    const lpShare = fee.lpShareBps / 10_000
    let tvl = 0
    let tvlPartial = false
    const pools: PoolStat[] = pairs.map((p, i) => {
      const t = poolTvl(human[i].r0, human[i].r1, priceOf(p.token0), priceOf(p.token1))
      if (t === null) {
        if (reserves[i][0] > 0n || reserves[i][1] > 0n) tvlPartial = true
      } else tvl += t
      const yearlyLpFees = poolVol[i].v7 * feeRate * lpShare * (365 / 7)
      return {
        pair: p.pair, token0: p.token0, token1: p.token1, decimals0: dec(p.token0), decimals1: dec(p.token1),
        reserve0: reserves[i][0], reserve1: reserves[i][1], tvl: t,
        vol24h: poolVol[i].v24, vol7d: poolVol[i].v7, swaps24h: poolVol[i].s24, fees24h: poolVol[i].v24 * feeRate,
        lpApr: t && t > 0 ? yearlyLpFees / t : null,
      }
    })

    // ── payments to DMD Names
    const payValue = (r: PayRec) => {
      if (r.token === zeroAddress) return toNum(r.amount, 18)
      const p = priceOf(r.token)
      return p === undefined ? null : toNum(r.amount, dec(r.token)) * p
    }
    let payments24h = 0, paymentsValue30d = 0
    const payers = new Set<string>()
    const payList = [...this.pays.values()]
    for (const r of payList) {
      if (r.block >= b24) payments24h++
      paymentsValue30d += payValue(r) ?? 0
      payers.add(lower(r.payer))
    }
    const recent = payList.sort((a, b) => (a.block === b.block ? 0 : a.block > b.block ? -1 : 1)).slice(0, 8)
    const recentPayments: Payment[] = await mapLimit(recent, 4, async (r) => ({
      name: r.name, payer: r.payer, recipient: r.recipient, token: r.token === zeroAddress ? 'native' as const : r.token,
      amount: r.amount, value: payValue(r), block: r.block, timestamp: await this.clock.at(r.block), tx: r.tx,
    }))

    // ── active wallets: the senders of every trade, liquidity change and payment in the window
    onProgress('Counting active wallets')
    const hashes = [...new Set([...this.swaps.values(), ...this.liq.values()].sort((a, b) => (a.block > b.block ? -1 : 1)).map((r) => r.tx))]
    const unknown = hashes.filter((h) => !this.txFrom.has(h)).slice(0, MAX_TX_LOOKUPS)
    await mapLimit(unknown, 8, async (h) => {
      try {
        const tx = await this.rpc.getTransaction({ hash: h })
        this.txFrom.set(h, lower(tx.from))
      } catch { /* skipped; counted on the next refresh */ }
    })
    const wallets = new Set<string>(payers)
    let missing = 0
    for (const h of hashes) {
      const from = this.txFrom.get(h)
      if (from) wallets.add(from)
      else missing++
    }

    // ── US dollar reference (official stablecoins only)
    let dmdUsd: number | null = null
    let usdDepth = 0
    for (const s of this.cfg.stables) {
      const i = pairs.findIndex((p) => {
        const set = [lower(p.token0), lower(p.token1)]
        return set.includes(lower(s.address)) && set.includes(lower(this.cfg.wdmd))
      })
      if (i < 0) continue
      const wIs0 = lower(pairs[i].token0) === lower(this.cfg.wdmd)
      const w = wIs0 ? human[i].r0 : human[i].r1
      const usd = toNum(wIs0 ? reserves[i][1] : reserves[i][0], s.decimals)
      if (w >= MIN_USD_DEPTH_DMD && w > usdDepth && usd > 0) {
        usdDepth = w
        dmdUsd = usd / w
      }
    }

    const protocolShare = fee.protocolShareBps / 10_000
    const fees24h = vol24h * feeRate
    return {
      head: { number: head.n, timestamp: head.t },
      fee,
      dmdUsd,
      pools: pools.sort((a, b) => (b.tvl ?? -1) - (a.tvl ?? -1) || b.vol24h - a.vol24h),
      poolCount: pairs.length,
      totals: {
        tvl, tvlPartial, vol24h, volPrev24h, vol7d, volPrev7d, vol30d,
        fees24h, lpFees24h: fees24h * lpShare, protocolFees24h: fees24h * protocolShare, fees7d: vol7d * feeRate,
        swaps24h, swaps30d,
        activeWallets30d: wallets.size, activeWalletsCapped: missing > 0,
        payments24h, payments30d: payList.length, paymentsValue30d, payers30d: payers.size,
      },
      daily,
      recentPayments,
      unpricedTokens: tokens.filter((t) => !price.has(t)) as Address[],
    }
  }
}
