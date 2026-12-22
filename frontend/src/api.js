// Single API client. In dev, Vite proxies /api -> backend :8010.
// For GitHub Pages, set VITE_API_BASE to the deployed backend (Cloudflare tunnel) URL.
const BASE = import.meta.env.VITE_API_BASE || ''

// ── auth token (basic password gate) ──────────────────────────────
const TOKEN_KEY = 'pi_auth_token'
// Shared GETs: two parts of a page asking for the same thing send one request, and history-type
// client figures are reused for a few seconds. Memory only, tied to the signed-in token, emptied on
// login, logout, 401 and any change. Kept short because a manager can cut a client's access any time.
// Never sign-in, AI, ORB or manager/live-price reads beyond the one request in flight.
const _gets = new Map()
const REUSE_MS = 20000
const REUSE = /^\/api\/clients\/[^/]+\/(performance|trade-analytics|pnl-calendar|dividends|corporate-actions|playbook|tradebooks|manual-trades|tags)\b/
const NEVER_SHARE = /^\/api\/(auth|orb|health)\b|\/ai\/|\/narrative\b/

export function getToken() { try { return localStorage.getItem(TOKEN_KEY) } catch { return null } }
export function setToken(t) {
  _gets.clear()
  try { t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY) } catch { /* ignore */ }
}
export function getAuth() {
  try { return JSON.parse(localStorage.getItem('pi_auth') || 'null') } catch { return null }
}
export function setAuth(a) {
  try { a ? localStorage.setItem('pi_auth', JSON.stringify(a)) : localStorage.removeItem('pi_auth') } catch { /* ignore */ }
}
export function logout() { setToken(null); setAuth(null); window.location.replace('/welcome/index.html') }

function req(path, opts = {}) {
  if ((opts.method || 'GET') !== 'GET') {
    _gets.clear()                                  // before and after: a read that started mid-change is stale too
    return _fetchJson(path, opts).finally(() => _gets.clear())
  }
  if (NEVER_SHARE.test(path)) return _fetchJson(path, opts)
  const token = getToken()
  const hit = _gets.get(path)
  if (hit && hit.token === token && Date.now() < hit.until) return hit.promise
  const entry = { token, until: Infinity }
  const drop = () => { if (_gets.get(path) === entry) _gets.delete(path) }
  entry.promise = _fetchJson(path, opts).then(
    (r) => { if (REUSE.test(path)) entry.until = Date.now() + REUSE_MS; else drop(); return r },
    (e) => { drop(); throw e },
  )
  _gets.set(path, entry)
  return entry.promise
}

async function _fetchJson(path, opts) {
  const token = getToken()
  const headers = { ...(opts.headers || {}) }
  if (token) headers.Authorization = `Bearer ${token}`
  const res = await fetch(`${BASE}${path}`, { ...opts, headers })
  if (res.status === 401 && !path.startsWith('/api/auth/login') && !path.startsWith('/api/auth/google')) {
    setToken(null); setAuth(null)
    window.location.reload()                       // session gone → back to the login gate
    throw new Error('Session expired — please log in again')
  }
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try { msg = (await res.json()).detail || msg } catch { /* ignore */ }
    const err = new Error(msg)
    err.status = res.status
    throw err
  }
  return res.json()
}

// Download a binary file (e.g. an .xlsx) from an authenticated endpoint. A plain
// <a href> cannot do this: the API only accepts the login token as a Bearer header, and a
// link click sends no headers, so the server answered 401 and the download never started.
async function downloadFile(path, fallbackName) {
  const token = getToken()
  const res = await fetch(`${BASE}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} })
  if (res.status === 401) {
    setToken(null); setAuth(null)
    window.location.reload()
    throw new Error('Session expired — please log in again')
  }
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try { msg = (await res.json()).detail || msg } catch { /* not json */ }
    throw new Error(msg)
  }
  // Prefer the server's filename (it carries the client code) over our fallback.
  const disp = res.headers.get('Content-Disposition') || ''
  const m = /filename="?([^";]+)"?/i.exec(disp)
  const blob = await res.blob()
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = m ? m[1] : fallbackName
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10000)
}

const _postJson = (path, body) =>
  req(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

// Base path for a watchlist's entries: a specific named list when wlId is given
// (managers), otherwise the owner's single default list (clients / legacy).
const _wlEntries = (scope, id, wlId) =>
  wlId ? `/api/${scope}/${id}/watchlists/${wlId}/entries` : `/api/${scope}/${id}/watchlist`

export const api = {
  health: () => req('/api/health'),

  // ── auth ──
  login: (body) => _postJson('/api/auth/login', body).then((r) => r.data),
  me: () => req('/api/auth/me').then((r) => r.data),
  authConfig: () => req('/api/auth/config').then((r) => r.data),
  googleLogin: (credential) => _postJson('/api/auth/google', { credential }).then((r) => r.data),

  // ── Katha AI (Gemini; figures only) ──
  aiChat: (clientId, messages) => _postJson(`/api/clients/${clientId}/ai/chat`, { messages }).then((r) => r.data),
  aiManagerChat: (managerId, messages) => _postJson(`/api/managers/${managerId}/ai/chat`, { messages }).then((r) => r.data),
  // Sarey live voice: base is 'managers/<id>' or 'clients/<id>'.
  aiLiveSession: (base) => _postJson(`/api/${base}/ai/live/session`, {}).then((r) => r.data),
  // keepalive: still delivered when the tab is closing, so unused voice seconds are refunded.
  aiLiveEnd: (base, sid) => req(`/api/${base}/ai/live/session/${sid}/end`, { method: 'POST', keepalive: true }),
  aiLiveTool: (base, name, args) => _postJson(`/api/${base}/ai/live/tool`, { name, args }).then((r) => r.data),
  appendTradeNote: (clientId, fingerprint, line) =>
    _postJson(`/api/clients/${clientId}/trades/${encodeURIComponent(fingerprint)}/note/append`, { line }).then((r) => r.data),
  aiSummary: (clientId) => req(`/api/clients/${clientId}/ai/summary`).then((r) => r.data),

  // ── Super Admin: members (Google sign-ins) ──
  members: () => req('/api/admin/members').then((r) => r.data),
  updateMember: (id, body) =>
    req(`/api/admin/members/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.data),
  changePassword: (body) => _postJson('/api/auth/change-password', body).then((r) => r.data),

  // ── ORB engine (read-only; the engine is paper-only and places no orders) ──
  orbStatus: () => req('/api/orb/status').then((r) => r.data),
  orbUniverse: () => req('/api/orb/universe').then((r) => r.data),
  orbDay: (date) => req(`/api/orb/day${date ? `?date=${date}` : ''}`).then((r) => r.data),
  orbChart: (symbol, date) =>
    req(`/api/orb/chart/${symbol}${date ? `?date=${date}` : ''}`).then((r) => r.data),
  orbJournal: (days = 30) => req(`/api/orb/journal?days=${days}`).then((r) => r.data),
  orbHealth: (days = 15) => req(`/api/orb/health?days=${days}`).then((r) => r.data),
  orbCalendar: (days = 60) => req(`/api/orb/calendar?days=${days}`).then((r) => r.data),
  overview: () => req('/api/admin/overview').then((r) => r.data),
  managers: () => req('/api/admin/managers').then((r) => r.data),
  createManager: (body) =>
    req('/api/admin/managers', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).then((r) => r.data),
  updateManager: (id, body) =>
    req(`/api/admin/managers/${id}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).then((r) => r.data),
  deleteManager: (id) => req(`/api/admin/managers/${id}`, { method: 'DELETE' }).then((r) => r.data),
  clients: (managerId) =>
    req(managerId ? `/api/managers/${managerId}/clients` : '/api/clients').then((r) => r.data),
  createClient: (body) =>
    req('/api/clients', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).then((r) => r.data),
  updateClient: (id, body) =>
    req(`/api/clients/${id}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).then((r) => r.data),
  deleteClient: (id) => req(`/api/clients/${id}`, { method: 'DELETE' }).then((r) => r.data),
  // watchlists — scope: 'managers' | 'clients'. Entry ops take an optional wlId to
  // address a specific named list (managers); without it they hit the owner's single
  // default list (clients, and the legacy per-owner endpoint).
  watchlist: (scope, id, wlId) => req(_wlEntries(scope, id, wlId)).then((r) => r.data),
  watchlistAdd: (scope, id, symbol, { why, alertDate, alertPrice, addedDate, remarks, risks, sector } = {}, wlId) =>
    req(_wlEntries(scope, id, wlId), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symbol, why: why || undefined, alert_date: alertDate || undefined,
        alert_price: alertPrice ?? undefined, added_date: addedDate || undefined,
        remarks: remarks || undefined, risks: risks || undefined, sector: sector || undefined,
      }),
    }).then((r) => r.data),
  // Only the keys passed here are sent (and thus updated) — the backend uses
  // exclude_unset, so an explicit '' / null clears a field rather than being ignored.
  watchlistUpdate: (scope, id, symbol, patch = {}, wlId) => {
    const body = {}
    if ('why' in patch) body.why = patch.why
    if ('alertDate' in patch) body.alert_date = patch.alertDate
    if ('alertPrice' in patch) body.alert_price = patch.alertPrice
    if ('addedDate' in patch) body.added_date = patch.addedDate
    if ('addedPrice' in patch) body.added_price = patch.addedPrice
    if ('remarks' in patch) body.remarks = patch.remarks
    if ('risks' in patch) body.risks = patch.risks
    if ('sector' in patch) body.sector = patch.sector
    return req(`${_wlEntries(scope, id, wlId)}/${symbol}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).then((r) => r.data)
  },
  watchlistRemove: (scope, id, symbol, wlId) =>
    req(`${_wlEntries(scope, id, wlId)}/${symbol}`, { method: 'DELETE' }).then((r) => r.data),
  // Named-list management (managers). Returns [{id, name, count}] (or the created/renamed one).
  watchlistLists: (scope, id) => req(`/api/${scope}/${id}/watchlists`).then((r) => r.data),
  watchlistListCreate: (scope, id, name) =>
    req(`/api/${scope}/${id}/watchlists`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }),
    }).then((r) => r.data),
  watchlistListRename: (scope, id, wlId, name) =>
    req(`/api/${scope}/${id}/watchlists/${wlId}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }),
    }).then((r) => r.data),
  watchlistListDelete: (scope, id, wlId) =>
    req(`/api/${scope}/${id}/watchlists/${wlId}`, { method: 'DELETE' }).then((r) => r.data),
  // MyBoard — manager Kanban: Watching (typed ideas) + Exit (plans), both drag-driven.
  // Holding is real data — see managerHoldings below, not a board endpoint.
  board: (managerId) => req(`/api/managers/${managerId}/board`).then((r) => r.data),
  boardAdd: (managerId, { symbol, entryPrice, exitPrice, why, source }) =>
    req(`/api/managers/${managerId}/board`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symbol, entry_price: entryPrice ?? undefined, exit_price: exitPrice ?? undefined, why: why || undefined,
        source: source || undefined,
      }),
    }).then((r) => r.data),
  boardUpdate: (managerId, itemId, patch = {}) => {
    const body = {}
    if ('entryPrice' in patch) body.entry_price = patch.entryPrice
    if ('exitPrice' in patch) body.exit_price = patch.exitPrice
    if ('why' in patch) body.why = patch.why
    if ('status' in patch) body.status = patch.status
    return req(`/api/managers/${managerId}/board/${itemId}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).then((r) => r.data)
  },
  boardRemove: (managerId, itemId) =>
    req(`/api/managers/${managerId}/board/${itemId}`, { method: 'DELETE' }).then((r) => r.data),
  // broker (market-data) connectivity
  angelStatus: () => req('/api/angel/status').then((r) => r.data),
  // email alerts
  alertsStatus: () => req('/api/alerts/status'),
  alertsTest: (to) =>
    req('/api/alerts/test', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to }),
    }),
  alertsCheckNow: () => req('/api/alerts/check', { method: 'POST' }),
  history: (symbol, from, interval = '1d') =>
    req(`/api/market/history/${symbol}?from=${from}&interval=${interval}`).then((r) => r.data),
  sectorHotels: () => req('/api/sectors/hotels').then((r) => r.data),
  sectorHotelsPriceMatrix: () => req('/api/sectors/hotels/price-matrix').then((r) => r.data),
  sectorData: (sector) => req(`/api/sectors/${sector}`).then((r) => r.data),
  sectorPriceMatrix: (sector) => req(`/api/sectors/${sector}/price-matrix`).then((r) => r.data),
  managerMetrics: (id) => req(`/api/managers/${id}/metrics`).then((r) => r.data),
  managerPerformance: (id) => req(`/api/managers/${id}/performance`).then((r) => r.data),
  managerTradeLog: (id) => req(`/api/managers/${id}/trade-log`).then((r) => r.data),
  managerHoldings: (id, clientIds = null) => {
    const url = clientIds ? `/api/managers/${id}/holdings?client_ids=${clientIds.join(',')}` : `/api/managers/${id}/holdings`
    return req(url).then((r) => r.data)
  },
  holdingsHeatmap: (id, clientIds = null, params = {}) => {
    const q = new URLSearchParams()
    if (clientIds) q.set('client_ids', clientIds.join(','))
    Object.entries(params).forEach(([k, v]) => { if (v) q.set(k, v) })
    return req(`/api/managers/${id}/holdings/heatmap?${q}`).then((r) => r.data)
  },
  uploadTradebook: (clientId, file, { force = false, dryRun = false } = {}) => {
    const fd = new FormData()
    fd.append('file', file)
    const q = dryRun ? '?dry_run=true' : force ? '?force=true' : ''
    return req(`/api/clients/${clientId}/tradebooks${q}`, { method: 'POST', body: fd }).then((r) => r.data)
  },
  uploads: (clientId) => req(`/api/clients/${clientId}/tradebooks`).then((r) => r.data),
  // any tradebook from the manager's book; the server routes it to the matching client
  uploadManagerTradebook: (managerId, file, { force = false, dryRun = false } = {}) => {
    const fd = new FormData()
    fd.append('file', file)
    const q = dryRun ? '?dry_run=true' : force ? '?force=true' : ''
    return req(`/api/managers/${managerId}/tradebooks${q}`, { method: 'POST', body: fd }).then((r) => r.data)
  },
  deleteUpload: (clientId, uploadId) =>
    req(`/api/clients/${clientId}/tradebooks/${uploadId}`, { method: 'DELETE' }).then((r) => r.data),
  portfolio: (clientId) => req(`/api/clients/${clientId}/portfolio`).then((r) => r.data),
  holdings: (clientId) => req(`/api/clients/${clientId}/holdings`).then((r) => r.data),
  allocation: (clientId, by, basis = 'current') =>
    req(`/api/clients/${clientId}/allocation?by=${by}&basis=${basis}`).then((r) => r.data),
  concentration: (clientId) => req(`/api/clients/${clientId}/concentration`).then((r) => r.data),
  performance: (clientId) => req(`/api/clients/${clientId}/performance`).then((r) => r.data),
  metrics: (clientId) => req(`/api/clients/${clientId}/metrics`).then((r) => r.data),
  attribution: (clientId) => req(`/api/clients/${clientId}/attribution`).then((r) => r.data),
  tradeAnalytics: (clientId) => req(`/api/clients/${clientId}/trade-analytics`).then((r) => r.data),
  riskMonitoring: (clientId) => req(`/api/clients/${clientId}/risk-monitoring`).then((r) => r.data),
  xirr: (clientId) => req(`/api/clients/${clientId}/xirr`).then((r) => r.data),
  holdingSummary: (clientId) => req(`/api/clients/${clientId}/holding-summary`).then((r) => r.data),
  holdingSummaryNarrative: (clientId) => req(`/api/clients/${clientId}/holding-summary/narrative`).then((r) => r.data),
  dividends: (clientId) => req(`/api/clients/${clientId}/dividends`).then((r) => r.data),
  createDividend: (clientId, body) =>
    req(`/api/clients/${clientId}/dividends`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).then((r) => r.data),
  updateDividend: (clientId, divId, body) =>
    req(`/api/clients/${clientId}/dividends/${divId}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).then((r) => r.data),
  deleteDividend: (clientId, divId) =>
    req(`/api/clients/${clientId}/dividends/${divId}`, { method: 'DELETE' }).then((r) => r.data),
  dividendSuggestions: (clientId, symbol) =>
    req(`/api/clients/${clientId}/dividends/suggestions${symbol ? `?symbol=${symbol}` : ''}`).then((r) => r.data),
  trades: (clientId, { tag } = {}) =>
    req(`/api/clients/${clientId}/trades${tag ? `?tag=${tag}` : ''}`).then((r) => r),
  tradeSpan: (clientId) => req(`/api/clients/${clientId}/trades?limit=0`).then((r) => r.meta),
  tags: (clientId) => req(`/api/clients/${clientId}/tags`).then((r) => r.data),
  createTag: (clientId, body) =>
    req(`/api/clients/${clientId}/tags`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).then((r) => r.data),
  deleteTag: (clientId, tagId) =>
    req(`/api/clients/${clientId}/tags/${tagId}`, { method: 'DELETE' }).then((r) => r.data),
  setTradeTags: (clientId, fingerprint, tagIds) =>
    req(`/api/clients/${clientId}/trades/${fingerprint}/tags`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tag_ids: tagIds }),
    }).then((r) => r.data),
  setTradeNote: (clientId, fingerprint, note) =>
    req(`/api/clients/${clientId}/trades/${fingerprint}/note`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ note }),
    }).then((r) => r.data),
  stock: (clientId, symbol) => req(`/api/clients/${clientId}/stocks/${symbol}`).then((r) => r.data),
  stockThesis: (clientId, symbol) => req(`/api/clients/${clientId}/stocks/${symbol}/thesis`).then((r) => r.data).catch(() => ({})),
  saveStockThesis: (clientId, symbol, thesis) =>
    req(`/api/clients/${clientId}/stocks/${symbol}/thesis`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(thesis),
    }).then((r) => r.data),
  thesisAlerts: (clientId) => req(`/api/clients/${clientId}/thesis-alerts`).then((r) => r.data).catch(() => []),
  // opening/adjustment trades for shares not in the tradebook (IPO/bonus/pre-window)
  manualTrades: (clientId) => req(`/api/clients/${clientId}/manual-trades`).then((r) => r.data),
  addManualTrade: (clientId, body) =>
    req(`/api/clients/${clientId}/manual-trades`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).then((r) => r.data),
  deleteManualTrade: (clientId, fingerprint) =>
    req(`/api/clients/${clientId}/manual-trades/${fingerprint}`, { method: 'DELETE' }).then((r) => r.data),
  playbook: (clientId, { sort = 'sell_date', order = 'desc', symbol, page = 1, pageSize = 10 } = {}) =>
    req(
      `/api/clients/${clientId}/playbook?sort=${sort}&order=${order}&page=${page}&page_size=${pageSize}${symbol ? `&symbol=${symbol}` : ''}`
    ).then((r) => r),
  // Direct download URL for the multi-sheet .xlsx export (no auth header needed).
  downloadPlaybook: (clientId) => downloadFile(`/api/clients/${clientId}/playbook/export`, 'playbook.xlsx'),
  downloadTradebook: (clientId) => downloadFile(`/api/clients/${clientId}/tradebook/export`, 'tradebook.xlsx'),
  playbookByStock: (clientId, { minDays, maxDays, intraday } = {}) => {
    const p = new URLSearchParams()
    if (minDays != null) p.set('min_days', minDays)
    if (maxDays != null) p.set('max_days', maxDays)
    if (intraday) p.set('intraday', 'true')
    const qs = p.toString()
    return req(`/api/clients/${clientId}/playbook/by-stock${qs ? `?${qs}` : ''}`).then((r) => r.data)
  },
  pnlCalendar: (clientId) => req(`/api/clients/${clientId}/pnl-calendar`).then((r) => r.data),
  // corporate actions — splits/bonus/demerger/buyback/dividends from NSE
  corpActions: (symbol) => req(`/api/corporate-actions?symbol=${symbol}`).then((r) => r.data),
  clientCorpActions: (clientId) => req(`/api/clients/${clientId}/corporate-actions`).then((r) => r.data),
  clientCorpActionsRefresh: (clientId) =>
    req(`/api/clients/${clientId}/corporate-actions/refresh`, { method: 'POST' }).then((r) => r.data),
  corpActionsCoverage: () => req('/api/corporate-actions/coverage').then((r) => r.data),
  corpActionsRefresh: () => req('/api/corporate-actions/refresh', { method: 'POST' }).then((r) => r.data),
  corpActionsRefreshAll: () => req('/api/corporate-actions/refresh-all', { method: 'POST' }).then((r) => r.data),
  // Kite broker integration (trades + account data)
  kiteAuthenticate: (clientId, credentials) =>
    req(`/api/clients/${clientId}/broker/kite/authenticate`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(credentials),
    }).then((r) => r.data),
  kiteSyncTrades: (clientId) =>
    req(`/api/clients/${clientId}/broker/kite/sync`, { method: 'POST' }).then((r) => r.data),
  kiteStatus: (clientId) =>
    req(`/api/clients/${clientId}/broker/kite/status`).then((r) => r.data),
  // Multi-account Kite management
  kiteListAccounts: (clientId) =>
    req(`/api/clients/${clientId}/broker/kite/accounts`).then((r) => r.data),
  kiteAddAccount: (clientId, credentials) =>
    req(`/api/clients/${clientId}/broker/kite/accounts`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(credentials),
    }).then((r) => r.data),
  kiteDeleteAccount: (clientId, accountId) =>
    req(`/api/clients/${clientId}/broker/kite/accounts/${accountId}`, { method: 'DELETE' }).then((r) => r.data),
  kiteSelectAccount: (clientId, accountId) =>
    req(`/api/clients/${clientId}/broker/kite/accounts/${accountId}/select`, { method: 'PUT' }).then((r) => r.data),
  kiteSyncAccount: (clientId, accountId) =>
    req(`/api/clients/${clientId}/broker/kite/accounts/${accountId}/sync`, { method: 'POST' }).then((r) => r.data),
  // Portfolio viewer - manual sync
  portfolioSync: (clientId) =>
    req(`/api/clients/${clientId}/sync-portfolio`, { method: 'POST' }).then((r) => r.data),
  // Swing-trade screener (standalone /screener page)
  screener: () => req('/api/screener').then((r) => r.data),
  stockNews: (ticker) => req(`/api/screener/news/${ticker}`).then((r) => r.data),
}

// Human label + tone for a corporate-action type (shared by drawer/feed/badges).
export const CA_TYPES = {
  SPLIT: { label: 'Split', tone: 'ca-split' },
  BONUS: { label: 'Bonus', tone: 'ca-bonus' },
  DEMERGER: { label: 'Demerger', tone: 'ca-demerger' },
  MERGER: { label: 'Merger', tone: 'ca-demerger' },
  BUYBACK: { label: 'Buyback', tone: 'ca-buyback' },
  DELISTING: { label: 'Delisting', tone: 'ca-buyback' },
  RIGHTS: { label: 'Rights', tone: 'ca-rights' },
  DIVIDEND: { label: 'Dividend', tone: 'ca-dividend' },
}

// ── formatting helpers ──────────────────────────────────────────────
export const inr = (n) => {
  if (n === null || n === undefined) return '—'
  const abs = Math.abs(n)
  if (abs >= 1e7) return `₹${(n / 1e7).toFixed(2)}Cr`
  if (abs >= 1e5) return `₹${(n / 1e5).toFixed(2)}L`
  if (abs >= 1e3) return `₹${(n / 1e3).toFixed(1)}K`
  return `₹${Number(n).toFixed(0)}`
}
export const inrFull = (n) =>
  n === null || n === undefined ? '—' : '₹' + Number(n).toLocaleString('en-IN', { maximumFractionDigits: 0 })
export const pct = (n) => (n === null || n === undefined ? '—' : `${n > 0 ? '+' : ''}${Number(n).toFixed(2)}%`)
// plain percentage with no +/- sign — for weights/shares, not gains
export const pctPlain = (n) => (n === null || n === undefined ? '—' : `${Number(n).toFixed(2)}%`)

// compact INR for heatmap cells (abbreviated, single digit precision)
// +38k, -2.8k, etc. Used in calendar cells where space is tight
export const inrCompact = (n) => {
  if (n === null || n === undefined) return '—'
  const abs = Math.abs(n)
  const sign = n > 0 ? '+' : n < 0 ? '−' : ''
  if (abs >= 1e7) return `${sign}${(abs / 1e7).toFixed(1)}Cr`
  if (abs >= 1e5) return `${sign}${(abs / 1e5).toFixed(1)}L`
  if (abs >= 1e3) return `${sign}${(abs / 1e3).toFixed(0)}k`
  return `${sign}${Math.round(abs)}`
}

// Heat colour for P&L calendar: maps realised P&L to a 9-step diverging scale
// Shades: 4 red (loss) + 1 neutral (flat/none) + 4 green (profit)
// Intensity based on magnitude relative to the period's p90 (avoids outlier flatness)
export const heatColor = (pnl, p90 = 10000) => {
  if (pnl === null || pnl === undefined || pnl === 0) return 'var(--paper)' // flat/no trade
  const intensity = Math.min(1, Math.abs(pnl) / p90)
  if (pnl > 0) {
    // green scale: g1 (lightest) -> g4 (darkest)
    if (intensity < 0.25) return 'var(--g1)'
    if (intensity < 0.5) return 'var(--g2)'
    if (intensity < 0.75) return 'var(--g3)'
    return 'var(--g4)'
  } else {
    // red scale: l1 (lightest) -> l4 (darkest)
    if (intensity < 0.25) return 'var(--l1)'
    if (intensity < 0.5) return 'var(--l2)'
    if (intensity < 0.75) return 'var(--l3)'
    return 'var(--l4)'
  }
}
