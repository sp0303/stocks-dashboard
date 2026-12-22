import React, { useMemo, useRef, useState } from 'react'
import { api } from '../api.js'
import { Loading, ErrorBox, useAsync } from './common.jsx'
import { ManagerChecks } from './BookCheck.jsx'
import ManagerMetrics from './ManagerMetrics.jsx'
import ManagerHoldings from './ManagerHoldings.jsx'
import ManagerTradeLog from './ManagerTradeLog.jsx'

export default function ManagerView({ managers, manager, setManager, onOpenClient, canSwitch = true }) {
  const [reload, setReload] = useState(0)
  const [saved, setSaved] = useState({}) // clients edited since the last load, by id
  const bump = () => { setSaved({}); setReload((n) => n + 1) }
  const cs = useAsync(() => (manager ? api.clients(manager.id) : Promise.resolve([])), [manager, reload])
  const [form, setForm] = useState(BLANK)
  const [busy, setBusy] = useState(false)
  const [addErr, setAddErr] = useState(null)
  const [editing, setEditing] = useState(null) // the client being edited
  const [err, setErr] = useState(null)
  // Sign-in details live on the client record, not in the metrics rows the table is built from.
  const logins = useMemo(() => cs.data && { ...Object.fromEntries(cs.data.map((c) => [c.id, c])), ...saved }, [cs.data, saved])

  async function addClient(e) {
    e.preventDefault()
    if (!form.name || !manager) return
    setBusy(true); setAddErr(null)
    try { await api.createClient({ ...form, portfolio_manager_id: manager.id }); setForm(BLANK); bump() }
    catch (e) { setAddErr(e.message) }
    finally { setBusy(false) }
  }
  async function startEdit(row) {
    setErr(null)
    // Always edit the full record: a row without its Gmail would look like "no Gmail" and wipe it.
    try { setEditing(logins?.[row.id] || (await api.clients(manager.id)).find((c) => c.id === row.id) || null) }
    catch (e) { setErr(e.message) }
  }
  // A new Gmail changes no figure, so only the row is updated; a new name or code reloads the book.
  function onSaved(client, figuresToo) {
    setEditing(null)
    if (figuresToo) bump()
    else setSaved((s) => ({ ...s, [client.id]: client }))
  }
  async function toggleStatus(c) {
    await api.updateClient(c.id, { status: c.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE' }); bump()
  }
  async function del(c) {
    if (!window.confirm(`Delete client "${c.name}"? This also deletes their trades and uploads. Cannot be undone.`)) return
    setErr(null)
    try { await api.deleteClient(c.id); bump() } catch (e) { setErr(e.message) }
  }

  return (
    <div>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <div>
          <h1>{manager ? manager.name : 'Manager workspace'}</h1>
          <p className="sub">{manager ? `${manager.firm || ''} — your clients` : 'Choose a manager to view their clients.'}</p>
        </div>
        {canSwitch && (
          <div>
            <label>Acting as manager</label>
            <select value={manager?.id || ''} onChange={(e) => setManager(managers.find((m) => m.id === e.target.value))}>
              {managers.map((m) => <option key={m.id} value={m.id}>{m.name} — {m.firm}</option>)}
            </select>
          </div>
        )}
      </div>

      {manager && (
        <>
          <ManagerUpload managerId={manager.id} onDone={bump} />

          <h2>Book metrics — all clients</h2>
          <ManagerMetrics
            managerId={manager.id}
            reload={reload}
            logins={logins}
            onOpenClient={onOpenClient}
            onEditClient={startEdit}
            onToggleStatus={toggleStatus}
            onDeleteClient={del}
          />

          {cs.data?.length > 0 && (
            <ManagerChecks managerId={manager.id} reload={reload}
              onOpenClient={(r) => onOpenClient(cs.data.find((c) => c.id === r.client_id) || { id: r.client_id, name: r.name })} />
          )}

          {cs.data?.length > 0 && (
            <div style={{ marginTop: 32 }}>
              <ManagerHoldings managerId={manager.id} clients={cs.data} />
            </div>
          )}

          {cs.data?.length > 0 && (
            <div style={{ marginTop: 32 }}>
              <h2>Trade log — all accounts</h2>
              <p className="sub" style={{ margin: '0 0 12px' }}>Every closed trade across your clients — click a Notes cell to add why you bought or sold, or ask Katha to add it.</p>
              <ManagerTradeLog managerId={manager.id} reload={reload} />
            </div>
          )}
        </>
      )}

      {err && <div className="err" style={{ marginBottom: 10 }}>⚠ {err}</div>}
      {cs.loading ? <Loading what="clients" /> : cs.error ? <ErrorBox error={cs.error} /> : cs.data.length === 0 ? (
        <div className="empty">No clients yet. Add one below, then upload their tradebook.</div>
      ) : null}

      {editing && (
        <EditClient key={editing.id} client={editing} onClose={() => setEditing(null)} onSaved={onSaved} />
      )}

      <h2>Add a client</h2>
      <p className="sub" style={{ margin: '0 0 10px' }}>Add the client's Gmail and they can sign in with Google to see only their own portfolio. You can add or change it later.</p>
      <form className="row" onSubmit={addClient}>
        <input placeholder="Client name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        <input placeholder="Broker client code (optional)" value={form.client_code} onChange={(e) => setForm({ ...form, client_code: e.target.value })} />
        <input type="email" placeholder="Client's Gmail (optional)" value={form.login_email} autoComplete="off" onChange={(e) => setForm({ ...form, login_email: e.target.value })} />
        <button className="btn" disabled={busy || !form.name || !manager}>Add client</button>
      </form>
      {addErr && <div className="err" role="alert" style={{ marginTop: 8 }}>⚠ {addErr}</div>}
    </div>
  )
}

const BLANK = { name: '', client_code: '', login_email: '' }

// Name, broker code and the Gmail the client signs in with.
function EditClient({ client, onClose, onSaved }) {
  const [f, setF] = useState({ name: client.name, client_code: client.client_code || '', login_email: client.login_email || '' })
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState(null)
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value })
  const old = client.login_email || ''
  const changing = old && f.login_email.trim().toLowerCase() !== old

  async function save(e) {
    e.preventDefault()
    setBusy(true); setErr(null)
    // send only what changed; '' for the Gmail removes the client's access
    const body = {}
    if (f.name.trim() !== client.name) body.name = f.name.trim()
    if (f.client_code.trim() !== (client.client_code || '')) body.client_code = f.client_code.trim()
    if (f.login_email.trim() !== old) body.login_email = f.login_email.trim()
    try {
      const updated = Object.keys(body).length ? await api.updateClient(client.id, body) : client
      onSaved(updated, 'name' in body || 'client_code' in body)
    } catch (e) { setErr(e.message); setBusy(false) }
  }

  const field = { display: 'block', width: '100%', marginTop: 4 }
  return (
    <div className="drawer-overlay" onClick={onClose}>
      <div className="drawer" role="dialog" aria-label={`Edit ${client.name}`} onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => { if (e.key === 'Escape') onClose() }}>
        <div className="drawer-head">
          <div style={{ fontWeight: 700, fontSize: 18 }}>Edit client</div>
          <button className="close" onClick={onClose} aria-label="Close">×</button>
        </div>
        <form className="drawer-body" onSubmit={save} style={{ display: 'grid', gap: 16 }}>
          <label>Name<input autoFocus required value={f.name} onChange={set('name')} style={field} /></label>
          <label>Broker client code<input value={f.client_code} onChange={set('client_code')} style={field} /></label>
          <label>Client's Gmail
            <input type="email" autoComplete="off" placeholder="name@gmail.com" value={f.login_email} onChange={set('login_email')} style={field} />
          </label>
          <p className="sub" style={{ margin: 0 }}>
            {changing
              ? `${old} will lose access to this portfolio at once${f.login_email.trim() ? ', and the new Gmail gets it' : ''}.`
              : 'They sign in with Google and see only this portfolio. They can view everything, ask Katha and upload their own tradebook; they cannot edit or delete.'}
          </p>
          {err && <div className="err" role="alert">⚠ {err}</div>}
          <div className="row" style={{ gap: 8 }}>
            <button className="btn" disabled={busy || !f.name.trim()}>{busy ? 'Saving…' : 'Save'}</button>
            <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
          </div>
        </form>
      </div>
    </div>
  )
}

// Upload any tradebook(s) from the book: each file is matched to its client by the account
// code printed in it (or the holder's name) on the server. Nothing is routed by guesswork.
function ManagerUpload({ managerId, onDone }) {
  const [busy, setBusy] = useState(false)
  const [results, setResults] = useState([])
  const inputRef = useRef(null)

  async function uploadOne(file) {
    try {
      let r
      try {
        r = await api.uploadManagerTradebook(managerId, file)
      } catch (e) {
        if (e.status !== 409 || !/already uploaded/.test(e.message) || !window.confirm(
          `${file.name} was already uploaded for this client.\n\n` +
          'Upload it again anyway? Trades already stored are skipped; only missing ones are added.'
        )) throw e
        r = await api.uploadManagerTradebook(managerId, file, { force: true })
      }
      const s = r.summary
      const by = r.matched_by === 'account' ? `account ${r.client.client_code}` : `name "${r.file_name_on_tradebook}"`
      return { file: file.name, ok: true,
        text: `→ ${r.client.name} (matched by ${by}): imported ${s.imported}, ${s.duplicates} duplicates skipped, ${s.errors} errors.` }
    } catch (e) {
      return { file: file.name, ok: false, text: e.message }
    }
  }

  async function upload(files) {
    if (!files?.length) return
    setBusy(true); setResults([])
    const out = []
    for (const f of files) { out.push(await uploadOne(f)); setResults([...out]) }
    setBusy(false)
    if (inputRef.current) inputRef.current.value = ''
    if (out.some((x) => x.ok)) onDone()
  }

  return (
    <div className="panel" style={{ padding: 14, margin: '8px 0 24px' }}>
      <div className="row" style={{ alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <strong>Upload tradebooks</strong>
        <span className="sub" style={{ flex: 1, minWidth: 220 }}>
          Drop any client's tradebook here — it goes to the client whose account code (or name) is in the file.
        </span>
        <input ref={inputRef} type="file" accept=".xlsx" multiple disabled={busy}
          aria-label="Upload tradebooks for any client"
          onChange={(e) => upload(Array.from(e.target.files || []))} />
        {busy && <span className="sub">Uploading…</span>}
      </div>
      {results.length > 0 && (
        <ul style={{ margin: '10px 0 0', paddingLeft: 18, fontSize: 13 }}>
          {results.map((r, i) => (
            <li key={i} style={{ color: r.ok ? 'var(--up)' : 'var(--down)' }}>
              <strong>{r.file}</strong> {r.ok ? r.text : `— ${r.text}`}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
