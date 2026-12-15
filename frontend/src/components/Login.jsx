import React, { useEffect, useRef, useState } from 'react'
import { api, setToken, setAuth } from '../api.js'

// Theme toggle mirrors the rest of the app: same 'theme' key + data-theme attribute, so the
// choice made on the login screen carries into the dashboard.
function useTheme() {
  const [theme, setTheme] = useState(() => { try { return localStorage.getItem('theme') } catch { return null } })
  useEffect(() => {
    if (theme) document.documentElement.setAttribute('data-theme', theme)
    else document.documentElement.removeAttribute('data-theme')
    try { theme ? localStorage.setItem('theme', theme) : localStorage.removeItem('theme') } catch { /* ignore */ }
  }, [theme])
  const isDark = theme ? theme === 'dark' : window.matchMedia?.('(prefers-color-scheme: dark)').matches
  return [isDark, () => setTheme(isDark ? 'light' : 'dark')]
}

// Google Identity Services button. Signs in or signs up (new people get the investor role and
// their own empty book). Only the public client ID comes from the server; no secret here.
function GoogleButton({ onLoggedIn, setErr }) {
  const ref = useRef(null)
  const [cid, setCid] = useState(undefined)
  useEffect(() => { api.authConfig().then((c) => setCid(c.google_client_id || null)).catch(() => setCid(null)) }, [])
  useEffect(() => {
    if (!cid || !ref.current) return
    const render = () => {
      window.google.accounts.id.initialize({
        client_id: cid,
        callback: async ({ credential }) => {
          setErr(null)
          try {
            const d = await api.googleLogin(credential)
            const a = { role: d.role, manager: d.manager || null, client: d.client || null, member: d.member || null }
            setToken(d.token); setAuth(a); onLoggedIn(a)
          } catch (e) { setErr(e.message || 'Google sign-in failed') }
        },
      })
      window.google.accounts.id.renderButton(ref.current, { theme: 'outline', size: 'large', text: 'continue_with', width: 304 })
    }
    if (window.google?.accounts?.id) { render(); return }
    let sc = document.getElementById('gsi-client')
    if (!sc) {
      sc = document.createElement('script')
      sc.id = 'gsi-client'; sc.src = 'https://accounts.google.com/gsi/client'; sc.async = true
      document.head.appendChild(sc)
    }
    sc.addEventListener('load', render)
    return () => sc.removeEventListener('load', render)
  }, [cid])
  if (!cid) return null
  return (
    <>
      <div ref={ref} style={{ display: 'flex', justifyContent: 'center', minHeight: 44 }} />
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, color: 'var(--muted, #888)', fontSize: 12 }}>
        <span style={{ flex: 1, height: 1, background: 'var(--border, #ddd)' }} />or with a password<span style={{ flex: 1, height: 1, background: 'var(--border, #ddd)' }} />
      </div>
    </>
  )
}

// Google sign-in for everyone; managers (email + password) and Super Admin (password) can
// still use the password form.
export default function Login({ onLoggedIn }) {
  const [isDark, toggleTheme] = useTheme()
  const [role, setRole] = useState('manager')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState(null)

  async function submit(e) {
    e.preventDefault()
    setErr(null); setBusy(true)
    try {
      const body = role === 'admin' ? { role, password } : { role, email, password }
      const data = await api.login(body)
      setToken(data.token)
      setAuth({ role: data.role, manager: data.manager || null })
      onLoggedIn({ role: data.role, manager: data.manager || null })
    } catch (e2) {
      setErr(e2.message || 'Login failed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', background: 'var(--bg, #f4f4f2)', position: 'relative' }}>
      <button type="button" onClick={toggleTheme}
        title={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
        style={{
          position: 'absolute', top: 16, right: 16, width: 38, height: 38, borderRadius: 10,
          border: '1px solid var(--border, #ddd)', background: 'var(--surface, #fff)',
          color: 'var(--ink, #222)', cursor: 'pointer', fontSize: 16,
        }}>{isDark ? '☀' : '☾'}</button>
      <form onSubmit={submit} style={{
        width: 360, maxWidth: '92vw', background: 'var(--surface, #fff)', padding: 28,
        borderRadius: 14, boxShadow: '0 8px 40px rgba(0,0,0,.08)', display: 'flex', flexDirection: 'column', gap: 14,
      }}>
        <div style={{ fontWeight: 700, fontSize: 20 }}>Katha<span style={{ color: 'var(--up, #0f7a5a)' }}> AI</span></div>
        <div style={{ color: 'var(--muted, #888)', fontSize: 13, marginTop: -8 }}>Sign in or create your account</div>
        <GoogleButton onLoggedIn={onLoggedIn} setErr={setErr} />

        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" className={role === 'manager' ? 'btn' : ''}
            onClick={() => { setRole('manager'); setErr(null) }}
            style={role === 'manager' ? {} : ghost}>Manager</button>
          <button type="button" className={role === 'admin' ? 'btn' : ''}
            onClick={() => { setRole('admin'); setErr(null) }}
            style={role === 'admin' ? {} : ghost}>Super Admin</button>
        </div>

        {role === 'manager' && (
          <input type="email" placeholder="Email" value={email} autoFocus
            onChange={(e) => setEmail(e.target.value)} style={inp} />
        )}
        <input type="password" placeholder="Password" value={password} autoFocus={role === 'admin'}
          onChange={(e) => setPassword(e.target.value)} style={inp} />

        {err && <div className="err" style={{ color: 'var(--down, #c0392b)', fontSize: 13 }}>⚠ {err}</div>}
        <button className="btn" disabled={busy || !password || (role === 'manager' && !email)}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </div>
  )
}

const inp = { padding: '10px 12px', borderRadius: 8, border: '1px solid var(--border, #ddd)', fontSize: 14 }
const ghost = { flex: 1, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--border, #ddd)', background: 'transparent', cursor: 'pointer' }
