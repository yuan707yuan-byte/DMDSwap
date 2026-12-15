import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import type { DayStat } from '../lib/analytics'

const H = 256
// The top band leaves room for the tooltip above the tallest bar.
const PAD = { l: 52, r: 8, t: 50, b: 28 }

/** Round tick step (1, 2, 2.5, 5 × 10^k) giving about `count` intervals up to `max`. */
export function niceTicks(max: number, count = 4): number[] {
  if (!(max > 0)) return [0, 1]
  const raw = max / count
  const mag = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag
  const n = Math.ceil(max / step - 1e-9)
  return Array.from({ length: n + 1 }, (_, i) => +(i * step).toPrecision(12))
}

const axisNum = (v: number) =>
  v >= 1_000 ? new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(v) : String(+v.toPrecision(4))

export const dayLabel = (start: number) => new Date(start * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })

/** Rounded data end (4 px), square at the baseline. */
function barPath(x: number, w: number, base: number, h: number) {
  const r = Math.min(4, h, w / 2)
  const top = base - h
  return `M${x},${base}V${top + r}Q${x},${top} ${x + r},${top}H${x + w - r}Q${x + w},${top} ${x + w},${top + r}V${base}Z`
}

export function VolumeChart({ days, fmt }: { days: DayStat[]; fmt: (n: number) => string }) {
  const wrap = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(640)
  const [active, setActive] = useState<number | null>(null)

  useEffect(() => {
    const el = wrap.current
    if (!el) return
    const ro = new ResizeObserver(([e]) => setWidth(Math.max(280, Math.floor(e.contentRect.width))))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const ticks = niceTicks(Math.max(0, ...days.map((d) => d.volume)))
  const top = ticks[ticks.length - 1]
  const plotW = width - PAD.l - PAD.r
  const plotH = H - PAD.t - PAD.b
  const base = PAD.t + plotH
  const band = plotW / days.length
  const barW = Math.max(2, Math.min(24, band - 2))
  const y = (v: number) => base - (v / top) * plotH
  const labelEvery = width < 520 ? 10 : 7
  const last = days.length - 1

  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') return
    e.preventDefault()
    const cur = active ?? last
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? last : Math.min(last, Math.max(0, cur + (e.key === 'ArrowRight' ? 1 : -1)))
    setActive(next)
  }

  const a = active !== null ? days[active] : null
  const tipLeft = active !== null ? Math.min(Math.max(PAD.l + (active + 0.5) * band, 70), width - 70) : 0
  const tipTop = a ? Math.max(46, y(a.volume) - 8) : 0

  return (
    <div className="chart" ref={wrap}>
      <svg
        width={width} height={H} tabIndex={0} role="img"
        aria-label={`Daily trading volume in DMD for the last ${days.length} days. Use the left and right arrow keys to read each day.`}
        onPointerLeave={() => setActive(null)} onFocus={() => setActive((v) => v ?? last)} onBlur={() => setActive(null)} onKeyDown={onKey}
      >
        {ticks.map((t) => (
          <g key={t}>
            <line className="grid" x1={PAD.l} x2={width - PAD.r} y1={y(t) + 0.5} y2={y(t) + 0.5} />
            <text className="axis" x={PAD.l - 8} y={y(t)} dy="0.32em" textAnchor="end">{axisNum(t)}</text>
          </g>
        ))}
        {days.map((d, i) => {
          const h = (d.volume / top) * plotH
          const x = PAD.l + i * band + (band - barW) / 2
          return (
            <g key={d.start}>
              {h > 0 && <path className={`bar${active === i ? ' on' : ''}`} d={barPath(x, barW, base, Math.max(h, 1))} />}
              {(last - i) % labelEvery === 0 && (
                <text className="axis" x={i === last ? width - PAD.r : PAD.l + (i + 0.5) * band} y={H - 8} textAnchor={i === last ? 'end' : 'middle'}>{i === last ? 'Today' : dayLabel(d.start)}</text>
              )}
              <rect className="hit" x={PAD.l + i * band} y={PAD.t} width={band} height={plotH} onPointerEnter={() => setActive(i)} onPointerDown={() => setActive(i)} />
            </g>
          )
        })}
      </svg>
      {a && active !== null && (
        <div className="chart-tip" style={{ left: tipLeft, top: tipTop }} role="status">
          <strong>{fmt(a.volume)} DMD</strong>
          <span>{active === last ? 'Today so far' : dayLabel(a.start)} · {a.swaps.toLocaleString('en-US')} {a.swaps === 1 ? 'swap' : 'swaps'}</span>
        </div>
      )}
    </div>
  )
}
