import React from 'react'
import { pct, inr } from '../api.js'

export function Stat({ label, value, sub, tone }) {
  return (
    <div className="card">
      <div className="label">{label}</div>
      <div className={`value tnum ${tone || ''}`}>{value}</div>
      {sub !== undefined && <div className="label" style={{ marginTop: 6, letterSpacing: 0, textTransform: 'none' }}>{sub}</div>}
    </div>
  )
}

export function PnL({ value }) {
  if (value === null || value === undefined) return <span>—</span>
  return <span className={value >= 0 ? 'up' : 'down'}>{inr(value)}</span>
}

export function PctPnL({ value }) {
  if (value === null || value === undefined) return <span>—</span>
  return <span className={value >= 0 ? 'up' : 'down'}>{pct(value)}</span>
}

export function Loading({ what = 'data' }) {
  return (
    <div className="loading">
      <span className="spinner" aria-hidden="true" />
      <span>Loading {what}…</span>
    </div>
  )
}

export function ErrorBox({ error }) {
  return <div className="err">⚠ {String(error.message || error)}</div>
}

// Profit/loss colours and signed money, shared by the tables and the charts.
export const UP = 'var(--up, #0f7a5a)'
export const DOWN = 'var(--down, #c0392b)'
export const money = (v) => (Number(v) >= 0 ? inr(Number(v)) : `-${inr(-Number(v))}`)

// One named export of a module that downloads on first use.
export const lazyNamed = (load, name) => React.lazy(() => load().then((m) => ({ default: m[name] })))

// Holds a chart's space while the chart code downloads. If that download fails (offline, or a new
// version was deployed while this tab was open) only the chart is lost, not the whole page.
export class ChartBox extends React.Component {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() {
    const { height, children } = this.props
    if (this.state.failed) return <div className="empty">This chart could not load. Refresh the page to try again.</div>
    return <React.Suspense fallback={<div style={{ minHeight: height }}><Loading what="chart" /></div>}>{children}</React.Suspense>
  }
}

export function useAsync(fn, deps) {
  const [state, setState] = React.useState({ loading: true, data: null, error: null })
  React.useEffect(() => {
    let alive = true
    setState({ loading: true, data: null, error: null })
    fn()
      .then((data) => alive && setState({ loading: false, data, error: null }))
      .catch((error) => alive && setState({ loading: false, data: null, error }))
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
  return state
}

// Distinct, colour-blind-friendly palette for allocation charts.
export const PALETTE = [
  '#0f7a5a', '#3a86c8', '#c97b1e', '#8a5cd1', '#c0455a',
  '#2aa198', '#b58900', '#6c8ea0', '#9b5094', '#5a8f4d',
]

// A button that runs an authenticated download and shows progress/errors, so a failed
// download says why instead of doing nothing.
export function DownloadButton({ label, title, onDownload, onError, className = '' }) {
  const [busy, setBusy] = React.useState(false)
  const [err, setErr] = React.useState(null)
  async function run() {
    setBusy(true); setErr(null)
    try { await onDownload() } catch (e) { setErr(e.message); onError && onError(e.message) } finally { setBusy(false) }
  }
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
      <button type="button" className={`btn ${className}`} onClick={run} disabled={busy} title={title}>{busy ? 'Preparing…' : label}</button>
      {err && !onError && <span className="err" style={{ fontSize: 12 }}>{err}</span>}
    </span>
  )
}
