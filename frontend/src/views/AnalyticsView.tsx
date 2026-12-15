import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { Address } from 'viem'
import { TokenIcon } from '../components/Brand'
import { dayLabel, VolumeChart } from '../components/VolumeChart'
import { usePoolTokens } from '../hooks/usePoolTokens'
import { AnalyticsEngine, MIN_USD_DEPTH_DMD, type Snapshot } from '../lib/analytics'
import { publicClient } from '../lib/client'
import { ADDRESSES, EXPLORER_URL, IS_DEPLOYED, LIMITS } from '../lib/config'
import { formatAmount, formatBps, shortAddress } from '../lib/format'
import { OFFICIAL_TOKENS } from '../lib/officialTokens'
import { DMD, isUnverified } from '../lib/tokens'
import type { Token } from '../lib/types'
import { useApp } from '../store'

/** Official stablecoins whose DMD pool gives the approximate US-dollar values. */
const STABLE = /^(USDC|USDT|DAI)(\.E)?$/i

// One engine for the whole session: switching tabs keeps what was read, and a refresh only reads new blocks.
let engine: AnalyticsEngine | null = null
let lastSnapshot: Snapshot | null = null
let inflight: Promise<Snapshot> | null = null

function loadSnapshot(onProgress: (step: string) => void): Promise<Snapshot> {
  engine ??= new AnalyticsEngine(publicClient, {
    factory: ADDRESSES.factory,
    wdmd: ADDRESSES.wdmd,
    nameRouter: ADDRESSES.nameRouter,
    maxPools: LIMITS.maxPoolsScanned,
    stables: OFFICIAL_TOKENS.filter((t) => t.address !== 'native' && STABLE.test(t.symbol)).map((t) => ({ address: t.address as Address, decimals: t.decimals })),
  })
  inflight ??= engine.load(onProgress).then((s) => (lastSnapshot = s)).finally(() => { inflight = null })
  return inflight
}

const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 })

/** DMD amounts: two decimals while small, whole numbers up to 100,000, then 123.4K / 4.2M. */
export function fmtDmd(n: number): string {
  if (!Number.isFinite(n) || n === 0) return '0'
  if (n < 0.01) return '< 0.01'
  if (n < 100) return n.toLocaleString('en-US', { maximumFractionDigits: 2 })
  if (n < 100_000) return Math.round(n).toLocaleString('en-US')
  return compact.format(n)
}

function fmtUsd(n: number): string {
  if (n < 100) return `$${n.toFixed(2)}`
  return n < 100_000 ? `$${Math.round(n).toLocaleString('en-US')}` : `$${compact.format(n)}`
}

type Delta = { text: string; dir: 'up' | 'down' | 'flat'; vs: string }
function delta(cur: number, prev: number, vs: string): Delta | null {
  if (prev <= 0) return null
  const pct = ((cur - prev) / prev) * 100
  const dir = pct > 0.05 ? 'up' : pct < -0.05 ? 'down' : 'flat'
  return { text: `${pct > 0 ? '+' : ''}${pct.toFixed(Math.abs(pct) < 10 ? 1 : 0)}%`, dir, vs }
}

function ago(t: number): string {
  const s = Math.max(0, Date.now() / 1000 - t)
  if (s < 90) return 'just now'
  if (s < 3_600) return `${Math.round(s / 60)} min ago`
  if (s < 86_400) return `${Math.round(s / 3_600)} h ago`
  return `${Math.round(s / 86_400)} d ago`
}

function Stat({ label, value, unit, sub, change }: { label: string; value: string; unit?: string; sub?: ReactNode; change?: Delta | null }) {
  return (
    <div className="card stat">
      <span className="stat-label">{label}</span>
      <span className="stat-value">{value}{unit && <small> {unit}</small>}</span>
      {change && (
        <span className={`delta ${change.dir}`}>
          <span aria-hidden="true">{change.dir === 'up' ? '▲ ' : change.dir === 'down' ? '▼ ' : ''}</span>
          {change.text} <span className="muted">vs {change.vs}</span>
        </span>
      )}
      {sub && <span className="stat-sub">{sub}</span>}
    </div>
  )
}

export function AnalyticsView() {
  const { block } = useApp()
  const [snap, setSnap] = useState<Snapshot | null>(lastSnapshot)
  const [loading, setLoading] = useState(false)
  const [progress, setProgress] = useState('Connecting to DMD Diamond')
  const [error, setError] = useState<string | null>(null)
  const [allPools, setAllPools] = useState(false)
  const live = useRef(true)
  const minute = block ? block.timestamp / 60n : 0n

  const refresh = useCallback(async () => {
    if (!IS_DEPLOYED) return
    setLoading(true)
    try {
      const s = await loadSnapshot((p) => live.current && setProgress(p))
      if (live.current) {
        setSnap(s)
        setError(null)
      }
    } catch {
      if (live.current) {
        setError(lastSnapshot
          ? 'Couldn’t update from the DMD Diamond network. These are the last numbers read; it will try again in a minute.'
          : 'Couldn’t read from the DMD Diamond network. It will try again in a minute.')
      }
    } finally {
      if (live.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])
  useEffect(() => {
    void refresh()
  }, [refresh, minute])

  const tokenAddrs = snap
    ? [...snap.pools.flatMap((p) => [p.token0, p.token1]), ...snap.recentPayments.flatMap((p) => (p.token === 'native' ? [] : [p.token]))]
    : []
  const meta = usePoolTokens(tokenAddrs)
  const tokenOf = (a: Address | 'native'): Token | undefined => (a === 'native' ? DMD : meta[a.toLowerCase()])
  const usd = (dmd: number) => (snap?.dmdUsd ? `≈ ${fmtUsd(dmd * snap.dmdUsd)}` : null)

  if (!IS_DEPLOYED) {
    return <section className="wide-panel analytics" aria-label="Analytics"><p className="empty">Analytics appear once DMDSwap’s contract addresses are set for this site.</p></section>
  }

  const t = snap?.totals
  const pools = snap ? (allPools ? snap.pools : snap.pools.slice(0, 10)) : []
  const lpPct = snap ? formatBps(snap.fee.lpShareBps) : ''

  return (
    <section className="wide-panel analytics" aria-label="Analytics" aria-busy={loading}>
      <div className="panel-head">
        <div>
          <h1>Analytics</h1>
          <p className="panel-sub">Read live from DMDSwap’s contracts on DMD Diamond. Amounts in DMD{snap?.dmdUsd ? `, with US-dollar estimates at 1 DMD ≈ ${fmtUsd(snap.dmdUsd)}` : ''}.</p>
        </div>
        <div className="panel-actions">
          {snap && (
            <span className="muted small">
              Block {snap.head.number.toLocaleString('en-US')} · {new Date(snap.head.timestamp * 1000).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}
            </span>
          )}
          <button className="btn ghost" onClick={() => void refresh()} disabled={loading}>{loading ? 'Updating…' : 'Refresh'}</button>
        </div>
      </div>
      {error && <div className="banner analytics-banner">{error}</div>}

      {!snap || !t ? (
        <p className="empty">{error ? 'No numbers yet.' : `${progress}…`}</p>
      ) : (
        <div className={`analytics-body${loading ? ' stale' : ''}`}>
          <div className="card hero">
            <div>
              <span className="stat-label">Total value locked</span>
              <div className="hero-value">{fmtDmd(t.tvl)} <small>DMD</small></div>
            </div>
            <div className="hero-side">
              {usd(t.tvl) && <span>{usd(t.tvl)}</span>}
              <span>{snap.poolCount.toLocaleString('en-US')} {snap.poolCount === 1 ? 'pool' : 'pools'}</span>
              {t.tvlPartial && <span className="warn-text">Pools whose tokens have no DMD price aren’t counted</span>}
            </div>
          </div>

          <div className="stats">
            <Stat label="Volume, last 24 hours" value={fmtDmd(t.vol24h)} unit="DMD" change={delta(t.vol24h, t.volPrev24h, 'previous 24 h')} sub={usd(t.vol24h)} />
            <Stat label="Volume, last 7 days" value={fmtDmd(t.vol7d)} unit="DMD" change={delta(t.vol7d, t.volPrev7d, 'previous 7 days')} sub={usd(t.vol7d)} />
            <Stat label="Fees, last 24 hours" value={fmtDmd(t.fees24h)} unit="DMD" sub={`${fmtDmd(t.lpFees24h)} DMD to liquidity providers`} />
            <Stat label="Swaps, last 24 hours" value={t.swaps24h.toLocaleString('en-US')} sub={`${t.swaps30d.toLocaleString('en-US')} in the last 30 days`} />
            <Stat label="Active wallets, last 30 days" value={`${t.activeWalletsCapped ? 'At least ' : ''}${t.activeWallets30d.toLocaleString('en-US')}`} sub="Swapped, added or removed liquidity, or paid a .dmd name" />
            <Stat label=".dmd payments, last 30 days" value={t.payments30d.toLocaleString('en-US')}
              sub={`Worth ${fmtDmd(t.paymentsValue30d)} DMD · from ${t.payers30d.toLocaleString('en-US')} ${t.payers30d === 1 ? 'wallet' : 'wallets'}`} />
          </div>

          <figure className="card chart-card">
            <figcaption>
              <strong>Daily trading volume</strong>
              <span className="muted small">Last 30 days, in DMD (days in UTC)</span>
            </figcaption>
            {t.vol30d > 0 ? <VolumeChart days={snap.daily} fmt={fmtDmd} /> : <p className="empty">No trades in the last 30 days yet.</p>}
            <details className="table-toggle">
              <summary>Show as a table</summary>
              <div className="table-scroll">
                <table className="pools">
                  <thead><tr><th scope="col">Day (UTC)</th><th scope="col" className="num">Volume (DMD)</th><th scope="col" className="num">Swaps</th></tr></thead>
                  <tbody>
                    {[...snap.daily].reverse().map((d, i) => (
                      <tr key={d.start}><td>{i === 0 ? 'Today so far' : dayLabel(d.start)}</td><td className="num">{fmtDmd(d.volume)}</td><td className="num">{d.swaps.toLocaleString('en-US')}</td></tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          </figure>

          <div className="section-head"><h2>Pools</h2><span className="muted small">By value locked</span></div>
          {!snap.pools.length ? <p className="empty card">No pools yet.</p> : (
            <div className="table-scroll">
              <table className="pools">
                <thead>
                  <tr>
                    <th scope="col">Pool</th>
                    <th scope="col" className="num">Value locked</th>
                    <th scope="col" className="num">Volume 24 h</th>
                    <th scope="col" className="num">Volume 7 days</th>
                    <th scope="col" className="num">Fees 24 h</th>
                    <th scope="col" className="num"><span title={`Last 7 days of the ${lpPct} of fees that go to liquidity providers, as a yearly rate`}>LP yield, yearly</span></th>
                  </tr>
                </thead>
                <tbody>
                  {pools.map((p) => {
                    const t0 = meta[p.token0.toLowerCase()]
                    const t1 = meta[p.token1.toLowerCase()]
                    return (
                      <tr key={p.pair}>
                        <td>
                          {t0 && t1 ? (
                            <>
                              <span className="pair-badges"><TokenIcon token={t0} size={22} /><TokenIcon token={t1} size={22} /></span>
                              <a className="pair-name" href={`${EXPLORER_URL}/address/${p.pair}`} target="_blank" rel="noreferrer noopener">{t0.symbol}/{t1.symbol}</a>
                              {(isUnverified(t0) || isUnverified(t1)) && <small className="unverified-note" title="Contains a token that isn’t on the DMDSwap default list">Unlisted token {shortAddress(isUnverified(t0) ? p.token0 : p.token1)}</small>}
                            </>
                          ) : <span className="muted">{shortAddress(p.pair)}</span>}
                        </td>
                        <td className="num">{p.tvl === null ? <span className="muted" title="Neither token has a DMD price">—</span> : `${fmtDmd(p.tvl)} DMD`}</td>
                        <td className="num">{fmtDmd(p.vol24h)}</td>
                        <td className="num">{fmtDmd(p.vol7d)}</td>
                        <td className="num">{fmtDmd(p.fees24h)}</td>
                        <td className="num">{p.lpApr === null ? '—' : `${(p.lpApr * 100).toFixed(p.lpApr < 0.1 ? 2 : 1)}%`}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
          {snap.pools.length > 10 && (
            <button className="btn ghost show-more" onClick={() => setAllPools((v) => !v)}>{allPools ? 'Show the top 10' : `Show all ${snap.pools.length} pools`}</button>
          )}

          <div className="section-head"><h2>Recent .dmd payments</h2><span className="muted small">Paid through DMDSwap</span></div>
          {!snap.recentPayments.length ? <p className="empty card">No .dmd payments in the last 30 days yet.</p> : (
            <ul className="card payments">
              {snap.recentPayments.map((p) => {
                const tok = tokenOf(p.token)
                return (
                  <li key={`${p.tx}:${p.block}:${p.name}`}>
                    <span><strong>{p.name}.dmd</strong> received <strong className="num">{tok ? `${formatAmount(p.amount, tok.decimals)} ${tok.symbol}` : '…'}</strong>
                      {p.value !== null && p.token !== 'native' && <span className="muted"> ({fmtDmd(p.value)} DMD)</span>}
                    </span>
                    <span className="muted small">
                      from {shortAddress(p.payer)} · <a className="link" href={`${EXPLORER_URL}/tx/${p.tx}`} target="_blank" rel="noreferrer noopener">{ago(p.timestamp)}</a>
                    </span>
                  </li>
                )
              })}
            </ul>
          )}

          <details className="card method">
            <summary>How these numbers are worked out</summary>
            <ul>
              <li>Everything is read from DMDSwap’s own contracts on DMD Diamond: pool balances, trades, liquidity changes and payments through the name router. No outside data service is used, so anyone can check the numbers on the explorer.</li>
              <li>Amounts are in DMD. Each token’s DMD price comes from its deepest DMDSwap pool with DMD, or with a token that already has a DMD price. Pools whose tokens have no DMD price aren’t counted in value locked.</li>
              <li>Volume counts every pool a trade passes through, so a trade routed through two pools counts in both, valued at today’s pool prices.</li>
              <li>Fees are volume × the {formatBps(snap.fee.feeBps)} swap fee; {lpPct} of each fee goes to the pool’s liquidity providers.</li>
              <li>LP yield is the last 7 days of liquidity-provider fees as a yearly rate of the pool’s value. Past fees don’t promise future returns.</li>
              <li>Active wallets are the wallets that swapped, added or removed liquidity, or paid a .dmd name in the last 30 days.</li>
              <li>US-dollar estimates appear only when an official stablecoin pool holds at least {MIN_USD_DEPTH_DMD.toLocaleString('en-US')} DMD.</li>
            </ul>
          </details>
        </div>
      )}
    </section>
  )
}
