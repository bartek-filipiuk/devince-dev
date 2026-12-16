'use client'

import { useLayoutEffect, useRef } from 'react'

/**
 * The lesson sidebar is a <details> rendered closed, so on phones the lesson text
 * comes first and the stage list opens on tap. On wide screens the sidebar is a
 * permanent rail: open it after mount and whenever the window grows past the
 * phone breakpoint (CSS already shows it where ::details-content is supported).
 */
export function SidebarAutoOpen() {
  const ref = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const details = ref.current?.closest('details')
    if (!details) return
    const wide = window.matchMedia('not (max-width: 900px)')
    const sync = () => {
      if (wide.matches) details.open = true
    }
    sync()
    wide.addEventListener('change', sync)
    return () => wide.removeEventListener('change', sync)
  }, [])
  return <span ref={ref} hidden />
}
