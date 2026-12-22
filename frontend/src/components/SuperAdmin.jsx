import React, { useState } from 'react'
import { api } from '../api.js'
import { Stat, Loading, ErrorBox, useAsync } from './common.jsx'
import { CorporateActionsAdmin } from './CorporateActions.jsx'

export default function SuperAdmin({ onOpenManager }) {
  const [reload, setReload] = useState(0)
  const bump = () => setReload((n) => n + 1)
  const ov = useAsync(() => api.overview(), [reload])
  const mg = useAsync(() => api.managers(), [reload])
  const [form, setForm] = useState({ name: '', firm: '', email: '' })
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState(null) // manager id being edited
  const [editForm, setEditForm] = useState({})
  const [err, setErr] = useState(null)

  async function addManager(e) {
    e.preventDefault()
    if (!form.name || !form.email) return
    setErr(null)
    setBusy(true)
    try { await api.createManager(form); setForm({ name: '', firm: '', email: '' }); bump() }
    catch (e2) { setErr(e2.message) }        // e.g. "email is required" / "email already exists"
    finally { setBusy(false) }
  }

  function startEdit(m) {
    setEditing(m.id)
    setEditForm({ name: m.name, firm: m.firm || '', email: m.email || '' })
    setErr(null)
  }
  async function saveEdit(id) {
    setErr(null)
    try { await api.updateManager(id, editForm); setEditing(null); bump() }
    catch (e) { setErr(e.message) }
  }
  async function toggleStatus(m) {
    await api.updateManager(m.id, { status: m.status === 'ACTIVE' ? 'DISABLED' : 'ACTIVE' }); bump()
  }
  async function del(m) {
    if (!window.confirm(`Delete manager "${m.name}"? This cannot be undone.`)) return
    setErr(null)
    try { await api.deleteManager(m.id); bump() }
    catch (e) { setErr(e.message) }
  }

  return (
    <div>
      <h1>Platform overview</h1>
      <p className="sub">Everything on the platform at a glance.</p>

      {ov.loading ? <Loading what="overview" /> : ov.error ? <ErrorBox error={ov.error} /> : (
        <div className="cards">
          <Stat label="Portfolio Managers" value={ov.data.managers} sub={`${ov.data.active_managers} active`} />
          <Stat label="Clients" value={ov.data.clients} />
          <Stat label="Trades stored" value={ov.data.total_trades.toLocaleString('en-IN')} />
        </div>
      )}

      <h2>Corporate actions data</h2>
      <CorporateActionsAdmin />

      <h2>Portfolio Managers</h2>
      {err && <div className="err" style={{ marginBottom: 10 }}>⚠ {err}</div>}
      {mg.loading ? <Loading what="managers" /> : mg.error ? <ErrorBox error={mg.error} /> : (
        <div className="panel tbl-scroll">
          <table>
            <thead>
              <tr><th>Manager</th><th>Firm</th><th>Email</th><th className="r">Clients</th><th>Status</th><th>Actions</th></tr>
            </thead>
            <tbody>
              {mg.data.map((m) => (
                editing === m.id ? (
                  <tr key={m.id}>
                    <td><input value={editForm.name} onChange={(e) => setEditForm({ ...editForm, name: e.target.value })} /></td>
                    <td><input value={editForm.firm} onChange={(e) => setEditForm({ ...editForm, firm: e.target.value })} /></td>
                    <td><input value={editForm.email} onChange={(e) => setEditForm({ ...editForm, email: e.target.value })} /></td>
                    <td className="r tnum">{m.client_count}</td>
                    <td><span className="badge">{m.status}</span></td>
                    <td>
                      <div className="row">
                        <button className="btn" style={{ padding: '5px 12px' }} onClick={() => saveEdit(m.id)}>Save</button>
                        <button className="btn ghost" style={{ padding: '5px 12px' }} onClick={() => setEditing(null)}>Cancel</button>
                      </div>
                    </td>
                  </tr>
                ) : (
                  <tr key={m.id}>
                    <td style={{ fontWeight: 600, cursor: 'pointer', color: 'var(--accent-ink)' }} onClick={() => onOpenManager(m)}>{m.name}</td>
                    <td>{m.firm || '—'}</td>
                    <td>{m.email || '—'}</td>
                    <td className="r tnum">{m.client_count}</td>
                    <td><span className="badge" style={m.status !== 'ACTIVE' ? { background: 'var(--surface-2)', color: 'var(--muted)' } : {}}>{m.status}</span></td>
                    <td>
                      <div className="row">
                        <button className="btn ghost" style={{ padding: '5px 10px' }} onClick={() => startEdit(m)}>Edit</button>
                        <button className="btn ghost" style={{ padding: '5px 10px' }} onClick={() => toggleStatus(m)}>{m.status === 'ACTIVE' ? 'Deactivate' : 'Activate'}</button>
                        <button className="btn ghost" style={{ padding: '5px 10px', color: 'var(--down)' }} onClick={() => del(m)}>Delete</button>
                      </div>
                    </td>
                  </tr>
                )
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Members managers={mg.data || []} onChanged={bump} />

      <h2>Add a manager</h2>
      {err && <div className="err" style={{ margin: '8px 0', color: 'var(--down)' }}>⚠ {err}</div>}
      <form className="row" onSubmit={addManager}>
        <input placeholder="Name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        <input placeholder="Firm" value={form.firm} onChange={(e) => setForm({ ...form, firm: e.target.value })} />
        <input type="email" placeholder="Email (required — they log in with this)" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
        <button className="btn" disabled={busy || !form.name || !form.email}>Add manager</button>
      </form>
      <p className="sub" style={{ margin: '8px 0 0', fontSize: 12 }}>
        New managers log in with their email and the default password <b>changeme123</b> — share it and ask them to change it.
      </p>
    </div>
  )
}

// Member access: everyone who signed in with Google. Set their role, turn access on or off,
// and assign an investor's book to a manager. Changes take effect on their next request.
function Members({ managers, onChanged }) {
  const [reload, setReload] = useState(0)
  const ms = useAsync(() => api.members(), [reload])
  const [q, setQ] = useState('')
  const [err, setErr] = useState(null)
  const [busyId, setBusyId] = useState(null)

  async function patch(m, body, confirmMsg) {
    if (confirmMsg && !window.confirm(confirmMsg)) return
    setErr(null); setBusyId(m.id)
    try { await api.updateMember(m.id, body); setReload((n) => n + 1); onChanged?.() }
    catch (e) { setErr(e.message) }
    finally { setBusyId(null) }
  }

  const rows = (ms.data || []).filter((m) =>
    !q || `${m.name} ${m.email}`.toLowerCase().includes(q.toLowerCase()))
  const active = managers.filter((x) => x.status === 'ACTIVE')

  return (
    <div style={{ margin: '24px 0' }}>
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <h2 style={{ margin: 0 }}>Member access</h2>
        <input placeholder="Search name or email" value={q} onChange={(e) => setQ(e.target.value)} style={{ maxWidth: 240 }} />
      </div>
      <p className="sub" style={{ margin: '4px 0 10px', fontSize: 12 }}>
        People who signed in with Google. New sign-ups are investors with their own book; assign one to a manager to let that manager see it. A client whose manager added their Gmail opens that manager's portfolio instead; only the manager can change that link.
      </p>
      {err && <div className="err" style={{ margin: '8px 0', color: 'var(--down)' }}>⚠ {err}</div>}
      {ms.loading ? <Loading what="members" /> : ms.error ? <ErrorBox error={ms.error} /> : rows.length === 0 ? (
        <div className="sub" style={{ padding: 12 }}>{q ? 'No member matches that search.' : 'No one has signed in with Google yet.'}</div>
      ) : (
        <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
          <table>
            <thead><tr><th>Member</th><th>Role</th><th>Manager</th><th className="num">Trades</th><th>Last sign-in</th><th>Access</th></tr></thead>
            <tbody>
              {rows.map((m) => (
                <tr key={m.id} style={m.status === 'DISABLED' ? { opacity: 0.55 } : null}>
                  <td>
                    <div style={{ fontWeight: 600 }}>{m.name || m.email}</div>
                    <div className="sub" style={{ fontSize: 12 }}>{m.email}</div>
                  </td>
                  <td>
                    <select value={m.role} disabled={busyId === m.id}
                      onChange={(e) => patch(m, { role: e.target.value },
                        e.target.value === 'admin' ? `Make ${m.email} a Super Admin? They will see every manager and client.` : null)}>
                      <option value="investor">Investor</option>
                      <option value="manager">Manager</option>
                      <option value="admin">Super Admin</option>
                    </select>
                  </td>
                  <td>
                    {m.role === 'investor' ? (
                      <select value={m.assigned_manager_id || ''} disabled={busyId === m.id || !m.client_id}
                        onChange={(e) => patch(m, e.target.value ? { manager_id: e.target.value } : { unassign: true })}>
                        <option value="">Self-managed</option>
                        {active.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                      </select>
                    ) : <span className="sub">—</span>}
                  </td>
                  <td className="num">{m.role === 'investor' ? m.trade_count : '—'}</td>
                  <td className="sub" style={{ fontSize: 12 }}>{m.last_login_at ? new Date(m.last_login_at).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '—'}</td>
                  <td>
                    <button className="btn ghost" style={{ padding: '5px 10px', color: m.status === 'ACTIVE' ? 'var(--down)' : undefined }}
                      disabled={busyId === m.id}
                      onClick={() => patch(m, { status: m.status === 'ACTIVE' ? 'DISABLED' : 'ACTIVE' },
                        m.status === 'ACTIVE' ? `Turn off access for ${m.email}? They are signed out at once.` : null)}>
                      {m.status === 'ACTIVE' ? 'Turn off' : 'Turn on'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
