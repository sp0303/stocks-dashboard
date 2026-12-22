import React, { useState, useRef, useEffect, useCallback } from 'react'
import { api, inr, inrFull, pct, pctPlain } from '../api.js'
import { Stat, PnL, PctPnL, Loading, ErrorBox, useAsync, PALETTE, UP, DOWN, money, ChartBox, lazyNamed, DownloadButton } from './common.jsx'
import StockAnalysis from './StockAnalysis.jsx'
import Watchlist from './Watchlist.jsx'
import { CorporateActionsFeed } from './CorporateActions.jsx'
import TradebookUpload from './TradebookUpload.jsx'
import { BookCheckSection, useBookCheck } from './BookCheck.jsx'
import { OnScroll, jumpTo } from './OnScroll.jsx'

const loadCharts = () => import('./ClientCharts.jsx')
const AllocationChart = lazyNamed(loadCharts, 'AllocationChart')
const PnlVsIndexChart = lazyNamed(loadCharts, 'PnlVsIndexChart')
const EquityCurveChart = lazyNamed(loadCharts, 'EquityCurveChart')
const DistributionChart = lazyNamed(loadCharts, 'DistributionChart')
const MonthlyPnlChart = lazyNamed(loadCharts, 'MonthlyPnlChart')


// One long scrolling page. Sections mount as they come near the screen; the side menu marks
// the one being read and jumps to any of them.
const MENU = [
  { group: 'Investments', items: [
    { key: 'overview', label: 'Overview' },
    { key: 'holdings', label: 'Holdings' },
    { key: 'allocation', label: 'Allocation' },
    { key: 'performance', label: 'Performance' },
  ] },
  { group: 'Kept separate', items: [
    { key: 'intraday', label: 'Intraday' },
    { key: 'ipos', label: 'IPOs' },
    { key: 'dividends', label: 'Dividends' },
    { key: 'corp-actions', label: 'Corporate actions' },
  ] },
  { group: 'Review', items: [
    { key: 'book-check', label: 'Tradebook check' },
    { key: 'trade-analytics', label: 'Trade analytics' },
    { key: 'playbook', label: 'Playbook' },
    { key: 'watchlist', label: 'Watchlist' },
  ] },
  { group: 'Trades', items: [{ key: 'upload', label: 'Upload tradebook' }] },
]
const MENU_LABEL = Object.fromEntries(MENU.flatMap((g) => g.items.map((i) => [i.key, i.label])))

// Until its data is in, a section reserves `height`. `style.order` can move it to the top.
function Section({ id, title, height, seen, eager, style, children }) {
  return (
    <section id={`section-${id}`} className="dash-section" style={style}>
      {title && <h2 className="section-title">{title}</h2>}
      {height ? <OnScroll id={id} height={height} seen={seen} eager={eager}>{children}</OnScroll> : children}
    </section>
  )
}

function MenuList({ active, badges, onPick }) {
  return MENU.map((g) => (
    <div key={g.group} className="client-menu-group">
      <div className="client-menu-title">{g.group}</div>
      {g.items.map((i) => (
        <button key={i.key} type="button" className="client-menu-item" onClick={() => onPick(i.key)}
          aria-current={active === i.key ? 'location' : undefined}>
          <span>{i.label}</span>
          {badges[i.key] && <span className={`client-menu-badge${badges[i.key].fix ? ' fix' : ''}`}>{badges[i.key].text}</span>}
        </button>
      ))}
    </div>
  ))
}

// The section being read: the lowest one whose top has passed the upper part of the screen.
// Reads positions rather than visible area, so sections taller than the screen count too.
// A picked section stays marked until the reader scrolls: the last ones may be too short to
// reach the top of the screen.
function useActiveSection(mainRef, enabled) {
  const [active, setActive] = useState('overview')
  const picked = useRef(false)
  useEffect(() => {
    if (!enabled || !mainRef.current) return
    let frame = 0
    const read = () => {
      frame = 0
      if (picked.current) return
      const tops = [...mainRef.current.querySelectorAll('.dash-section')]
        .map((el) => ({ key: el.id.replace('section-', ''), top: el.getBoundingClientRect().top }))
        .sort((a, b) => a.top - b.top)
      if (!tops.length) return
      const atEnd = window.scrollY > 0 && window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2
      const line = Math.max(140, window.innerHeight * 0.3)
      setActive((atEnd ? tops[tops.length - 1] : tops.filter((t) => t.top <= line).pop() || tops[0]).key)
    }
    const queue = () => { if (!frame) frame = requestAnimationFrame(read) }
    const release = () => { picked.current = false }
    const input = ['wheel', 'touchmove', 'pointerdown', 'keydown']
    const ro = new ResizeObserver(queue)
    ro.observe(mainRef.current)
    window.addEventListener('scroll', queue, { passive: true })
    window.addEventListener('resize', queue)
    input.forEach((n) => window.addEventListener(n, release, { passive: true }))
    return () => {
      cancelAnimationFrame(frame); ro.disconnect()
      window.removeEventListener('scroll', queue)
      window.removeEventListener('resize', queue)
      input.forEach((n) => window.removeEventListener(n, release))
    }
  }, [enabled, mainRef])
  const pick = useCallback((key) => {
    const el = document.getElementById(`section-${key}`)
    if (!el) return
    picked.current = true
    setActive(key)
    jumpTo(el)
  }, [])
  return [active, pick]
}

export default function ClientDashboard({ client }) {
  const [reload, setReload] = useState(0)
  // One stable callback: an inline one changes on every scroll and re-renders the memoised sections.
  const bump = useCallback(() => setReload((n) => n + 1), [])
  const [symbol, setSymbol] = useState(null) // drilled into a single stock
  const [menuOpen, setMenuOpen] = useState(false) // phones only
  const barRef = useRef(null)
  const mainRef = useRef(null)
  const seen = useRef(new Set()).current // sections already mounted, kept while a stock is open
  const span = useAsync(() => api.tradeSpan(client.id), [client.id, reload])
  // A client's own screen before the first tradebook: only the upload box, not a page of "no trades".
  // With no broker code yet the book is probably empty, so wait for the (tiny) count before loading sections.
  const own = client.managed != null
  const hadTrades = useRef(false)
  if (span.data) hadTrades.current = span.data.total > 0
  const empty = own && !hadTrades.current && (!!span.data || (!client.client_code && !span.error))
  // With no trades yet the upload box comes first, and stays there for this visit so its result is
  // still in view once the sections appear.
  const uploadFirst = useRef(false)
  if (empty || span.data?.total === 0) uploadFirst.current = true

  // One read of the book for the overview, the intraday and IPO sections and the menu counts.
  const read = useAsync(() => (empty ? Promise.resolve(null) : api.portfolio(client.id)), [client.id, reload, empty])
  // Right after the first upload the sections draw once before this read starts: no data yet means loading.
  const book = read.data || read.error ? read : { ...read, loading: true }
  const missing = book.data?.unmatched_sell_symbols?.length || 0
  const check = useBookCheck(client.id, reload, !!span.data?.total)
  const toFix = (check.data?.to_fix || 0) + (check.data?.wrong_figures || 0)
  const badges = {
    holdings: book.data?.open_positions ? { text: book.data.open_positions } : null,
    'book-check': check.data?.running ? { text: 'checking' } : toFix ? { text: `${toFix} to fix`, fix: true } : null,
    ipos: missing ? { text: `${missing} to fix`, fix: true } : null,
  }

  const [active, pick] = useActiveSection(mainRef, !empty && !symbol)
  const choose = (key) => { setMenuOpen(false); pick(key) }

  useEffect(() => {
    if (!menuOpen) return
    const onKey = (e) => { if (e.key === 'Escape') setMenuOpen(false) }
    const onDown = (e) => { if (!barRef.current?.contains(e.target)) setMenuOpen(false) }
    window.addEventListener('keydown', onKey)
    window.addEventListener('pointerdown', onDown)
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('pointerdown', onDown) }
  }, [menuOpen])

  if (symbol) {
    return <StockAnalysis client={client} symbol={symbol} onBack={() => setSymbol(null)} />
  }

  return (
    <div className={`client-page${empty ? ' is-empty' : ''}`}>
      <div className="client-bar" ref={barRef}>
        <div className="client-bar-in">
          <div className="client-bar-name">
            <h1>{client.name}</h1>
            <p className="sub mono">{client.client_code || (own ? '' : 'no broker code')}</p>
          </div>
          {!empty && <>
            {!client.managed && <button type="button" className="btn client-bar-upload" onClick={() => choose('upload')}>Upload tradebook</button>}
            <button type="button" className="client-menu-toggle" aria-expanded={menuOpen} aria-controls="client-menu-sheet" onClick={() => setMenuOpen((v) => !v)}>
              <span className="client-menu-now">{MENU_LABEL[active]}</span>
              <span className="client-menu-word">{menuOpen ? 'Close' : 'Menu'}</span>
            </button>
          </>}
        </div>
        {menuOpen && !empty && (
          <nav id="client-menu-sheet" className="client-menu-sheet" aria-label="Sections">
            <MenuList active={active} badges={badges} onPick={choose} />
          </nav>
        )}
      </div>

      <div className="client-shell">
        {!empty && (
          <nav className="client-menu" aria-label="Sections">
            <MenuList active={active} badges={badges} onPick={choose} />
          </nav>
        )}

        <div className="client-main" ref={mainRef}>
          {!empty && <>
            <AISummaryCard client={client} reload={reload} />
            <Section id="overview" title="Overview" height={600} seen={seen} eager>
              <OverviewSection client={client} reload={reload} book={book} onPick={pick} />
            </Section>
            <Section id="holdings" title="Holdings" height={500} seen={seen} eager>
              <HoldingsSection client={client} reload={reload} onOpenStock={setSymbol} />
            </Section>
            <Section id="allocation" title="Allocation" height={420} seen={seen}>
              <AllocationSection client={client} reload={reload} />
            </Section>
            <Section id="performance" title="Performance" height={640} seen={seen}>
              <PerformanceSection client={client} reload={reload} onOpenStock={setSymbol} />
            </Section>
            <Section id="intraday" title="Intraday" height={300} seen={seen}>
              <IntradaySection client={client} reload={reload} book={book} />
            </Section>
            <Section id="ipos" title="IPOs and missing buy prices" height={200} seen={seen}>
              <IposSection client={client} reload={reload} book={book} onChanged={bump} />
            </Section>
            <Section id="dividends" title="Dividends" height={300} seen={seen}>
              <DividendsSection client={client} />
            </Section>
            <Section id="corp-actions" title="Corporate actions" height={300} seen={seen}>
              <CorporateActionsFeed client={client} />
            </Section>
            <Section id="book-check" title="Tradebook check" height={420} seen={seen}>
              <BookCheckSection client={client} check={check} />
            </Section>
            <Section id="trade-analytics" title="Trade analytics" height={1100} seen={seen}>
              <TradeAnalyticsSection client={client} reload={reload} />
            </Section>
            <Section id="playbook" title="Playbook" height={700} seen={seen}>
              <PlaybookSection client={client} reload={reload} />
            </Section>
            <Section id="watchlist" height={300} seen={seen}>
              <Watchlist scope="clients" id={client.id} title={own ? 'Watchlist' : 'Client watchlist'} readOnly={client.managed} own={own} />
            </Section>
          </>}
          <Section id="upload" title="Upload tradebook" style={uploadFirst.current ? { order: -1 } : undefined}>
            {empty && span.data && <p className="sub" style={{ margin: '0 0 12px' }}>Welcome. Upload your broker's tradebook and your portfolio appears here.</p>}
            <TradebookUpload client={client} span={span} onDone={bump} />
          </Section>
        </div>
      </div>
    </div>
  )
}


// Splits an LLM narrative into bullet points regardless of whether the model used
// "* " markers on one line or actual newlines — both show up across runs/models.
function splitNarrative(text) {
  return text
    .replace(/(^|\s)\*\s+/g, '\n')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
}

// Bolds a leading "Label:" so scanned bullets read like a stat, not a sentence.
function NarrativeLine({ text }) {
  const m = text.match(/^([A-Za-z][A-Za-z\s]{0,28}:)\s*(.*)$/)
  if (!m) return <li>{text}</li>
  return <li><b>{m[1]}</b> {m[2]}</li>
}

// Top-of-page AI insight card — narrates the holding-summary metrics (never a
// source of numbers itself; see backend/app/services/llm.py). Fetched independently
// of everything else on the page since it's the one call that hits a live LLM.
function AISummaryCard({ client, reload }) {
  const n = useAsync(() => api.holdingSummaryNarrative(client.id), [client.id, reload])
  const [showThinking, setShowThinking] = useState(false)
  if (n.error) return null // quietly omit — the rest of the dashboard doesn't depend on this
  const lines = n.data?.narrative ? splitNarrative(n.data.narrative) : []
  const thinking = n.data?.thinking
  if (!n.loading && !lines.length) return null
  return (
    <div className="ai-summary">
      <div className="ai-summary-head">
        <span className="ai-summary-badge">AI summary</span>
        <h2>Holding highlights</h2>
      </div>
      {n.loading ? (
        <Loading what="summary" />
      ) : (
        <>
          {thinking && (
            <div className="ai-thinking">
              <button type="button" className="ai-thinking-toggle" onClick={() => setShowThinking((v) => !v)}>
                {showThinking ? '▾' : '▸'} Thinking
              </button>
              {showThinking && <div className="ai-thinking-body">{thinking}</div>}
            </div>
          )}
          <ul>
            {lines.map((line, i) => <NarrativeLine key={i} text={line} />)}
          </ul>
        </>
      )}
    </div>
  )
}

// "Current" = weighted by today's market value (live prices, mark-to-market split).
// "Invested" = weighted by original cost/invested value (how capital was actually
// deployed — unaffected by subsequent price moves, useful for spotting drift).
function BasisToggle({ basis, setBasis }) {
  return (
    <div className="tabs" style={{ borderBottom: 'none', margin: '8px 0' }}>
      {[['current', 'Current holdings'], ['invested', 'All ever invested']].map(([k, label]) => (
        <button key={k} className={basis === k ? 'on' : ''} onClick={() => setBasis(k)} title={k === 'current' ? 'What you own now' : 'All stocks ever traded (open + closed)'}>{label}</button>
      ))}
    </div>
  )
}

// Inline fixer in the IPOs section: add the acquisition cost (an
// opening BUY) for an IPO/bonus/pre-window share so it stops being excluded.
function OpeningTradeFixer({ client, symbols, onChanged }) {
  const [sym, setSym] = useState(symbols[0] || '')
  const [qty, setQty] = useState('')
  const [price, setPrice] = useState('')
  const [date, setDate] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState(null)

  async function add(e) {
    e.preventDefault()
    if (!sym || !qty || price === '') { setErr('Fill symbol, quantity and price'); return }
    setBusy(true); setErr(null)
    try {
      await api.addManualTrade(client.id, {
        symbol: sym, trade_type: 'buy', quantity: Number(qty), price: Number(price),
        trade_date: date || new Date().toISOString().slice(0, 10), note: 'acquisition cost (opening buy)',
      })
      setQty(''); setPrice(''); setDate('')
      onChanged?.()
    } catch (e) { setErr(e.message) } finally { setBusy(false) }
  }

  return (
    <form className="row" onSubmit={add} style={{ gap: 8, marginTop: 10, flexWrap: 'wrap', alignItems: 'center' }}>
      <select value={sym} onChange={(e) => setSym(e.target.value)}>
        {symbols.map((s) => <option key={s} value={s}>{s}</option>)}
      </select>
      <input type="number" step="any" min="0" placeholder="Qty" value={qty} style={{ width: 90 }}
        onChange={(e) => setQty(e.target.value)} />
      <input type="number" step="any" min="0" placeholder="Cost ₹/share" value={price} style={{ width: 120 }}
        onChange={(e) => setPrice(e.target.value)} />
      <input type="date" value={date} title="Acquisition date (optional)" onChange={(e) => setDate(e.target.value)} />
      <button className="btn" disabled={busy}>Add cost</button>
      {err && <span className="err" style={{ fontSize: 12 }}>⚠ {err}</span>}
    </form>
  )
}

// Lists opening/adjustment trades added by hand, with a remove control. Only renders
// when there are any, so it stays out of the way for clean tradebooks.
function ManualTradesPanel({ client, reload, onChanged }) {
  const m = useAsync(() => api.manualTrades(client.id), [client.id, reload])
  const rows = m.data || []
  if (m.loading) return <Loading what="added trades" />
  if (m.error) return <ErrorBox error={m.error} />
  if (!rows.length) return null

  async function remove(fp) {
    await api.deleteManualTrade(client.id, fp)
    onChanged?.()
  }

  return (
    <div className="panel tbl-scroll" style={{ padding: 12, marginTop: 12 }}>
      <div className="sub" style={{ margin: '0 0 6px' }}>
        Manual opening/adjustment trades (not from the tradebook — IPO/bonus/pre-window):
      </div>
      <table>
        <thead><tr><th>Date</th><th>Symbol</th><th>Type</th><th className="r">Qty</th><th className="r">Price</th><th>Note</th><th></th></tr></thead>
        <tbody>
          {rows.map((t) => (
            <tr key={t.fingerprint}>
              <td className="sub">{t.trade_date}</td>
              <td style={{ fontWeight: 600 }}>{t.symbol}</td>
              <td>{t.trade_type}</td>
              <td className="r tnum">{t.quantity}</td>
              <td className="r tnum">{inrFull(t.price)}</td>
              <td className="sub">{t.note}</td>
              <td className="r">
                {!client.managed && <button className="btn ghost" style={{ padding: '3px 9px' }} onClick={() => remove(t.fingerprint)}>Remove</button>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

// Shares sold with no buy in the tradebook: usually an IPO allotment, a bonus, or a buy from
// before the tradebook starts. The buy price is added here; rows already added are listed.
function Ipos({ client, reload, book, onChanged }) {
  if (book.loading) return <Loading what="IPOs" />
  if (book.error) return <ErrorBox error={book.error} />
  const symbols = book.data?.unmatched_sell_symbols || []
  return (
    <div>
      <p className="sub">
        Shares allotted in an IPO are not in a broker's tradebook, so a later sale shows up without a buy.
        Bonus shares and shares bought before the tradebook starts look the same.
      </p>
      {symbols.length > 0 ? (
        <div className="warn-banner">
          <b>{symbols.join(', ')}</b> {symbols.length > 1 ? 'were' : 'was'} sold with no matching
          buy ({inrFull(book.data.unmatched_sell_value)} of proceeds). The buy price is unknown, so this is left out of
          Realized P&amp;L rather than counted as pure profit.{' '}
          {client.managed ? 'Your manager can add the buy price to include it.' : 'Add the buy price to include it.'}
          {!client.managed && <OpeningTradeFixer key={symbols.join()} client={client} symbols={symbols} onChanged={onChanged} />}
        </div>
      ) : <div className="empty">Nothing to fix. Every sale has a matching buy.</div>}
      <ManualTradesPanel client={client} reload={reload} onChanged={onChanged} />
    </div>
  )
}

// Same-day round trips: their own pool, never part of Total P&L or return %.
function Intraday({ client, reload, book }) {
  const pnl = book.data?.intraday_realized_pnl
  return (
    <div>
      {!!pnl && (
        <div className="cards">
          <Stat label="Intraday P&L" value={inr(pnl)} tone={pnl >= 0 ? 'up' : 'down'} sub="not in Total P&L or return %" />
        </div>
      )}
      <PlaybookByStockTable client={client} reload={reload} intraday
        intro="Stocks bought and sold on the same day, merged stock-wise (speculative per Section 43(5))."
        emptyMsg="No intraday (same-day) trades." />
    </div>
  )
}

function TargetAlerts({ alerts }) {
  if (!alerts || alerts.length === 0) return null
  const fmt = (a) => a.metric === 'price' ? `₹${a.current} / ₹${a.target_value}` : `${a.current}% / ${a.target_value}%`
  return (
    <div style={{
      border: '1px solid var(--line)', borderLeft: '4px solid var(--accent)',
      borderRadius: 8, padding: '14px 16px', marginBottom: 18, background: 'var(--surface-2)',
    }}>
      <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 10, display: 'flex', alignItems: 'center', gap: 8 }}>
        🎯 Targets to check <span style={{ color: 'var(--muted)', fontWeight: 400 }}>({alerts.length})</span>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {alerts.map((a, i) => (
          <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13, flexWrap: 'wrap' }}>
            <span style={{
              fontSize: 11, fontWeight: 700, padding: '2px 8px', borderRadius: 4,
              background: a.status === 'hit' ? 'var(--up, #0f7a5a)' : '#c9820a', color: '#fff',
            }}>{a.status === 'hit' ? 'TARGET HIT' : 'NEAR'}</span>
            <strong>{a.symbol}</strong>
            <span style={{ color: 'var(--muted)' }}>{a.target_type}</span>
            <span className="tnum">{fmt(a)}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

function Overview({ client, reload, book: p, onPick }) {
  const m = useAsync(() => api.metrics(client.id), [client.id, reload])

  // DEFERRED: Load after critical content renders for better perceived performance
  const c = useAsync(() => api.concentration(client.id), [client.id, reload])
  const rm = useAsync(() => api.riskMonitoring(client.id), [client.id, reload])
  const alerts = useAsync(() => api.thesisAlerts(client.id), [client.id, reload])
  if (p.loading) return <Loading what="portfolio" />
  if (p.error) return <ErrorBox error={p.error} />
  const d = p.data
  if (!d.total_trades) return <div className="empty">No trades yet. Upload a tradebook to see the portfolio.</div>

  // Calculate holding period
  const getHoldingPeriod = () => {
    if (!d.first_trade_date || !d.last_trade_date) return ''
    const start = new Date(d.first_trade_date)
    const end = new Date(d.last_trade_date)
    let years = 0, months = 0, days = 0

    days = end.getDate() - start.getDate()
    if (days < 0) {
      months--
      const prevMonth = new Date(end.getFullYear(), end.getMonth(), 0)
      days += prevMonth.getDate()
    }

    months += end.getMonth() - start.getMonth()
    if (months < 0) {
      years--
      months += 12
    }

    years += end.getFullYear() - start.getFullYear()

    const parts = []
    if (years > 0) parts.push(`${years}y`)
    if (months > 0) parts.push(`${months}m`)
    if (days > 0) parts.push(`${days}d`)
    return parts.join(' ') || '0d'
  }

  return (
    <div>
      <TargetAlerts alerts={alerts.data} />
      <div className="cards">
        <Stat label="Market Value" value={inr(d.market_value)} sub={inrFull(d.market_value)} />
        <Stat label="Invested" value={inr(d.peak_capital)} sub={inrFull(d.peak_capital)} title="Peak capital at risk — the most of your own money ever tied up at once. Reinvested profits don't inflate it." />
        <Stat label="Current Invested" value={inr(d.current_invested)} sub={inrFull(d.current_invested)} title="Cost basis of the holdings you still own (can exceed Invested once gains are reinvested)" />
        <Stat label="Total P&L" value={inr(d.total_pnl)} tone={d.total_pnl >= 0 ? 'up' : 'down'} sub={`${pct(d.return_pct)} over ${getHoldingPeriod()}`} />
        <Stat label="Realized P&L" value={inr(d.realized_pnl)} tone={d.realized_pnl >= 0 ? 'up' : 'down'} />
        <Stat label="Unrealized P&L" value={inr(d.unrealized_pnl)} tone={d.unrealized_pnl >= 0 ? 'up' : 'down'} />
        <Stat label="Open positions" value={d.open_positions} sub={`${d.stored_trade_count ?? d.total_trades} trades`} />
        <Stat label="Last trade date" value={d.last_trade_date ? d.last_trade_date : '—'} sub="most recent trade" />
      </div>
      {!m.loading && !m.error && m.data && (
        <div className="cards" style={{ marginTop: '1rem' }}>
          {/* Every one of these is a DECIMAL from the API (0.1973 = 19.73%), so each needs
              x100. Volatility and Alpha were missing it and rendered as "0.14%" for 14%.
              Beta and Alpha also used a truthiness check, so a legitimate 0 showed "—". */}
          {m.data.cagr != null
            ? <Stat label="CAGR" value={pct(m.data.cagr * 100)} sub="time-weighted, annualized" title="Annualized per-unit return. It ignores how much money was invested at each point, so a client who lost heavily while small and gained while large can show a negative CAGR beside a positive rupee P&L. XIRR on the Performance tab weights by capital." />
            : <Stat label="Total return" value={m.data.total_return != null ? pct(m.data.total_return * 100) : '—'} sub="under 1 year — not annualized" title="Annualizing a partial year invents a return the portfolio never earned, so CAGR is withheld until a full year of history exists" />}
          <Stat label="Sharpe Ratio" value={m.data.sharpe_ratio != null ? m.data.sharpe_ratio.toFixed(2) : '—'} sub="risk-adjusted" title="Return per unit of risk (>1 is good)" />
          <Stat label="Volatility" value={m.data.volatility != null ? pct(m.data.volatility * 100) : '—'} sub="annual" title="Standard deviation of daily returns, annualized" />
          <Stat label="Max Drawdown" value={m.data.max_drawdown != null ? pct(m.data.max_drawdown * 100) : '—'} tone="down" sub="peak-to-trough" />
          <Stat label="Beta" value={m.data.beta != null ? m.data.beta.toFixed(3) : '—'} sub="vs Nifty 50" title="1.0 = moves with market" />
          <Stat label="Alpha" value={m.data.alpha != null ? pct(m.data.alpha * 100) : '—'} tone={m.data.alpha >= 0 ? 'up' : 'down'} sub="vs benchmark" title="Excess return after risk adjustment" />
        </div>
      )}
      {!rm.loading && !rm.error && rm.data && !rm.data.error && (
        <>
          <h2>Portfolio Health</h2>
          <div className="cards">
            <Stat label="Health Score" value={rm.data.health_score || '—'} sub={`${rm.data.health_score || 0}/100`} title="Risk concentration & volatility assessment" />
            <Stat label="Top 10 Holdings" value={pctPlain(rm.data.concentration?.top_10_pct)} sub="of portfolio" title="Concentration in largest 10 positions" />
            <Stat label="Largest Sector" value={rm.data.concentration?.largest_sector} sub={pctPlain(rm.data.concentration?.largest_sector_pct)} />
            {!c.loading && !c.error && c.data?.largest_stock && (
              <Stat label="Largest Stock" value={c.data.largest_stock.symbol} sub={pctPlain(c.data.largest_stock.pct)} />
            )}
          </div>
          {rm.data.alerts && rm.data.alerts.size > 0 && (
            <div style={{ padding: '1rem', background: 'var(--bg-alt)', borderRadius: '4px', marginTop: '1rem' }}>
              <strong>⚠ Risk Alerts:</strong>
              <ul style={{ marginTop: '0.5rem', paddingLeft: '1.5rem' }}>
                {Array.from(rm.data.alerts).map((alert) => (
                  <li key={alert}>{alert}</li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
      {d.unpriced_symbols && d.unpriced_symbols.length > 0 && (
        <div className="warn-banner">
          No live price for {d.unpriced_symbols.join(', ')} ({inrFull(d.unpriced_invested)} invested) —
          excluded from Market Value, Unrealized P&L, and the totals above.
        </div>
      )}
      {d.unmatched_sell_symbols && d.unmatched_sell_symbols.length > 0 && (
        <div className="warn-banner">
          {d.unmatched_sell_symbols.length} {d.unmatched_sell_symbols.length > 1 ? 'stocks were' : 'stock was'} sold with
          no matching buy ({inrFull(d.unmatched_sell_value)} of proceeds) and {d.unmatched_sell_symbols.length > 1 ? 'are' : 'is'} left
          out of Realized P&amp;L.{' '}
          <button type="button" className="link-btn" onClick={() => onPick('ipos')}>See IPOs and missing buy prices</button>
        </div>
      )}
      {!!d.intraday_realized_pnl && (
        <p className="sub" style={{ marginTop: 10 }}>
          Same-day trades are not in these totals.{' '}
          <button type="button" className="link-btn" onClick={() => onPick('intraday')}>See Intraday</button>
        </p>
      )}
    </div>
  )
}

const PLAYBOOK_STOCK_COLUMNS = [
  { key: 'symbol', label: 'Stock' },
  { key: 'trades_count', label: 'Trades', r: true },
  { key: 'total_qty', label: 'Total Qty', r: true },
  { key: 'avg_buy_price', label: 'Avg Buy', r: true },
  { key: 'avg_sell_price', label: 'Avg Sell', r: true },
  { key: 'avg_days', label: 'Avg Days', r: true },
  { key: 'total_pnl', label: 'PNL', r: true },
  { key: 'pnl_pct', label: 'PNL %', r: true },
]

// Round-trip (bought-then-sold) trade history, FIFO-matched on the backend,
// collapsed one row per stock (weighted-avg buy/sell price, total P&L). Click a
// stock to see its individual closed lots in a detail modal.
const PLAYBOOK_PAGE_SIZE = 10

function Playbook({ client, reload }) {
  // The whole playbook, then the same by-stock view for trades held within a week.
  // Same-day trades have their own Intraday section.
  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 8 }}>
        <DownloadButton
          label="⬇ Export to Excel"
          title="Download the full playbook (lots + by-stock + intraday + within-a-week) as an Excel workbook"
          onDownload={() => api.downloadPlaybook(client.id)}
        />
      </div>
      <PlaybookByStockTable client={client} reload={reload}
        intro="Closed round trips, merged stock-wise — weighted-average buy/sell price and total P&L. Click a stock for its individual lots. Click a column to sort." />
      <h3 style={{ margin: '30px 0 4px' }}>Within a week</h3>
      <PlaybookByStockTable client={client} reload={reload} minDays={1} maxDays={7}
        intro="Positions held 1–7 days, merged stock-wise."
        emptyMsg="No trades held within a week." />
    </div>
  )
}

// The lots window only has delivery lots, so intraday rows don't open it.
function PlaybookByStockTable({ client, reload, minDays, maxDays, intraday, intro, emptyMsg }) {
  const [sort, setSort] = useState({ key: 'total_pnl', dir: 'desc' })
  const [page, setPage] = useState(0)
  const [openSymbol, setOpenSymbol] = useState(null)
  const pb = useAsync(() => api.playbookByStock(client.id, { minDays, maxDays, intraday }),
    [client.id, reload, minDays, maxDays, intraday])
  const rows = pb.data || []

  // back to the first page whenever the sort or the underlying data changes
  useEffect(() => { setPage(0) }, [sort, rows])

  function toggleSort(key) {
    setSort((cur) => (cur.key === key ? { key, dir: cur.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'desc' }))
  }
  const sorted = [...rows].sort((a, b) => {
    const av = a[sort.key], bv = b[sort.key]
    if (av == null && bv == null) return 0
    if (av == null) return 1
    if (bv == null) return -1
    if (typeof av === 'string') return sort.dir === 'asc' ? av.localeCompare(bv) : bv.localeCompare(av)
    return sort.dir === 'asc' ? av - bv : bv - av
  })
  const totalPages = Math.ceil(sorted.length / PLAYBOOK_PAGE_SIZE)
  const paged = sorted.slice(page * PLAYBOOK_PAGE_SIZE, page * PLAYBOOK_PAGE_SIZE + PLAYBOOK_PAGE_SIZE)

  return (
    <div>
      <p className="sub">{intro}</p>
      {pb.loading && <Loading what="playbook" />}
      {pb.error && <ErrorBox error={pb.error} />}
      {!pb.loading && !pb.error && !rows.length && (
        <div className="empty">{emptyMsg || 'No closed trades yet.'}</div>
      )}
      {!pb.loading && !pb.error && rows.length > 0 && (
        <div className="panel tbl-scroll">
          <table>
            <thead>
              <tr>
                {PLAYBOOK_STOCK_COLUMNS.map((c) => (
                  <th key={c.key} className={c.r ? 'r click' : 'click'} onClick={() => toggleSort(c.key)}>
                    {c.label}{sort.key === c.key ? (sort.dir === 'desc' ? ' ▾' : ' ▴') : ''}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {paged.map((r) => (
                <tr key={r.symbol} className={intraday ? '' : 'click'} onClick={intraday ? undefined : () => setOpenSymbol(r.symbol)}>
                  <td style={{ fontWeight: 600, color: intraday ? undefined : 'var(--accent-ink)' }}>{r.symbol}</td>
                  <td className="r tnum">{r.trades_count}</td>
                  <td className="r tnum">{r.total_qty}</td>
                  <td className="r tnum">{r.avg_buy_price}</td>
                  <td className="r tnum">{r.avg_sell_price}</td>
                  <td className="r tnum">{r.avg_days ?? '—'}</td>
                  <td className="r tnum">{r.total_pnl != null ? <span className={r.total_pnl >= 0 ? 'up' : 'down'}>{inrFull(r.total_pnl)}</span> : '—'}</td>
                  <td className="r tnum"><PctPnL value={r.pnl_pct} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {totalPages > 1 && (
        <div className="row" style={{ justifyContent: 'center', marginTop: 12, gap: 8 }}>
          <button className="btn ghost" disabled={page === 0} onClick={() => setPage((p) => Math.max(0, p - 1))}>← Prev</button>
          <span className="sub" style={{ margin: 0 }}>Page {page + 1} of {totalPages}</span>
          <button className="btn ghost" disabled={page >= totalPages - 1} onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}>Next →</button>
        </div>
      )}
      {openSymbol && <PlaybookStockModal client={client} symbol={openSymbol} onClose={() => setOpenSymbol(null)} />}
    </div>
  )
}

const PLAYBOOK_DETAIL_COLUMNS = [
  { key: 'quantity', label: 'Qty', r: true },
  { key: 'buy_price', label: 'Buy Price', r: true },
  { key: 'buy_date', label: 'Buy Date' },
  { key: 'sell_price', label: 'Sell Price', r: true },
  { key: 'sell_date', label: 'Sell Date' },
  { key: 'days', label: 'Days', r: true },
  { key: 'pnl', label: 'PNL', r: true },
  { key: 'pnl_pct', label: 'PNL %', r: true },
  { key: 'reason', label: 'Notes' },
]

// Modal (reuses the drawer overlay pattern) showing every individual closed lot
// for one stock — the rows the stock-wise table above collapsed into one line.
function PlaybookStockModal({ client, symbol, onClose }) {
  const d = useAsync(
    () => api.playbook(client.id, { symbol, sort: 'sell_date', order: 'desc', pageSize: 200 }),
    [client.id, symbol]
  )
  const rows = d.data?.data || []

  return (
    <div className="drawer-overlay" onClick={onClose}>
      <div className="drawer" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-head">
          <div style={{ fontWeight: 700, fontSize: 18 }}>{symbol}</div>
          <button className="close" onClick={onClose} aria-label="Close">×</button>
        </div>
        <div className="drawer-body">
          {d.loading && <Loading what="lots" />}
          {d.error && <ErrorBox error={d.error} />}
          {!d.loading && !d.error && (
            <div className="panel tbl-scroll">
              <table>
                <thead>
                  <tr>{PLAYBOOK_DETAIL_COLUMNS.map((c) => <th key={c.key} className={c.r ? 'r' : ''}>{c.label}</th>)}</tr>
                </thead>
                <tbody>
                  {rows.map((r, i) => (
                    <tr key={i}>
                      <td className="r tnum">{r.quantity}</td>
                      <td className="r tnum">{r.buy_price}</td>
                      <td>{r.buy_date}</td>
                      <td className="r tnum">{r.sell_price}</td>
                      <td>{r.sell_date}</td>
                      <td className="r tnum">{r.days ?? '—'}</td>
                      <td className="r tnum">{r.pnl != null ? <span className={r.pnl >= 0 ? 'up' : 'down'}>{inrFull(r.pnl)}</span> : '—'}</td>
                      <td className="r tnum"><PctPnL value={r.pnl_pct} /></td>
                      <td style={{ whiteSpace: 'pre-wrap' }}>{r.reason || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

const HOLDINGS_COLUMNS = [
  { key: 'symbol', label: 'Stock' },
  { key: 'quantity', label: 'Qty', r: true },
  { key: 'avg_cost', label: 'Avg cost', r: true },
  { key: 'ltp', label: 'LTP', r: true },
  { key: 'invested_value', label: 'Invested', r: true },
  { key: 'market_value', label: 'Value', r: true },
  { key: 'unrealized_pnl', label: 'Unrealized', r: true },
  { key: 'unrealized_pct', label: 'P&L %', r: true },
  { key: 'portfolio_pct', label: 'Weight', r: true },
  { key: 'sector', label: 'Sector' },
  { key: 'entry_date', label: 'Entry date' },
  { key: 'holding_days', label: 'Days held', r: true },
]

function Holdings({ client, reload, onOpenStock }) {
  const [page, setPage] = useState(0)
  const [sort, setSort] = useState({ key: 'market_value', dir: 'desc' })
  const h = useAsync(() => api.holdings(client.id), [client.id, reload])
  if (h.loading) return <Loading what="holdings" />
  if (h.error) return <ErrorBox error={h.error} />
  const rows = h.data.holdings
  if (!rows.length) return <div className="empty">No open holdings.</div>

  const toggleSort = (key) => {
    setSort((s) => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'desc' }))
    setPage(0)
  }
  const sorted = [...rows].sort((a, b) => {
    const av = a[sort.key], bv = b[sort.key]
    if (av == null && bv == null) return 0
    if (av == null) return 1
    if (bv == null) return -1
    if (typeof av === 'string') return sort.dir === 'asc' ? av.localeCompare(bv) : bv.localeCompare(av)
    return sort.dir === 'asc' ? av - bv : bv - av
  })

  const pageSize = 10
  const totalPages = Math.ceil(sorted.length / pageSize)
  const paged = sorted.slice(page * pageSize, (page + 1) * pageSize)
  return (
    <div>
      <p className="sub">Click any stock to see its full journey and transaction timeline. Click a column header to sort.</p>
      <div className="panel tbl-scroll">
      <table>
        <thead>
          <tr>
            {HOLDINGS_COLUMNS.map((c) => (
              <th key={c.key} className={c.r ? 'r' : ''} style={{ cursor: 'pointer', userSelect: 'none' }}
                onClick={() => toggleSort(c.key)}>
                {c.label}{sort.key === c.key ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : ''}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {paged.map((r) => (
            <tr key={r.symbol} className="click" onClick={() => onOpenStock(r.symbol)}>
              <td style={{ fontWeight: 600, color: 'var(--accent-ink)' }}>{r.symbol}{r.price_unavailable ? <span className="stale" title="No live price — excluded from totals">no price</span> : r.stale && <span className="stale">stale</span>}</td>
              <td className="r tnum">{r.quantity}{r.applied_actions && r.applied_actions.length > 0 && (
                <span className="ca-badge" title={`Quantity adjusted for: ${r.applied_actions.map((a) => `${a.type} ×${a.multiplier} on ${a.ex_date}`).join('; ')}`}>adj</span>
              )}</td>
              <td className="r tnum">{r.avg_cost}</td>
              <td className="r tnum">{r.ltp ?? '—'}</td>
              <td className="r tnum">{inrFull(r.invested_value)}</td>
              <td className="r tnum">{inrFull(r.market_value)}</td>
              <td className="r tnum">{r.unrealized_pnl != null ? <span className={r.unrealized_pnl >= 0 ? 'up' : 'down'}>{inrFull(r.unrealized_pnl)}</span> : '—'}</td>
              <td className="r tnum"><PctPnL value={r.unrealized_pct} /></td>
              <td className="r tnum">{r.portfolio_pct ? r.portfolio_pct + '%' : '—'}</td>
              <td>{r.sector}</td>
              <td className="mono" title={r.entry_date || ''}>{r.entry_date ? shortDate(r.entry_date) : '—'}</td>
              <td className="r tnum">{r.holding_days ?? '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
      {totalPages > 1 && (
        <div className="row" style={{ justifyContent: 'center', marginTop: 12, gap: 8 }}>
          <button className="btn ghost" disabled={page === 0}
            onClick={() => setPage((p) => Math.max(0, p - 1))}>← Prev</button>
          <span className="sub" style={{ margin: 0 }}>Page {page + 1} of {totalPages}</span>
          <button className="btn ghost" disabled={page >= totalPages - 1}
            onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}>Next →</button>
        </div>
      )}
    </div>
  )
}

function Allocation({ client, reload }) {
  const [by, setBy] = useState('sector')
  const [basis, setBasis] = useState('current')
  const a = useAsync(() => api.allocation(client.id, by, basis), [client.id, by, basis, reload])
  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}>
        <div className="tabs" style={{ borderBottom: 'none', margin: '8px 0' }}>
          {['sector', 'cap', 'asset', 'stock'].map((k) => (
            <button key={k} className={by === k ? 'on' : ''} onClick={() => setBy(k)}>{k[0].toUpperCase() + k.slice(1)}</button>
          ))}
        </div>
        <BasisToggle basis={basis} setBasis={setBasis} />
      </div>
      {a.loading ? <Loading what="allocation" /> : a.error ? <ErrorBox error={a.error} /> : !a.data.length ? (
        <div className="empty">Nothing to allocate yet.</div>
      ) : (
        <ChartBox height={300}><AllocationChart data={a.data} height={300} outerRadius={110} innerRadius={55} labelKey={by[0].toUpperCase() + by.slice(1)} /></ChartBox>
      )}
    </div>
  )
}

function Performance({ client, reload, onOpenStock }) {
  const p = useAsync(() => api.performance(client.id), [client.id, reload])
  const x = useAsync(() => api.xirr(client.id), [client.id, reload])
  const [benchmarks, setBenchmarks] = useState({
    nifty_50: true,
    mid_cap: true,
    large_cap: false,
    small_cap: false,
  })

  if (p.loading) return <Loading what="performance" />
  if (p.error) return <ErrorBox error={p.error} />
  if (!p.data.length) return <div className="empty">No history yet.</div>

  const toggleBenchmark = (key) => {
    setBenchmarks((cur) => ({ ...cur, [key]: !cur[key] }))
  }

  const benchmarkColors = {
    total_value: '#1e40af',
    nifty_50: '#dc2626',
    mid_cap: '#ea580c',
    large_cap: '#8b5cf6',
    small_cap: '#059669',
  }

  const benchmarkLabels = {
    total_value: 'Your Portfolio',
    nifty_50: 'Nifty 50',
    mid_cap: 'Nifty Midcap 150',
    large_cap: 'Nifty 100 (Large Cap)',
    small_cap: 'Nifty Smallcap 100',
  }

  // Each benchmark_{key}_value is already an absolute rupee amount: what the SAME
  // buy/sell cash flows (same dates, same amounts) would be worth today had they gone
  // into that index instead of your stocks — computed server-side from real index
  // prices. So it's directly comparable to total_value with no rescaling here.
  const rawData = p.data
  const lastRaw = rawData[rawData.length - 1]
  // Gain is the last row's P&L outright — it is already net of capital deployed. Taking
  // (end total_value - start total_value) counted every later deposit as profit.
  const absoluteGain = lastRaw?.pnl ?? 0
  const netCashIn = lastRaw?.net_invested ?? 0
  const endValue = lastRaw?.market_value ?? 0

  // The chart itself plots PROFIT/LOSS, not raw value — an absolute-value line conflates
  // "money you've deposited" with "how it performed" (every new buy makes the line jump,
  // even with zero return), which read as broken/confusing. Subtracting invested_value
  // from every line (portfolio and each benchmark) removes the deposit-timing noise and
  // leaves pure gain/loss — all lines start near ₹0 and diverge only on real performance.
  // `pnl` and each `{index}_pnl` are computed server-side now, both as
  // (value - net capital deployed), so the portfolio and every benchmark share one
  // baseline. Subtracting open cost basis here — as this used to — zeroed the benchmark
  // whenever a position was closed, so the index looked flat every time you took a profit.
  const data = rawData

  return (
    <div>
      <p className="sub">Profit or loss over time — yours vs. what the same money would have made in each index. The line is pure gain/loss, not raw value, so it isn't inflated by new deposits.</p>
      {!x.loading && !x.error && (
        <div className="cards" style={{ marginBottom: 16 }}>
          <Stat
            label="XIRR"
            value={pct(x.data?.xirr != null ? x.data.xirr * 100 : null)}
            sub={x.data?.xirr != null ? 'money-weighted — weights returns by how much capital was invested' : 'not computable — very short, high-return round trips push the required rate off the chart'}
          />
          <Stat label="Portfolio growth" value={inr(absoluteGain)} tone={absoluteGain >= 0 ? 'up' : 'down'} sub={`${inr(endValue)} held · ${inr(netCashIn)} net cash in`} />
        </div>
      )}

      <div className="panel" style={{ padding: 16 }}>
        <div style={{ marginBottom: 16 }}>
          <div style={{ fontWeight: 600, marginBottom: 10, fontSize: 13 }}>Select benchmarks to compare:</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16 }}>
            {Object.entries(benchmarks).map(([key, checked]) => (
              <label key={key} style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 13 }}>
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => toggleBenchmark(key)}
                  style={{ cursor: 'pointer' }}
                />
                <span style={{ color: benchmarkColors[key], fontWeight: 500 }}>
                  {benchmarkLabels[key]}
                </span>
              </label>
            ))}
          </div>
        </div>

        <ChartBox height={380}><PnlVsIndexChart data={data} benchmarks={benchmarks} benchmarkColors={benchmarkColors} /></ChartBox>
      </div>
    </div>
  )
}

// ── Trade Analytics: equity curve, win/loss stats, P&L distribution, timing ──────────
function MiniTradeTable({ rows, tone }) {
  if (!rows || !rows.length) return null
  return (
    <table className="ledger" style={{ width: '100%', fontSize: 13 }}>
      <tbody>
        {rows.map((r, i) => (
          <tr key={i}>
            <td style={{ fontWeight: 600 }}>{r.symbol}</td>
            <td className="r tnum" style={{ color: tone === 'up' ? UP : DOWN, fontWeight: 500 }}>{money(r.pnl)}</td>
            <td className="r tnum" style={{ color: 'var(--muted)' }}>{r.pnl_pct >= 0 ? '+' : ''}{r.pnl_pct}%</td>
            <td className="r tnum" style={{ color: 'var(--muted)' }}>{r.days}d</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function WinRateTable({ rows, keyField }) {
  if (!rows || !rows.length) return <div className="sub">No data.</div>
  return (
    <table className="ledger" style={{ width: '100%', fontSize: 13 }}>
      <thead><tr><th style={{ textAlign: 'left' }}>{keyField === 'day' ? 'Day' : 'Held'}</th><th className="r">Trades</th><th className="r">Win %</th><th className="r">P&L</th></tr></thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={i}>
            <td>{r[keyField]}</td>
            <td className="r tnum">{r.trades}</td>
            <td className="r tnum" style={{ fontWeight: 600, color: r.win_rate >= 50 ? UP : 'var(--ink)' }}>{r.win_rate}%</td>
            <td className="r tnum" style={{ color: r.pnl >= 0 ? UP : DOWN }}>{money(r.pnl)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function TradeAnalytics({ client, reload }) {
  const a = useAsync(() => api.tradeAnalytics(client.id), [client.id, reload])
  if (a.loading) return <Loading />
  if (a.error) return <ErrorBox error={a.error} />
  const d = a.data
  if (!d || d.error || !d.total_trades) return <div className="empty">No closed trades yet — upload a tradebook to see trade analytics.</div>

  return (
    <div>
      {/* 1 · Win / loss stats */}
      <div className="cards">
        <Stat label="Win rate" value={`${d.win_rate}%`} sub={`${d.winning_trades}W / ${d.losing_trades}L`} tone={d.win_rate >= 50 ? 'up' : ''} />
        <Stat label="Profit factor" value={d.profit_factor ?? '—'} tone={(d.profit_factor || 0) >= 1 ? 'up' : 'down'} />
        <Stat label="Expectancy / trade" value={money(d.expectancy)} tone={d.expectancy >= 0 ? 'up' : 'down'} />
        <Stat label="Avg win" value={inr(d.avg_win)} tone="up" />
        <Stat label="Avg loss" value={`-${inr(d.avg_loss)}`} tone="down" />
        <Stat label="Avg holding" value={`${d.avg_holding_days}d`} />
        <Stat label="Total realized" value={money(d.total_pnl)} tone={d.total_pnl >= 0 ? 'up' : 'down'} />
        <Stat label="Closed trades" value={d.total_trades} />
      </div>

      {/* 2 · Equity curve + drawdown */}
      <h4 style={{ margin: '22px 0 6px' }}>Equity curve — cumulative realized P&L</h4>
      <div className="sub" style={{ marginBottom: 8 }}>Every closed trade in sequence; the shaded band is the drawdown from the running peak.</div>
      <ChartBox height={320}><EquityCurveChart d={d} /></ChartBox>

      {/* 3 · Distribution + best/worst */}
      <div className="grid2" style={{ marginTop: 22 }}>
        <div>
          <h4 style={{ margin: '0 0 6px' }}>P&L distribution (by return %)</h4>
          <ChartBox height={260}><DistributionChart d={d} /></ChartBox>
        </div>
        <div>
          <h4 style={{ margin: '0 0 6px' }}>Top winners</h4>
          <MiniTradeTable rows={d.top_winners} tone="up" />
          <h4 style={{ margin: '14px 0 6px' }}>Top losers</h4>
          <MiniTradeTable rows={d.top_losers} tone="down" />
        </div>
      </div>

      {/* 4 · Timing */}
      <h4 style={{ margin: '22px 0 6px' }}>Monthly P&L</h4>
      <ChartBox height={240}><MonthlyPnlChart d={d} /></ChartBox>

      <div className="grid2" style={{ marginTop: 18 }}>
        <div>
          <h4 style={{ margin: '0 0 6px' }}>By weekday (exit)</h4>
          <WinRateTable rows={d.by_weekday} keyField="day" />
        </div>
        <div>
          <h4 style={{ margin: '0 0 6px' }}>By holding period</h4>
          <WinRateTable rows={d.by_holding} keyField="bucket" />
        </div>
      </div>
    </div>
  )
}

function Dividends({ client }) {
  const [reload, setReload] = useState(0)
  const [suggestions, setSuggestions] = useState(null)
  const [suggestLoading, setSuggestLoading] = useState(false)
  const [suggestError, setSuggestError] = useState(null)
  const d = useAsync(() => api.dividends(client.id), [client.id, reload])

  async function findMissing() {
    setSuggestLoading(true)
    setSuggestError(null)
    try {
      const rows = await api.dividendSuggestions(client.id)
      setSuggestions(rows)
    } catch (e) {
      setSuggestError(e)
    } finally {
      setSuggestLoading(false)
    }
  }

  async function accept(row) {
    await api.createDividend(client.id, {
      symbol: row.symbol,
      ex_date: row.ex_date,
      amount_per_share: row.amount_per_share,
      quantity: row.estimated_quantity,
      source: 'backfill',
    })
    setSuggestions((rows) => rows.filter((r) => !(r.symbol === row.symbol && r.ex_date === row.ex_date)))
    setReload((n) => n + 1)
  }

  async function remove(id) {
    await api.deleteDividend(client.id, id)
    setReload((n) => n + 1)
  }

  if (d.loading) return <Loading what="dividends" />
  if (d.error) return <ErrorBox error={d.error} />

  const total = d.data.reduce((s, r) => s + (r.amount_per_share * r.quantity || 0), 0)

  return (
    <div>
      <p className="sub">
        {client.managed ? 'Dividends your manager has recorded for you.' : `Dividends recorded for this client, stored once entered — never re-fetched. Use "Find missing dividends"
        to pull suggested past dividends from market data; nothing is added until you accept a row.`}
      </p>
      <div className="cards" style={{ marginBottom: 16 }}>
        <Stat label="Total dividends recorded" value={inr(total)} sub={`${d.data.length} entries`} />
      </div>
      {!client.managed && <button className="btn" onClick={findMissing} disabled={suggestLoading}>
        {suggestLoading ? 'Searching…' : 'Find missing dividends'}
      </button>}
      {suggestError && <ErrorBox error={suggestError} />}
      {suggestions && (
        <div className="panel tbl-scroll" style={{ padding: 16, marginTop: 12 }}>
          <h2>Suggestions</h2>
          {!suggestions.length && <div className="empty">No new dividends found.</div>}
          {suggestions.length > 0 && (
            <table>
              <thead>
                <tr><th>Symbol</th><th>Ex-date</th><th>Per share</th><th>Est. qty</th><th>Est. total</th><th /></tr>
              </thead>
              <tbody>
                {suggestions.map((r) => (
                  <tr key={`${r.symbol}-${r.ex_date}`}>
                    <td className="mono">{r.symbol}</td>
                    <td>{r.ex_date}</td>
                    <td className="tnum">{inrFull(r.amount_per_share)}</td>
                    <td className="tnum">{r.estimated_quantity}</td>
                    <td className="tnum">{inrFull(r.estimated_total)}</td>
                    <td><button className="btn ghost" onClick={() => accept(r)}>Accept</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
      <div className="panel tbl-scroll" style={{ padding: 16, marginTop: 12 }}>
        <h2>Recorded dividends</h2>
        {!d.data.length && <div className="empty">No dividends recorded yet.</div>}
        {d.data.length > 0 && (
          <table>
            <thead>
              <tr><th>Symbol</th><th>Ex-date</th><th>Per share</th><th>Qty</th><th>Total</th><th>Source</th><th /></tr>
            </thead>
            <tbody>
              {[...d.data].sort((a, b) => (a.ex_date < b.ex_date ? 1 : -1)).map((r) => (
                <tr key={r.id}>
                  <td className="mono">{r.symbol}</td>
                  <td>{r.ex_date}</td>
                  <td className="tnum">{inrFull(r.amount_per_share)}</td>
                  <td className="tnum">{r.quantity}</td>
                  <td className="tnum">{inrFull(r.amount_per_share * r.quantity)}</td>
                  <td className="sub">{r.source}</td>
                  <td>{!client.managed && <button className="btn ghost" onClick={() => remove(r.id)}>Remove</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}

// Zerodha-Console-style tag colors — reuse the allocation palette so the whole app
// reads as one system.
const TAG_COLORS = PALETTE

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
// "2026-08-14" -> "14 Aug" — full date still on hover via title. Dense enough for a
// fixed-width trades column without needing horizontal scroll to read it.
function shortDate(iso) {
  if (!iso) return '—'
  const [, m, d] = iso.split('-')
  return `${parseInt(d, 10)} ${MONTHS[parseInt(m, 10) - 1] || m}`
}

// All sections share one page (continuous-scroll dashboard), and the
// scrollspy above changes `tab` state on every scroll tick — memoize the section
// components so that state change doesn't force heavy children (charts, big tables)
// to re-render when their own props haven't changed.
const OverviewSection = React.memo(Overview)
const HoldingsSection = React.memo(Holdings)
const AllocationSection = React.memo(Allocation)
const PerformanceSection = React.memo(Performance)
const TradeAnalyticsSection = React.memo(TradeAnalytics)
const IntradaySection = React.memo(Intraday)
const IposSection = React.memo(Ipos)
const DividendsSection = React.memo(Dividends)
const PlaybookSection = React.memo(Playbook)
