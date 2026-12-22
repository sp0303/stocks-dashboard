import React, { useRef, useState } from 'react'
import { api } from '../api.js'
import { DownloadButton, ErrorBox, Loading, useAsync } from './common.jsx'
import './TradebookUpload.css'

const BROKERS = [
  { name: 'Zerodha', hue: '#e2574c' },
  { name: 'Upstox', hue: '#7c4dbd' },
  { name: 'Groww', hue: '#0fa37f' },
  { name: 'Axis', hue: '#b0285a' },
]

const RECENT = 4 // files listed before "Show all"

const n = (x) => Number(x || 0).toLocaleString('en-IN')
const plural = (x, one, many = `${one}s`) => `${n(x)} ${Number(x) === 1 ? one : many}`
const day = (s) => (s ? new Date(s).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '—')
const dayTime = (s) => (s ? new Date(s).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—')

function Icon({ d, size = 20 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>
  )
}
const UP_ARROW = 'M12 16V4M7 9l5-5 5 5M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3'
const SHEET = 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5M8.5 13h7M8.5 17h7M12 13v4'

function Tile({ hue, label, value, note, warn }) {
  return (
    <div className="tb-tile" style={{ '--hue': hue }}>
      <div className="tb-tile-label">{label}</div>
      <div className="tb-tile-value">{value}</div>
      {note && <div className={`tb-tile-note${warn ? ' warn' : ''}`}>{note}</div>}
    </div>
  )
}

// Every tradebook uploaded for this client, newest first, with a delete per upload.
// Deleting removes only the trades that upload brought in; uploads from before trades
// were linked to their upload (trade_count null) can only have their record removed.
function UploadHistory({ client, reload, onChanged }) {
  const u = useAsync(() => api.uploads(client.id), [client.id, reload])
  const [busyId, setBusyId] = useState(null)
  const [err, setErr] = useState(null)
  const [showDeleted, setShowDeleted] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const all = u.data || []
  const live = all.filter((x) => x.status !== 'DELETED')
  const listed = showDeleted ? all : live
  const rows = showAll ? listed : listed.slice(0, RECENT)
  const deletedCount = all.length - live.length

  async function remove(x) {
    const legacy = x.trade_count == null
    const text = legacy
      ? `Delete the record of "${x.file_name}"?\n\nThis upload is from before trades were linked to their file, so its trades cannot be told apart from other uploads. Only the record is removed; the trades stay.`
      : `Delete "${x.file_name}" and the ${x.trade_count} trade(s) it brought in?\n\nManual trades and trades from other uploads are not touched. This cannot be undone; re-upload the file to bring them back.`
    if (!window.confirm(text)) return
    setBusyId(x.id); setErr(null)
    try {
      await api.deleteUpload(client.id, x.id)
      onChanged()
    } catch (e) {
      setErr(e.message)
    } finally {
      setBusyId(null)
    }
  }

  if (u.loading && !u.data) return <Loading what="uploads" />
  if (u.error) return <ErrorBox error={u.error} />
  return (
    <div className="tb-history">
      <div className="tb-history-head">
        <h3>Uploaded files</h3>
        {live.length > 0 && <span className="tb-count">{live.length}</span>}
        {deletedCount > 0 && (
          <label>
            <input type="checkbox" checked={showDeleted} onChange={(e) => setShowDeleted(e.target.checked)} /> Show {deletedCount} deleted
          </label>
        )}
      </div>
      {!rows.length ? <div className="tb-none">No files yet. Your uploads will be listed here.</div> : (
        <ul className="tb-files">
          {rows.map((x) => {
            const deleted = x.status === 'DELETED'
            return (
              <li key={x.id} className={deleted ? 'deleted' : ''}>
                <span className="tb-file-icon"><Icon d={SHEET} /></span>
                <div className="tb-file-main">
                  <div className="tb-file-name" title={x.file_name}>{x.file_name}<span className="tb-ver">v{x.version}</span></div>
                  <div className="tb-file-meta">
                    {deleted ? `Deleted ${dayTime(x.deleted_at)}` : `Uploaded ${dayTime(x.uploaded_at)}`}
                    {x.date_from && x.date_to && <> · trades from {day(x.date_from)} to {day(x.date_to)}</>}
                  </div>
                </div>
                <div className="tb-pills">
                  <span className="tb-pill" style={{ '--hue': '#12936b' }}>{n(x.imported_count)} added</span>
                  {x.duplicate_count > 0 && <span className="tb-pill" style={{ '--hue': '#c98a12' }}>{n(x.duplicate_count)} already there</span>}
                  {!deleted && (x.trade_count == null
                    ? <span className="tb-pill" style={{ '--hue': '#7a8580' }} title="Older upload: trades not linked to this file">not linked</span>
                    : x.trade_count !== x.imported_count && <span className="tb-pill" style={{ '--hue': '#2f6fb7' }} title="Trades from this file now in the portfolio">{n(x.trade_count)} in portfolio</span>)}
                </div>
                {!deleted && !client.managed && (
                  <button type="button" className="tb-delete" disabled={busyId === x.id} onClick={() => remove(x)} aria-label={`Delete ${x.file_name}`}>
                    {busyId === x.id ? 'Deleting…' : 'Delete'}
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {listed.length > RECENT && (
        <button type="button" className="tb-more" onClick={() => setShowAll(!showAll)}>
          {showAll ? 'Show fewer' : `Show all ${listed.length} files`}
        </button>
      )}
      {err && <div className="tb-msg bad" role="alert">{err}</div>}
    </div>
  )
}

export default function TradebookUpload({ client, span, onDone }) {
  const inputRef = useRef(null)
  const depth = useRef(0) // dragenter/leave also fire for the children, so count them
  const [over, setOver] = useState(false)
  const [msg, setMsg] = useState(null)
  const [busy, setBusy] = useState(null) // name of the file being read
  const [hist, setHist] = useState(0)

  async function upload(file) {
    if (!file || busy) return
    if (!/\.xlsx$/i.test(file.name)) {
      setMsg({ kind: 'bad', text: `"${file.name}" is not an Excel .xlsx file. Download the tradebook from your broker as Excel and try again.` })
      return
    }
    setBusy(file.name); setMsg(null)
    try {
      let r
      try {
        r = await api.uploadTradebook(client.id, file)
      } catch (e) {
        // 409 = this exact file was uploaded before. Let the user re-import it on purpose;
        // trades already stored are still skipped by fingerprint, only missing ones are added.
        if (e.status !== 409 || !window.confirm(
          'This exact file was already uploaded.\n\n' +
          'Upload it again anyway? Trades already stored are skipped; only missing ones are added.'
        )) throw e
        r = await api.uploadTradebook(client.id, file, { force: true })
      }
      const s = r.summary
      const extra = [
        s.duplicates > 0 && `${n(s.duplicates)} already there, skipped`,
        s.errors > 0 && `${plural(s.errors, 'row')} could not be read`,
      ].filter(Boolean).join(' · ')
      setMsg({
        kind: s.errors > 0 ? 'warn' : 'good',
        text: s.imported > 0 ? `${plural(s.imported, 'trade')} added from ${file.name}` : `No new trades in ${file.name}`,
        extra,
      })
      setHist((x) => x + 1)
      onDone()
    } catch (e) {
      setMsg({ kind: 'bad', text: e.status >= 500 ? 'Something went wrong reading this file. Check that it opens in Excel, then try again.' : e.message })
    } finally {
      setBusy(null)
      if (inputRef.current) inputRef.current.value = ''
    }
  }

  function drop(e) {
    e.preventDefault()
    depth.current = 0; setOver(false)
    if (busy) return
    const files = e.dataTransfer.files
    if (files.length > 1) setMsg({ kind: 'bad', text: 'Please add one file at a time.' })
    else upload(files[0])
  }

  const t = span.data?.total > 0 ? span.data : null
  const age = t?.last_date ? Math.floor((Date.now() - new Date(t.last_date)) / 86400000) : null
  const own = client.managed != null

  return (
    <div className="tb-card">
      <div className="tb-band">
        <div>
          <h3>{own ? 'Add your trades' : `Add trades for ${client.name}`}</h3>
          <p>Upload the equity tradebook from the broker. Everything on this page is worked out from it.</p>
        </div>
        {t && <DownloadButton
          className="tb-download"
          label="Download tradebook"
          title="Every stored trade for this client — including same-day and manually added ones — as an Excel file in the broker's own tradebook layout. It can be uploaded again without creating duplicates."
          onDownload={() => api.downloadTradebook(client.id)}
          onError={(text) => setMsg({ kind: 'bad', text })}
        />}
      </div>

      <div className="tb-body">
        <div className={`tb-grid${t ? '' : ' solo'}`}>
          <label
            className={`tb-drop${over ? ' over' : ''}${busy ? ' busy' : ''}`}
            onDragEnter={(e) => { e.preventDefault(); depth.current += 1; setOver(true) }}
            onDragOver={(e) => e.preventDefault()}
            onDragLeave={() => { depth.current -= 1; if (depth.current <= 0) { depth.current = 0; setOver(false) } }}
            onDrop={drop}
          >
            <input ref={inputRef} type="file" accept=".xlsx" aria-label="Choose a tradebook file" disabled={!!busy}
              onChange={(e) => upload(e.target.files[0])} />
            <span className="tb-drop-icon"><Icon d={UP_ARROW} size={26} /></span>
            {busy ? (
              <>
                <span className="tb-drop-title">Reading {busy}…</span>
                <span className="tb-progress" role="progressbar" aria-label="Uploading" />
              </>
            ) : (
              <>
                <span className="tb-drop-title">{over ? 'Drop it here' : 'Drop the tradebook here'}</span>
                <span className="tb-choose">Choose file</span>
                <span className="tb-drop-hint">Excel (.xlsx). Trades already stored are never added twice.</span>
              </>
            )}
          </label>

          {t && (
            <div className="tb-tiles">
              <Tile hue="#12936b" label="Trades stored" value={n(t.total)} />
              <Tile hue="#2f6fb7" label="First trade" value={day(t.first_date)} />
              <Tile hue="#d08a1d" label="Latest trade" value={day(t.last_date)}
                note={age > 0 ? `${plural(age, 'day')} ago${age > 30 ? ' — time for a newer file?' : ''}` : null} warn={age > 30} />
            </div>
          )}
        </div>

        {msg && (
          <div className={`tb-msg ${msg.kind}`} role={msg.kind === 'bad' ? 'alert' : 'status'}>
            <strong>{msg.text}</strong>{msg.extra && <span>{msg.extra}</span>}
          </div>
        )}

        <div className="tb-brokers">
          <span>Works with</span>
          {BROKERS.map((b) => <span key={b.name} className="tb-broker" style={{ '--hue': b.hue }}>{b.name}</span>)}
        </div>

        <UploadHistory client={client} reload={hist} onChanged={() => { setHist((x) => x + 1); onDone() }} />
      </div>
    </div>
  )
}
