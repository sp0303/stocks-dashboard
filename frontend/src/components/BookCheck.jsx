import React, { useEffect, useRef, useState } from 'react'
import { api, inrFull } from '../api.js'
import { Loading, ErrorBox } from './common.jsx'

const PAGE = 50
const AI_TEXT = {
  off: 'The AI review is not switched on.',
  limit: "Today's AI limit for this tradebook is used up. The other checks are done.",
  failed: 'The AI review did not answer this time. The other checks are done.',
}

// Reads the check and asks again every few seconds while one is running.
function usePolled(load, deps, everyMs) {
  const [st, setSt] = useState({ data: null, error: null })
  const [tick, setTick] = useState(0)
  const key = JSON.stringify(deps)
  const shown = useRef(key)
  useEffect(() => {
    let live = true
    let timer
    if (shown.current !== key) { shown.current = key; setSt({ data: null, error: null }) }
    const go = async () => {
      try {
        const data = await load()
        if (!live) return
        setSt({ data, error: null })
        if ([].concat(data || []).some((d) => d.running)) timer = setTimeout(go, everyMs)
      } catch (error) { if (live) setSt((s) => ({ ...s, error })) }
    }
    go()
    return () => { live = false; clearTimeout(timer) }
  }, [key, tick]) // eslint-disable-line react-hooks/exhaustive-deps
  const set = (data) => { setSt({ data, error: null }); setTick((n) => n + 1) }
  return { ...st, set, fail: (error) => setSt((s) => ({ ...s, error })) }
}

export function useBookCheck(clientId, reload, enabled) {
  return usePolled(() => (enabled ? api.bookCheck(clientId) : Promise.resolve(null)), [clientId, reload, enabled], 3000)
}

const when = (iso) => iso ? new Date(iso).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : ''
const plural = (n, one, many) => `${n.toLocaleString('en-IN')} ${n === 1 ? one : many}`

function figure(f, v) {
  if (v == null) return 'Not shown'
  if (f.kind === 'money') return inrFull(v)
  if (f.kind === 'pct') return `${v.toFixed(2)}%`
  if (f.kind === 'ratio') return `${(v * 100).toFixed(2)}%`
  return f.kind === 'list' ? plural(v, 'stock', 'stocks') : v.toLocaleString('en-IN')
}

export function BookCheckSection({ client, check }) {
  const [code, setCode] = useState(null)
  const [limit, setLimit] = useState(PAGE)
  const [allFigures, setAllFigures] = useState(false)
  const [busy, setBusy] = useState(false)
  const d = check.data
  if (!d) return check.error ? <ErrorBox error={check.error} /> : <Loading what="tradebook check" />

  async function again() {
    setBusy(true)
    try { check.set(await api.runBookCheck(client.id)) } catch (e) { check.fail(e) } finally { setBusy(false) }
  }

  const tone = Object.fromEntries(d.flags.map((f) => [f.code, f]))
  const picked = code && tone[code] ? code : null
  const items = picked ? d.items.filter((i) => i.flags.some((f) => f.code === picked)) : d.items
  const wrong = d.figures.filter((f) => !f.ok)
  const figures = allFigures ? d.figures : wrong
  const verdict = d.status === 'failed' ? 'The check could not finish'
    : !d.finished_at ? 'Checking the tradebook'
      : wrong.length ? `${plural(wrong.length, 'figure does', 'figures do')} not match`
        : d.to_fix ? `Figures match. ${plural(d.to_fix, 'trade needs', 'trades need')} a look`
          : 'Everything matches'

  return (
    <div className="book-check">
      <div className="book-check-head">
        <div>
          <p className={`book-check-verdict${wrong.length || d.to_fix || d.status === 'failed' ? ' fix' : ''}`}>{verdict}</p>
          <p className="sub">
            {d.running ? 'Checking every trade now. This can take a few minutes on a large tradebook.'
              : d.finished_at ? `${plural(d.trade_count, 'trade', 'trades')} checked, ${when(d.finished_at)}` : 'Not checked yet.'}
          </p>
        </div>
        <button type="button" className="btn ghost" onClick={again} disabled={busy || d.running}>{d.running ? 'Checking…' : 'Check again'}</button>
      </div>
      {check.error && <ErrorBox error={check.error} />}

      {d.finished_at && d.status !== 'failed' && <>
        <h3>Figures worked out twice</h3>
        <p className="sub">
          {wrong.length ? 'These figures came out differently the second time. Treat them with care until this is fixed.'
            : `All ${d.figures.length} dashboard figures came out the same when calculated a second way.`}{' '}
          <button type="button" className="link-btn" onClick={() => setAllFigures((v) => !v)}>{allFigures ? 'Hide figures' : 'Show all figures'}</button>
        </p>
        {figures.length > 0 && (
          <div className="tbl-scroll"><table className="book-check-figures">
            <thead><tr><th>Figure</th><th className="r">On the dashboard</th><th className="r">Second calculation</th><th>Result</th></tr></thead>
            <tbody>{figures.map((f) => (
              <tr key={f.key}>
                <td>{f.label}{f.symbols?.length > 0 && <div className="sub">{f.symbols.join(', ')}</div>}</td>
                <td className="r">{figure(f, f.shown)}</td>
                <td className="r">{figure(f, f.again)}</td>
                <td className={f.ok ? '' : 'book-check-bad'}>{f.ok ? 'Same' : 'Different'}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}

        <h3>AI review</h3>
        <p className="sub">
          {AI_TEXT[d.ai.status] || `Katha AI read ${d.ai.rows_read === d.ai.rows ? `all ${plural(d.ai.rows, 'row', 'rows')}` : `${d.ai.rows_read} of ${plural(d.ai.rows, 'row', 'rows')}`} of the tradebook.`}
          {d.ai.summary && <> {d.ai.summary}</>}
        </p>
        {d.notes?.map((n) => <p key={n} className="sub">{n}</p>)}

        <h3>Flagged trades</h3>
        {d.items.length === 0 ? <div className="empty">No trade needs a flag.</div> : <>
          <div className="book-check-filters" role="group" aria-label="Show trades with this flag">
            <button type="button" aria-pressed={!picked} onClick={() => { setCode(null); setLimit(PAGE) }}>All {d.items.length}</button>
            {d.flags.map((f) => (
              <button key={f.code} type="button" className={f.tone} aria-pressed={picked === f.code}
                onClick={() => { setCode(f.code); setLimit(PAGE) }}>{f.label} {f.count}</button>
            ))}
          </div>
          <div className="tbl-scroll"><table className="book-check-trades">
            <thead><tr><th>Date</th><th>Stock</th><th>Side</th><th className="r">Quantity</th><th className="r">Price</th><th>Flags</th></tr></thead>
            <tbody>{items.slice(0, limit).map((i, n) => (
              <tr key={`${i.date}${i.symbol}${i.side}${i.price}${n}`}>
                <td className="mono">{i.date}</td>
                <td>{i.symbol}</td>
                <td><span className={`badge ${i.side}`}>{i.side}</span></td>
                <td className="r">{Number(i.quantity).toLocaleString('en-IN')}</td>
                <td className="r">{inrFull(i.price)}</td>
                <td>{i.flags.map((f) => (
                  <div key={f.code} className="book-check-flag">
                    <span className={`trade-flag ${tone[f.code]?.tone || 'info'}`}>{tone[f.code]?.label || f.code}</span>
                    <span>{f.reason}{f.by === 'ai' && ' (Katha AI)'}</span>
                  </div>
                ))}</td>
              </tr>
            ))}</tbody>
          </table></div>
          {items.length > limit && <button type="button" className="btn ghost" style={{ marginTop: 12 }} onClick={() => setLimit((n) => n + PAGE)}>Show {Math.min(PAGE, items.length - limit)} more</button>}
        </>}
      </>}
    </div>
  )
}

// Every client tradebook of one manager: what was checked and what needs a person.
export function ManagerChecks({ managerId, reload, onOpenClient }) {
  const check = usePolled(() => api.bookChecks(managerId), [managerId, reload], 5000)
  const [busy, setBusy] = useState(false)
  const rows = check.data
  if (!rows) return check.error ? <ErrorBox error={check.error} /> : <Loading what="tradebook checks" />
  if (!rows.length) return null
  const running = rows.filter((r) => r.running).length
  async function all() {
    setBusy(true)
    try { check.set(await api.runBookChecks(managerId)) } catch (e) { check.fail(e) } finally { setBusy(false) }
  }
  const result = (r) => {
    if (r.running) return ['Checking', '']
    if (r.status === 'failed') return ['The check could not finish', 'book-check-bad']
    if (!r.finished_at) return ['Not checked yet', '']
    const parts = []
    if (r.wrong_figures) parts.push(`${plural(r.wrong_figures, 'figure does', 'figures do')} not match`)
    if (r.to_fix) parts.push(`${plural(r.to_fix, 'trade needs', 'trades need')} a look`)
    return parts.length ? [parts.join(', '), 'book-check-bad'] : ['Everything matches', '']
  }
  const AI = { done: 'All rows read', partial: 'Some rows read', limit: 'Daily limit reached', failed: 'No answer', off: 'Not switched on' }
  return (
    <div className="book-check" style={{ marginTop: 32 }}>
      <div className="book-check-head">
        <div>
          <h2>Tradebook checks</h2>
          <p className="sub">Each tradebook is checked after every upload: figures calculated twice, trades flagged, every row read by Katha AI.</p>
        </div>
        <button type="button" className="btn ghost" onClick={all} disabled={busy || running > 0}>{running ? `Checking, ${running} left` : 'Check all again'}</button>
      </div>
      {check.error && <ErrorBox error={check.error} />}
      <div className="tbl-scroll"><table>
        <thead><tr><th>Client</th><th>Result</th><th>AI review</th><th>Checked</th></tr></thead>
        <tbody>{rows.map((r) => {
          const [text, cls] = result(r)
          return (
            <tr key={r.client_id}>
              <td><button type="button" className="link-btn" onClick={() => onOpenClient(r)}>{r.name}</button></td>
              <td className={cls}>{text}</td>
              <td>{r.finished_at ? AI[r.ai] || r.ai : ''}</td>
              <td>{when(r.finished_at)}</td>
            </tr>
          )
        })}</tbody>
      </table></div>
    </div>
  )
}
