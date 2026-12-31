'use client'
import { useState } from 'react'
import { useRouter } from 'next/navigation'

export function MarkCompleteButton({ lessonId, initialDone, nextHref, loginHref, labels }: {
  lessonId: number
  initialDone: boolean
  nextHref: string | null
  /** Where an ended session goes; it leads back to this lesson. */
  loginHref: string
  labels: { complete: string; completeLast: string; completed: string; undo: string; error: string }
}) {
  const [done, setDone] = useState(initialDone)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const router = useRouter()

  async function post(completed: boolean): Promise<boolean> {
    setBusy(true)
    setFailed(false)
    try {
      const res = await fetch('/api/courses/progress', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ lessonId, completed }),
      })
      if (res.status === 401) window.location.assign(loginHref)
      else if (!res.ok) setFailed(true)
      return res.ok
    } catch {
      setFailed(true)
      return false
    } finally {
      setBusy(false)
    }
  }

  const error = failed ? (
    <p className="markdone__error" role="alert">
      {labels.error}
    </p>
  ) : null

  if (done) {
    return (
      <div className="markdone is-done">
        <span className="markdone__state">✓ {labels.completed}</span>
        <button
          type="button"
          className="markdone__undo"
          disabled={busy}
          onClick={async () => {
            if (await post(false)) setDone(false)
          }}
        >
          {labels.undo}
        </button>
        {nextHref ? (
          <button type="button" className="btn btn--ghost" onClick={() => router.push(nextHref)}>
            →
          </button>
        ) : null}
        {error}
      </div>
    )
  }

  return (
    <>
    <button
      type="button"
      className="btn btn--primary btn--lg markdone__cta"
      disabled={busy}
      onClick={async () => {
        if (await post(true)) {
          setDone(true)
          if (nextHref) router.push(nextHref)
          // The last lesson stays open: its side list and progress come from the server.
          else router.refresh()
        }
      }}
    >
      <span className="icon" data-i="check" aria-hidden="true" />
      <span>{nextHref ? labels.complete : labels.completeLast}</span>
    </button>
    {error}
    </>
  )
}
