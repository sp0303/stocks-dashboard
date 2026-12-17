import React, { useEffect, useRef, useState } from 'react'
import { api } from '../api.js'
import { useSarey, sareySupported } from './useSarey.js'

// Floating "Ask Katha" chat for one portfolio. Answers come from Gemini calling the same
// analytics the dashboard shows; the chip under each answer names what it looked up.
const TOOL_LABEL = {
  overview: 'Overview', holdings: 'Holdings', allocation: 'Allocation', monthly_returns: 'Monthly returns',
  trade_quality: 'Trade quality', risk: 'Risk', realised_pnl: 'Realised P&L',
  book_summary: 'Book summary', clients: 'Clients', client_portfolio: 'Client portfolio', closed_trades: 'Closed trades',
  trade_notes: 'Trade notes', propose_note: 'Note draft',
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

// A note the chat prepared. Nothing is saved until Save; Save appends the line under the
// trade's existing note (never overwrites).
function NoteCard({ p, onDone }) {
  const [state, setState] = useState('idle') // idle | saving | saved | cancelled | error
  const [msg, setMsg] = useState('')
  const t = p.last_sell || p.last_buy
  async function save() {
    setState('saving')
    try { await api.appendTradeNote(p.client_id, p.fingerprint, p.line); setState('saved'); onDone?.() }
    catch (e) { setState('error'); setMsg(e.message || 'Could not save') }
  }
  return (
    <div style={S.card} data-testid="note-card">
      <div style={{ fontWeight: 600, marginBottom: 4 }}>Save this note?</div>
      <div style={{ fontSize: 12, color: 'var(--muted)' }}>
        {p.client ? `${p.client} · ` : ''}{p.symbol}
        {t ? ` · ${p.last_sell ? 'sold' : 'bought'} ${t.qty} sh on ${t.date}` : ''}
      </div>
      {p.existing_note && <div style={S.old}>{p.existing_note}</div>}
      <div style={S.line}>{p.line}</div>
      {state === 'idle' || state === 'error' ? (
        <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
          <button className="btn" onClick={save}>Save</button>
          <button className="btn ghost" onClick={() => setState('cancelled')}>Cancel</button>
          {state === 'error' && <span style={{ color: 'var(--down)', fontSize: 12, alignSelf: 'center' }}>⚠ {msg}</span>}
        </div>
      ) : (
        <div style={{ fontSize: 12, marginTop: 8, color: state === 'saved' ? 'var(--up)' : 'var(--muted)' }}>
          {state === 'saving' ? 'Saving…' : state === 'saved' ? '✓ Saved to the trade note' : 'Not saved'}
        </div>
      )}
    </div>
  )
}

// A tradebook attached in the chat. The server has only checked it (dry run: which client,
// how many trades, which dates); nothing is imported until Save, which is the normal upload.
function TradebookCard({ t, file, managerId, clientId }) {
  const [state, setState] = useState('idle') // idle | saving | saved | cancelled | error
  const [msg, setMsg] = useState('')
  const c = t.client || {}
  async function save() {
    setState('saving')
    try {
      const opts = { force: !!t.already_uploaded }
      const r = managerId ? await api.uploadManagerTradebook(managerId, file, opts) : await api.uploadTradebook(clientId, file, opts)
      const s = r.summary
      setMsg(`Imported ${s.imported} trades (${s.duplicates} already there, ${s.errors} errors).`)
      setState('saved')
    } catch (e) { setState('error'); setMsg(e.message || 'Could not import') }
  }
  return (
    <div style={S.card} data-testid="tradebook-card">
      <div style={{ fontWeight: 600, marginBottom: 4 }}>Add this tradebook?</div>
      <div style={{ fontSize: 13 }}>{t.summary.parsed} trades{t.date_from ? `, ${t.date_from} to ${t.date_to}` : ''}</div>
      <div style={{ fontSize: 12, color: 'var(--muted)' }}>
        For {c.name || 'this client'}{c.client_code ? ` · ${c.client_code}` : ''}{t.matched_by ? ` (matched by ${t.matched_by === 'account' ? 'account code' : 'name'})` : ''}
        {t.summary.errors ? ` · ${t.summary.errors} rows could not be read` : ''}
      </div>
      {t.already_uploaded && <div style={S.old}>This exact file was uploaded before. Saving again adds only trades that are missing.</div>}
      {state === 'idle' || state === 'error' ? (
        <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
          <button className="btn" onClick={save}>Save</button>
          <button className="btn ghost" onClick={() => setState('cancelled')}>Cancel</button>
          {state === 'error' && <span style={{ color: 'var(--down)', fontSize: 12, alignSelf: 'center' }}>⚠ {msg}</span>}
        </div>
      ) : (
        <div style={{ fontSize: 12, marginTop: 8, color: state === 'saved' ? 'var(--up)' : 'var(--muted)' }}>
          {state === 'saving' ? 'Importing…' : state === 'saved' ? `✓ ${msg} Refresh the page to see them.` : 'Not imported'}
        </div>
      )}
    </div>
  )
}

// Dictation: the browser's speech recognition fills the box; the user reviews and presses Send.
const Recognition = typeof window !== 'undefined' && (window.SpeechRecognition || window.webkitSpeechRecognition)

function useDictation(setText) {
  const [listening, setListening] = useState(false)
  const rec = useRef(null)
  useEffect(() => () => rec.current?.abort(), [])
  function toggle(base) {
    if (listening) { rec.current?.stop(); return }
    const r = new Recognition()
    r.lang = 'en-IN'; r.interimResults = true; r.continuous = true
    const start = base ? base.trimEnd() + ' ' : ''
    r.onresult = (e) => {
      let said = ''
      for (let i = 0; i < e.results.length; i++) said += e.results[i][0].transcript
      setText((start + said).slice(0, 500))
    }
    r.onend = () => setListening(false)
    r.onerror = () => setListening(false)
    rec.current = r; r.start(); setListening(true)
  }
  return { listening, toggle, stop: () => rec.current?.stop() }
}

// Read an answer aloud with the browser's voice (Indian English when the device has one).
function speak(text) {
  const synth = window.speechSynthesis
  if (!synth) return
  if (synth.speaking) { synth.cancel(); return }
  const u = new SpeechSynthesisUtterance(text)
  u.lang = 'en-IN'
  const v = synth.getVoices().find((x) => x.lang === 'en-IN') || synth.getVoices().find((x) => x.lang?.startsWith('en'))
  if (v) u.voice = v
  synth.speak(u)
}

const SUGGEST_MANAGER =['How many clients do I have?', 'Which stocks are in the book?', 'Who holds the top holding?', 'Which client has the most unrealised P&L?']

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
  const fileRef = useRef(null)
  const dict = useDictation(setText)
  // Sarey live voice: transcripts stream into the same chat; a turn's tool look-ups and note
  // drafts attach to Sarey's reply. 'live' marks the message that is still being spoken.
  const sarey = useSarey(book ? `managers/${managerId}` : `clients/${clientId}`, (ev) => setMsgs((ms) => {
    if (ev.type === 'turn') return ms.map((m) => (m.live ? { ...m, live: false } : m))
    const last = ms[ms.length - 1]
    if (ev.type === 'user') {
      if (last?.role === 'user' && last.live) return [...ms.slice(0, -1), { ...last, text: last.text + ev.text }]
      return [...ms.map((m) => (m.live ? { ...m, live: false } : m)), { role: 'user', text: ev.text.trimStart(), live: true, voice: true }]
    }
    const cur = last?.role === 'assistant' && last.live ? last
      : { role: 'assistant', text: '', looked_up: [], proposals: [], live: true, voice: true }
    const base = cur === last ? ms.slice(0, -1) : ms.map((m) => (m.live ? { ...m, live: false } : m))
    if (ev.type === 'sarey') return [...base, { ...cur, text: (cur.text + ev.text).trimStart() }]
    return [...base, { ...cur, looked_up: cur.looked_up.includes(ev.name) ? cur.looked_up : [...cur.looked_up, ev.name],
      proposals: [...cur.proposals, ...ev.proposals] }]
  }))
  useEffect(() => { api.authConfig().then((c) => setOn(!!c?.ai)).catch(() => setOn(false)) }, [])
  useEffect(() => { setMsgs([]); setErr(null) }, [clientId, managerId])
  useEffect(() => { if (!open) sarey.stop() }, [open])
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }) }, [msgs, busy, open])

  async function ask(q) {
    q = (q || '').trim()
    if (!q || busy) return
    dict.stop()
    if (sarey.active) sarey.stop()
    const next = [...msgs, { role: 'user', text: q }]
    setMsgs(next); setText(''); setErr(null); setBusy(true)
    try {
      const hist = next.map(({ role, text: t }) => ({ role, text: t }))
      const r = book ? await api.aiManagerChat(managerId, hist) : await api.aiChat(clientId, hist)
      setMsgs([...next, { role: 'assistant', text: r.text, looked_up: r.looked_up || [], proposals: r.proposals || [] }])
    } catch (e) {
      setErr(e.status === 503 ? 'Katha AI is not switched on yet.' : (e.message || 'Something went wrong'))
    } finally { setBusy(false) }
  }

  async function attach(file) {
    if (!file || busy) return
    const next = [...msgs, { role: 'user', text: `📎 ${file.name}`, file: true }]
    setMsgs(next); setErr(null); setBusy(true)
    try {
      const t = book ? await api.uploadManagerTradebook(managerId, file, { dryRun: true })
        : await api.uploadTradebook(clientId, file, { dryRun: true })
      setMsgs([...next, { role: 'assistant', text: 'I checked the file. Nothing is added until you press Save.', tradebook: { t, file } }])
    } catch (e) {
      setMsgs([...next, { role: 'assistant', text: `I can't add this file: ${(e.message || 'it could not be read').replace(/\.+$/, '')}.` }])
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
                {m.role === 'assistant' && !m.live && (
                  <div style={S.tags}>
                    {window.speechSynthesis && <button type="button" onClick={() => speak(m.text)} style={S.speak} aria-label="Read aloud" title="Read aloud">🔊</button>}
                    {m.looked_up?.length > 0 && <>Looked up: {m.looked_up.map((t) => TOOL_LABEL[t] || t).join(' · ')}</>}
                  </div>
                )}
                {m.proposals?.map((p, j) => <NoteCard key={j} p={p} />)}
                {m.tradebook && <TradebookCard t={m.tradebook.t} file={m.tradebook.file} managerId={managerId} clientId={clientId} />}
              </div>
            ))}
            {busy && <div style={S.bot}><Thinking lines={book ? THINKING_MANAGER : THINKING} /></div>}
            {sarey.error && <div style={{ color: 'var(--down)', fontSize: 13 }}>⚠ {sarey.error}</div>}
            {err && <div style={{ color: 'var(--down)', fontSize: 13 }}>⚠ {err}</div>}
            <div ref={end} />
          </div>
          {sarey.active && (
            <div style={S.live} role="status">
              <span className="katha-orb" style={sarey.status === 'speaking' ? null : { animationDuration: '3s' }} />
              <span style={{ flex: 1 }}>{sarey.status === 'connecting' ? 'Connecting to Sarey…'
                : sarey.status === 'speaking' ? 'Sarey is speaking — talk to interrupt' : 'Sarey is listening…'}</span>
              {sarey.left != null && <span style={{ fontVariantNumeric: 'tabular-nums', color: 'var(--muted)' }} title="Voice time left today">
                {Math.floor(sarey.left / 60)}:{String(sarey.left % 60).padStart(2, '0')} left</span>}
              <button type="button" onClick={sarey.stop} style={S.end}>End</button>
            </div>
          )}
          <form onSubmit={(e) => { e.preventDefault(); ask(text) }} style={S.form}>
            <input value={text} onChange={(e) => setText(e.target.value)} placeholder={dict.listening ? 'Listening… speak now' : book ? 'Ask about your book…' : 'Ask about your portfolio…'}
              maxLength={500} style={S.input} autoFocus />
            {Recognition && (
              <button type="button" onClick={() => dict.toggle(text)} aria-label={dict.listening ? 'Stop dictation' : 'Speak your question'}
                title={dict.listening ? 'Stop' : 'Speak'} style={{ ...S.mic, ...(dict.listening ? S.micOn : null) }}>
                {dict.listening ? '■' : '🎙'}
              </button>
            )}
            {sareySupported && !sarey.active && (
              <button type="button" onClick={() => { dict.stop(); sarey.start() }} disabled={busy}
                aria-label="Talk to Sarey (live voice)" title="Talk to Sarey — live voice" style={S.mic}>〰</button>
            )}
            <input ref={fileRef} type="file" accept=".xlsx,.xls" hidden
              onChange={(e) => { attach(e.target.files[0]); e.target.value = '' }} />
            <button type="button" onClick={() => fileRef.current?.click()} disabled={busy}
              aria-label="Attach a tradebook" title="Add a tradebook (.xlsx)" style={S.mic}>📎</button>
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
  card: { marginTop: 8, padding: 10, borderRadius: 10, border: '1px solid var(--line, #ddd)', background: 'var(--surface, #fff)' },
  old: { fontSize: 12, color: 'var(--muted)', whiteSpace: 'pre-wrap', marginTop: 6 },
  line: { fontSize: 13, whiteSpace: 'pre-wrap', marginTop: 4, padding: '4px 8px', borderLeft: '3px solid var(--up, #0f7a5a)' },
  speak: { border: 'none', background: 'transparent', cursor: 'pointer', padding: '0 6px 0 0', fontSize: 13 },
  mic: { width: 38, borderRadius: 8, border: '1px solid var(--line, #ddd)', background: 'transparent', cursor: 'pointer', fontSize: 16, color: 'inherit' },
  micOn: { background: 'var(--down, #c0392b)', color: '#fff', borderColor: 'transparent' },
  live: { display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px', fontSize: 13, borderTop: '1px solid var(--line, #e5e5e5)', background: 'var(--bg, #f4f4f2)' },
  end: { border: 'none', borderRadius: 999, padding: '4px 12px', cursor: 'pointer', background: 'var(--down, #c0392b)', color: '#fff', fontSize: 12, fontWeight: 600 },
  input: { flex: 1, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--line, #ddd)', fontSize: 14, background: 'transparent', color: 'inherit' },
}
