import React, { useEffect, useRef, useState } from 'react'
import { api } from '../api.js'

// Floating "Ask Katha" chat for one portfolio. Answers come from Gemini calling the same
// analytics the dashboard shows; the chip under each answer names what it looked up.
const TOOL_LABEL = {
  overview: 'Overview', holdings: 'Holdings', allocation: 'Allocation', monthly_returns: 'Monthly returns',
  trade_quality: 'Trade quality', risk: 'Risk', realised_pnl: 'Realised P&L',
  book_summary: 'Book summary', clients: 'Clients', client_portfolio: 'Client portfolio', closed_trades: 'Closed trades',
}
const SUGGEST = ['How am I doing vs Nifty 50?', 'What drove my returns?', 'Where is my biggest risk?', 'Which month was my worst?']
// Rotating status lines while an answer is on its way.
const THINKING = ['Analysing your katha', 'Reading the numbers', 'Checking every holding', 'Connecting the dots', 'Writing your answer']
const THINKING_MANAGER = ['Analysing your book', 'Going through each client', 'Weighing the holdings', 'Connecting the dots', 'Writing your answer']

function Thinking({ lines }) {
  const [i, setI] = useState(0)
  useEffect(() => {
    const t = setInterval(() => setI((n) => Math.min(n + 1, lines.length - 1)), 1800)
    return () => clearInterval(t)
  }, [lines])
  return (
    <div className="katha-thinking" aria-live="polite">
      <span className="katha-orb" />
      <span key={i} className="katha-shimmer">{lines[i]}…</span>
    </div>
  )
}

const SUGGEST_MANAGER = ['How many clients do I have?', 'Which stocks are in the book?', 'Who holds the top holding?', 'Which client has the most unrealised P&L?']

// Pass clientId for one portfolio, or managerId for the manager's whole book.
export default function AskKatha({ clientId, managerId }) {
  const book = !!managerId
  const [open, setOpen] = useState(false)
  const [msgs, setMsgs] = useState([])
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState(null)
  const [on, setOn] = useState(false)  // hidden until the server says Gemini is configured
  const end = useRef(null)
  useEffect(() => { api.authConfig().then((c) => setOn(!!c?.ai)).catch(() => setOn(false)) }, [])
  useEffect(() => { setMsgs([]); setErr(null) }, [clientId, managerId])
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }) }, [msgs, busy, open])

  async function ask(q) {
    q = (q || '').trim()
    if (!q || busy) return
    const next = [...msgs, { role: 'user', text: q }]
    setMsgs(next); setText(''); setErr(null); setBusy(true)
    try {
      const hist = next.map(({ role, text: t }) => ({ role, text: t }))
      const r = book ? await api.aiManagerChat(managerId, hist) : await api.aiChat(clientId, hist)
      setMsgs([...next, { role: 'assistant', text: r.text, looked_up: r.looked_up || [] }])
    } catch (e) {
      setErr(e.status === 503 ? 'Katha AI is not switched on yet.' : (e.message || 'Something went wrong'))
    } finally { setBusy(false) }
  }

  if (!on) return null
  return (
    <>
      <button aria-label="Ask Katha" onClick={() => setOpen((o) => !o)} style={S.fab}>
        {open ? '×' : '✦'}<span style={{ fontSize: 13, fontWeight: 600 }}>{open ? '' : ' Ask Katha'}</span>
      </button>
      {open && (
        <div role="dialog" aria-label="Ask Katha" style={S.panel}>
          <div style={S.head}>
            <b>Katha AI</b>
            <span style={{ fontSize: 11, color: 'var(--muted)' }}>
              {book ? 'Answers only from your book' : 'Explains your portfolio'} · not investment advice
            </span>
          </div>
          <div style={S.body}>
            {msgs.length === 0 && (
              <div>
                <div style={{ fontSize: 13, color: 'var(--muted)', marginBottom: 10 }}>{book ? 'Ask about your clients and holdings.' : 'Ask anything about this portfolio.'}</div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {(book ? SUGGEST_MANAGER : SUGGEST).map((q) => <button key={q} onClick={() => ask(q)} style={S.chip}>{q}</button>)}
                </div>
              </div>
            )}
            {msgs.map((m, i) => (
              <div key={i} style={m.role === 'user' ? S.me : S.bot}>
                <div style={{ whiteSpace: 'pre-wrap' }}>{m.text}</div>
                {m.looked_up?.length > 0 && (
                  <div style={S.tags}>Looked up: {m.looked_up.map((t) => TOOL_LABEL[t] || t).join(' · ')}</div>
                )}
              </div>
            ))}
            {busy && <div style={S.bot}><Thinking lines={book ? THINKING_MANAGER : THINKING} /></div>}
            {err && <div style={{ color: 'var(--down)', fontSize: 13 }}>⚠ {err}</div>}
            <div ref={end} />
          </div>
          <form onSubmit={(e) => { e.preventDefault(); ask(text) }} style={S.form}>
            <input value={text} onChange={(e) => setText(e.target.value)} placeholder={book ? 'Ask about your book…' : 'Ask about your portfolio…'}
              maxLength={500} style={S.input} autoFocus />
            <button className="btn" disabled={busy || !text.trim()}>Send</button>
          </form>
        </div>
      )}
    </>
  )
}

const S = {
  fab: { position: 'fixed', right: 20, bottom: 20, zIndex: 60, display: 'flex', alignItems: 'center', gap: 4,
    padding: '12px 16px', borderRadius: 999, border: 'none', cursor: 'pointer', fontSize: 16,
    background: 'var(--up, #0f7a5a)', color: '#fff', boxShadow: '0 6px 24px rgba(0,0,0,.18)' },
  panel: { position: 'fixed', right: 20, bottom: 78, zIndex: 60, width: 380, maxWidth: 'calc(100vw - 24px)',
    height: 520, maxHeight: 'calc(100vh - 110px)', display: 'flex', flexDirection: 'column',
    background: 'var(--surface, #fff)', border: '1px solid var(--line, #e5e5e5)', borderRadius: 14,
    boxShadow: '0 12px 48px rgba(0,0,0,.18)', overflow: 'hidden' },
  head: { padding: '12px 14px', borderBottom: '1px solid var(--line, #e5e5e5)', display: 'flex', flexDirection: 'column', gap: 2 },
  body: { flex: 1, overflowY: 'auto', padding: 14, display: 'flex', flexDirection: 'column', gap: 10, fontSize: 14 },
  me: { alignSelf: 'flex-end', maxWidth: '85%', background: 'var(--up, #0f7a5a)', color: '#fff', padding: '8px 12px', borderRadius: 12 },
  bot: { alignSelf: 'flex-start', maxWidth: '92%', background: 'var(--bg, #f4f4f2)', padding: '8px 12px', borderRadius: 12 },
  tags: { marginTop: 6, fontSize: 11, color: 'var(--muted)' },
  chip: { fontSize: 12, padding: '6px 10px', borderRadius: 999, border: '1px solid var(--line, #ddd)', background: 'transparent', cursor: 'pointer', color: 'inherit' },
  form: { display: 'flex', gap: 8, padding: 10, borderTop: '1px solid var(--line, #e5e5e5)' },
  input: { flex: 1, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--line, #ddd)', fontSize: 14, background: 'transparent', color: 'inherit' },
}
