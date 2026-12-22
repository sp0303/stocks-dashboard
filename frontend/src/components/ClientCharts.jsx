import React, { useState } from 'react'
import {
  PieChart, Pie, Cell, Sector, ResponsiveContainer, Tooltip, LineChart, Line, XAxis, YAxis, CartesianGrid, ReferenceLine,
  BarChart, Bar, Area, ComposedChart,
} from 'recharts'
import { inr, inrFull } from '../api.js'
import { PALETTE, UP, DOWN, money } from './common.jsx'

// Every client-page chart lives here, so the chart library (~100 KB) downloads only when one is shown.
const AX = { fontSize: 11, fill: 'var(--muted)' }
const TT = { background: 'var(--surface)', border: '1px solid var(--line)', fontSize: 12 }

// Enlarges the hovered pie slice (recharts' controlled active-shape pattern).
function renderActiveSlice(props) {
  const { cx, cy, innerRadius, outerRadius, startAngle, endAngle, fill } = props
  return (
    <Sector
      cx={cx} cy={cy} innerRadius={innerRadius} outerRadius={outerRadius + 8}
      startAngle={startAngle} endAngle={endAngle} fill={fill}
    />
  )
}

// Pie + legend table, hover-synced both ways: hovering a table row (or a slice)
// enlarges that slice and dims the rest so it's unambiguous which is which.
export function AllocationChart({ data, height = 300, outerRadius = 110, innerRadius = 55, labelKey = 'key' }) {
  const [hover, setHover] = useState(null)
  const [sort, setSort] = useState({ key: 'value', dir: 'desc' })

  const toggleSort = (key) => {
    setSort((s) => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'desc' }))
  }

  const sorted = [...data].sort((a, b) => {
    const av = a[sort.key], bv = b[sort.key]
    if (av == null && bv == null) return 0
    if (av == null) return 1
    if (bv == null) return -1
    if (typeof av === 'string') return sort.dir === 'asc' ? av.localeCompare(bv) : bv.localeCompare(av)
    return sort.dir === 'asc' ? av - bv : bv - av
  })

  // Map sorted array back to original indices for hover-sync with pie chart
  const hoverRow = hover !== null ? sorted[hover] : null
  const origIdx = hoverRow ? data.findIndex((r) => r.key === hoverRow.key) : null

  return (
    <div className="grid2">
      <div className="panel" style={{ padding: 12, minHeight: height }}>
        <ResponsiveContainer width="100%" height={height}>
          <PieChart>
            <Pie
              data={data} dataKey="value" nameKey="key" cx="50%" cy="50%"
              outerRadius={outerRadius} innerRadius={innerRadius}
              label={({ pct: p }) => `${p}%`}
              labelLine={{ stroke: 'var(--muted)' }}
              activeIndex={origIdx !== null ? origIdx : undefined}
              activeShape={renderActiveSlice}
              onMouseEnter={(_, i) => setHover(data.findIndex((r) => r.key === sorted[data.findIndex((x) => x.key === data[i].key)].key))}
              onMouseLeave={() => setHover(null)}
            >
              {data.map((_, i) => (
                <Cell
                  key={i}
                  fill={PALETTE[i % PALETTE.length]}
                  fillOpacity={origIdx === null || origIdx === i ? 1 : 0.35}
                />
              ))}
            </Pie>
            <Tooltip formatter={(v, n, item) => [`${inrFull(v)} (${item.payload.pct}%)`, n]} />
          </PieChart>
        </ResponsiveContainer>
      </div>
      <div className="panel tbl-scroll">
        <table>
          <thead><tr><th style={{ cursor: 'pointer', userSelect: 'none' }} onClick={() => toggleSort('key')}>{labelKey}{sort.key === 'key' ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : ''}</th><th className="r" style={{ cursor: 'pointer', userSelect: 'none' }} onClick={() => toggleSort('value')}>Value{sort.key === 'value' ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : ''}</th><th className="r" style={{ cursor: 'pointer', userSelect: 'none' }} onClick={() => toggleSort('pct')}>Weight{sort.key === 'pct' ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : ''}</th></tr></thead>
          <tbody>
            {sorted.map((r, i) => (
              <tr key={r.key} className={hover === i ? 'hl' : ''} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
                <td><span className="dot" style={{ background: PALETTE[data.findIndex((x) => x.key === r.key) % PALETTE.length] }} />{r.key}</td>
                <td className="r tnum">{inrFull(r.value)}</td>
                <td className="r tnum">{r.pct}%</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

export function PnlVsIndexChart({ data, benchmarks, benchmarkColors }) {
  return (
    <ResponsiveContainer width="100%" height={380}>
      <LineChart data={data} margin={{ top: 8, right: 16, bottom: 4, left: 8 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="var(--line)" />
        <XAxis dataKey="date" tick={{ fontSize: 11, fill: 'var(--muted)' }} minTickGap={40} />
        <YAxis
          tick={{ fontSize: 11, fill: 'var(--muted)' }}
          label={{ value: 'Profit / Loss (₹)', angle: -90, position: 'insideLeft', offset: 10 }}
          width={85}
          tickFormatter={(v) => (v >= 0 ? inr(v) : `-${inr(-v)}`)}
        />
        <Tooltip
          formatter={(v) => (Number(v) >= 0 ? inr(Number(v)) : `-${inr(-Number(v))}`)}
          labelFormatter={(label) => `${label}`}
          contentStyle={{ background: 'var(--surface)', border: '1px solid var(--line)', fontSize: 12 }}
        />
        <ReferenceLine y={0} stroke="var(--muted)" strokeDasharray="2 2" />
        <Line type="monotone" dataKey="pnl" name="Your Portfolio" stroke={benchmarkColors.total_value} dot={false} strokeWidth={2.5} connectNulls />
        {benchmarks.nifty_50 && (
          <Line type="monotone" dataKey="nifty_50_pnl" name="Nifty 50" stroke={benchmarkColors.nifty_50} dot={false} strokeWidth={2} strokeDasharray="4 3" connectNulls />
        )}
        {benchmarks.mid_cap && (
          <Line type="monotone" dataKey="mid_cap_pnl" name="Nifty Midcap 150" stroke={benchmarkColors.mid_cap} dot={false} strokeWidth={2} connectNulls />
        )}
        {benchmarks.large_cap && (
          <Line type="monotone" dataKey="large_cap_pnl" name="Nifty 100 (Large Cap)" stroke={benchmarkColors.large_cap} dot={false} strokeWidth={2} strokeDasharray="4 3" connectNulls />
        )}
        {benchmarks.small_cap && (
          <Line type="monotone" dataKey="small_cap_pnl" name="Nifty Smallcap 100" stroke={benchmarkColors.small_cap} dot={false} strokeWidth={2} connectNulls />
        )}
      </LineChart>
    </ResponsiveContainer>
  )
}

export function EquityCurveChart({ d }) {
  return (
    <ResponsiveContainer width="100%" height={320}>
      <ComposedChart data={d.equity_curve} margin={{ top: 8, right: 16, bottom: 4, left: 8 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="var(--line)" />
        <XAxis dataKey="date" tick={AX} minTickGap={60} />
        <YAxis tick={AX} width={82} tickFormatter={money} />
        <Tooltip formatter={money} contentStyle={TT} />
        <ReferenceLine y={0} stroke="var(--muted)" strokeDasharray="2 2" />
        <Area type="monotone" dataKey="drawdown" name="Drawdown" stroke={DOWN} fill={DOWN} fillOpacity={0.14} strokeWidth={1} />
        <Line type="monotone" dataKey="cum_pnl" name="Cumulative P&L" stroke="var(--accent)" dot={false} strokeWidth={2.5} />
      </ComposedChart>
    </ResponsiveContainer>
  )
}

export function DistributionChart({ d }) {
  return (
    <ResponsiveContainer width="100%" height={260}>
      <BarChart data={d.distribution} margin={{ top: 8, right: 8, bottom: 30, left: 8 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="var(--line)" vertical={false} />
        <XAxis dataKey="bucket" tick={{ ...AX, fontSize: 10 }} interval={0} angle={-35} textAnchor="end" height={48} />
        <YAxis tick={AX} width={36} allowDecimals={false} />
        <Tooltip contentStyle={TT} formatter={(v, n, p) => [`${v} trades · ${money(p.payload.pnl)}`, p.payload.bucket]} />
        <Bar dataKey="count" radius={[3, 3, 0, 0]}>
          {d.distribution.map((b, i) => <Cell key={i} fill={i < 4 ? DOWN : UP} />)}
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  )
}

export function MonthlyPnlChart({ d }) {
  return (
    <ResponsiveContainer width="100%" height={240}>
      <BarChart data={d.monthly_pnl} margin={{ top: 8, right: 16, bottom: 4, left: 8 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="var(--line)" vertical={false} />
        <XAxis dataKey="month" tick={AX} minTickGap={24} />
        <YAxis tick={AX} width={82} tickFormatter={money} />
        <Tooltip contentStyle={TT} formatter={(v, n, p) => [`${money(v)} · ${p.payload.trades} trades · ${p.payload.win_rate}% win`, p.payload.month]} />
        <ReferenceLine y={0} stroke="var(--muted)" />
        <Bar dataKey="pnl" radius={[3, 3, 0, 0]}>
          {d.monthly_pnl.map((m, i) => <Cell key={i} fill={m.pnl >= 0 ? UP : DOWN} />)}
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  )
}
