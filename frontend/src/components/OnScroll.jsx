import React, { useEffect, useRef, useState } from 'react'

// Mounts its children, and so sends their requests, only once they are about to scroll into view.
// `height` reserves space until the data is in: without it the page would be short and every
// section would count as "near" at once. `seen` remembers mounted sections across a drill-down.
export function OnScroll({ id, height, seen, eager = false, children }) {
  const [show, setShow] = useState(eager || seen.has(id))
  const ref = useRef(null)
  useEffect(() => {
    if (show) { seen.add(id); return }
    const io = new IntersectionObserver(
      (entries) => { if (entries.some((e) => e.isIntersecting)) setShow(true) },
      { rootMargin: '300px 0px' },
    )
    io.observe(ref.current)
    return () => io.disconnect()
  }, [show, id, seen])
  return <div ref={ref} className="on-scroll" style={{ '--reserve': `${height}px` }}>{show ? children : null}</div>
}

// Scrolls to a section and keeps it in place while the sections above it load and change height.
// Stops as soon as the reader scrolls themselves, or after 8 seconds (one last correction).
let stopFollowing = null
export function jumpTo(el) {
  if (stopFollowing) stopFollowing()
  const go = () => el.scrollIntoView({ behavior: 'smooth', block: 'start' })
  const ro = new ResizeObserver(go)
  const events = ['wheel', 'touchstart', 'pointerdown', 'keydown']
  const stop = () => {
    ro.disconnect(); clearTimeout(timer)
    events.forEach((n) => window.removeEventListener(n, stop))
    stopFollowing = null
  }
  const timer = setTimeout(() => { stop(); go() }, 8000)
  events.forEach((n) => window.addEventListener(n, stop, { passive: true }))
  stopFollowing = stop
  go()
  ro.observe(el.parentElement)
}
