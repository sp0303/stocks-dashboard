import { useEffect, useRef, useState } from 'react'
import { api } from '../api.js'

// Sarey: live voice chat on the Gemini Live API. Our server mints a one-use token with the
// prompt and tools locked; the browser streams the mic (16 kHz PCM) to Google and plays the
// 24 kHz PCM reply. When Sarey needs a figure it calls a tool, which we run through our own
// authenticated endpoint (the same tools as the text chat), so every spoken number is the
// dashboard's number. Transcripts stream into the chat as messages; note drafts arrive as cards.
//
// onEvent({type: 'user'|'sarey', text}) | ({type: 'tool', name, proposals}) | ({type: 'turn'})
export const sareySupported = typeof window !== 'undefined' && !!(window.AudioContext && navigator.mediaDevices?.getUserMedia && window.WebSocket)

const IN_RATE = 16000
const OUT_RATE = 24000

function toBase64(bytes) {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

// Float32 at the device rate -> 16-bit PCM at 16 kHz (block averaging; fine for speech).
function downsample(f32, rate) {
  const ratio = rate / IN_RATE
  const n = Math.floor(f32.length / ratio)
  const out = new Int16Array(n)
  for (let i = 0; i < n; i++) {
    const a = Math.floor(i * ratio), b = Math.min(f32.length, Math.floor((i + 1) * ratio))
    let sum = 0
    for (let j = a; j < b; j++) sum += f32[j]
    const v = Math.max(-1, Math.min(1, sum / Math.max(1, b - a)))
    out[i] = v < 0 ? v * 0x8000 : v * 0x7fff
  }
  return out
}

export function useSarey(base, onEvent) {
  const [status, setStatus] = useState('idle') // idle | connecting | listening | speaking
  const [error, setError] = useState(null)
  const [left, setLeft] = useState(null) // seconds of today's voice allowance left in this session
  const r = useRef({})
  const emit = useRef(onEvent)
  emit.current = onEvent

  function stopPlayback() {
    const s = r.current
    for (const src of s.playing || []) { try { src.stop() } catch { /* already stopped */ } }
    s.playing = new Set()
    s.nextTime = 0
  }

  function cleanup() {
    const s = r.current
    stopPlayback()
    try { s.proc?.disconnect(); s.src?.disconnect() } catch { /* ignore */ }
    s.stream?.getTracks().forEach((t) => t.stop())
    try { s.inCtx?.close(); s.outCtx?.close() } catch { /* ignore */ }
    if (s.ws && s.ws.readyState <= 1) s.ws.close(1000)
    clearInterval(s.tick); clearTimeout(s.limit)
    window.removeEventListener('pagehide', s.onHide)
    if (s.sid) api.aiLiveEnd(s.base, s.sid).catch(() => {}) // refunds the unused part of today's minutes
    r.current = {}
    setLeft(null)
  }

  useEffect(() => () => cleanup(), [])
  useEffect(() => { if (r.current.ws) { cleanup(); setStatus('idle') } }, [base])

  function play(b64) {
    const s = r.current
    if (!s.outCtx) return
    const bin = atob(b64)
    const pcm = new Int16Array(bin.length >> 1)
    for (let i = 0; i < pcm.length; i++) {
      const v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8)
      pcm[i] = v >= 0x8000 ? v - 0x10000 : v
    }
    const buf = s.outCtx.createBuffer(1, pcm.length, OUT_RATE)
    const ch = buf.getChannelData(0)
    for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 0x8000
    const src = s.outCtx.createBufferSource()
    src.buffer = buf
    src.connect(s.outCtx.destination)
    const at = Math.max(s.outCtx.currentTime + 0.02, s.nextTime || 0)
    src.start(at)
    s.nextTime = at + buf.duration
    s.playing.add(src)
    setStatus('speaking')
    src.onended = () => {
      s.playing?.delete(src)
      if (r.current === s && s.playing.size === 0) setStatus('listening')
    }
  }

  async function runTools(calls) {
    const s = r.current
    const responses = []
    for (const fc of calls) {
      let result
      try {
        const out = await api.aiLiveTool(base, fc.name, fc.args || {})
        result = out.result
        emit.current?.({ type: 'tool', name: fc.name, proposals: out.proposals || [] })
      } catch (e) {
        result = { error: e.message || 'lookup failed' }
      }
      responses.push({ id: fc.id, name: fc.name, response: { result } })
    }
    if (r.current === s && s.ws?.readyState === 1) s.ws.send(JSON.stringify({ toolResponse: { functionResponses: responses } }))
  }

  function onMessage(ev) {
    const m = JSON.parse(typeof ev.data === 'string' ? ev.data : new TextDecoder().decode(ev.data))
    const s = r.current
    if (m.setupComplete) { s.ready = true; setStatus('listening'); return }
    if (m.toolCall?.functionCalls?.length) { runTools(m.toolCall.functionCalls); return }
    if (m.goAway) { setError('Sarey session is ending; tap the mic to start again.'); return }
    const sc = m.serverContent
    if (!sc) return
    if (sc.interrupted) stopPlayback()
    if (sc.inputTranscription?.text) emit.current?.({ type: 'user', text: sc.inputTranscription.text })
    if (sc.outputTranscription?.text) emit.current?.({ type: 'sarey', text: sc.outputTranscription.text })
    for (const p of sc.modelTurn?.parts || []) if (p.inlineData?.data) play(p.inlineData.data)
    if (sc.turnComplete) emit.current?.({ type: 'turn' })
  }

  async function start() {
    if (status !== 'idle') return
    setError(null); setStatus('connecting')
    // Audio contexts are created inside the click so Safari allows playback.
    const s = { playing: new Set(), nextTime: 0 }
    r.current = s
    try {
      s.outCtx = new AudioContext()
      s.inCtx = new AudioContext()
      await Promise.all([s.outCtx.resume(), s.inCtx.resume()])
      s.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } })
      const sess = await api.aiLiveSession(base)
      if (r.current !== s) { api.aiLiveEnd(base, sess.session_id).catch(() => {}); return }
      s.sid = sess.session_id; s.base = base
      s.onHide = () => cleanup()
      window.addEventListener('pagehide', s.onHide)
      // Today's voice allowance: count down and hang up when it runs out.
      const until = Date.now() + sess.max_seconds * 1000
      setLeft(sess.max_seconds)
      s.tick = setInterval(() => setLeft(Math.max(0, Math.round((until - Date.now()) / 1000))), 1000)
      s.limit = setTimeout(() => {
        if (r.current !== s) return
        cleanup(); setStatus('idle')
        setError("That's today's Sarey voice time used up. It resets at midnight IST; text chat still works.")
      }, sess.max_seconds * 1000)
      const ws = new WebSocket(`${sess.ws_url}?access_token=${encodeURIComponent(sess.token)}`)
      ws.binaryType = 'arraybuffer'
      s.ws = ws
      ws.onopen = () => ws.send(JSON.stringify({ setup: {} }))
      ws.onmessage = onMessage
      ws.onclose = (e) => {
        if (r.current !== s) return
        if (e.code !== 1000) setError(e.reason ? `Sarey stopped: ${e.reason}` : 'Sarey disconnected.')
        cleanup(); setStatus('idle')
      }
      s.src = s.inCtx.createMediaStreamSource(s.stream)
      s.proc = s.inCtx.createScriptProcessor(4096, 1, 1)
      const rate = s.inCtx.sampleRate
      s.proc.onaudioprocess = (e) => {
        if (!s.ready || ws.readyState !== 1) return
        const pcm = downsample(e.inputBuffer.getChannelData(0), rate)
        ws.send(JSON.stringify({ realtimeInput: { audio: { data: toBase64(new Uint8Array(pcm.buffer)), mimeType: `audio/pcm;rate=${IN_RATE}` } } }))
      }
      s.src.connect(s.proc)
      s.proc.connect(s.inCtx.destination) // the processor only runs while connected; it outputs silence
    } catch (e) {
      const denied = e?.name === 'NotAllowedError'
      setError(denied ? 'Microphone access was blocked. Allow it in the browser to talk to Sarey.'
        : e?.name === 'NotFoundError' ? 'No microphone found on this device.'
        : e?.status === 429 ? (e.message || 'Daily AI limit reached.') : (e?.message || 'Could not start Sarey.'))
      cleanup(); setStatus('idle')
    }
  }

  function stop() { cleanup(); setStatus('idle') }

  return { status, error, left, start, stop, active: status !== 'idle' }
}
