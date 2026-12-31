import { getPayload } from 'payload'
import configPromise from '@payload-config'
import { headers } from 'next/headers'
import { redirect } from 'next/navigation'
import Link from 'next/link'

import { getLocale } from '@/utilities/getLocale.server'
import { getLocalizedPath } from '@/utilities/getLocale'
import { t } from '@/i18n'
import { LogoutButton } from './LogoutButton'
import { getCompletedLessonIds, progressFor, firstIncompleteLesson, courseStatus } from '@/utilities/courseProgress'
import type { Lesson } from '@/payload-types'

/**
 * Course-themed account page for courses.devince.dev. Behaviour mirrors the
 * main-site `(frontend)/account` page (Payload native auth, redirect to login
 * when signed-out), restyled with the course design system.
 *
 * Lists the signed-in user's purchased courses, each linking to its syllabus
 * at `/${slug}` (host-rewrite). Works for `customer`-role users — Payload login
 * does not require admin-panel access.
 */
export const dynamic = 'force-dynamic'

export default async function CoursesAccountPage() {
  const locale = await getLocale()
  const payload = await getPayload({ config: configPromise })
  const { user } = await payload.auth({ headers: await headers() })
  if (!user) {
    redirect(
      `${getLocalizedPath('/login', locale)}?next=${encodeURIComponent(
        getLocalizedPath('/account', locale),
      )}`,
    )
  }

  const purchasedIds = (user.purchases ?? []).map((p: any) => (typeof p === 'object' ? p.id : p))

  // Also include any course an ADMIN has progress on: they open courses without
  // buying them. A customer's progress in a refunded course would lead to a closed door.
  const progRes = await payload.find({
    collection: 'lesson-progress',
    where: { user: { equals: user.id } },
    limit: 0,
    overrideAccess: true,
    depth: 0,
  })
  const progressProgramIds = (user.roles?.includes('admin') ? progRes.docs : [])
    .map((r: any) => (typeof r.program === 'object' && r.program ? r.program.id : r.program))
    .filter((x: unknown): x is number => typeof x === 'number')

  const unionIds = Array.from(new Set<number>([...purchasedIds, ...progressProgramIds]))
  const programs = unionIds.length
    ? (
        await payload.find({
          collection: 'program',
          where: { id: { in: unionIds } },
          limit: unionIds.length,
          overrideAccess: true,
          depth: 0,
          locale,
        })
      ).docs
    : []

  const progressByProgram = new Map<number, { pct: number; done: number; total: number; resumeSlug: string | null }>()
  for (const p of programs as any[]) {
    const lessonsRes = await payload.find({
      collection: 'lessons',
      where: { program: { equals: p.id } },
      sort: 'nr',
      limit: 1000,
      overrideAccess: true,
      depth: 0,
      locale,
    })
    const ls = lessonsRes.docs as Lesson[]
    const completed = await getCompletedLessonIds(payload, user.id, p.id)
    const pr = progressFor(ls.length, completed.size)
    const fi = firstIncompleteLesson(ls, completed)
    progressByProgram.set(p.id, { ...pr, resumeSlug: fi?.slug ?? ls[0]?.slug ?? null })
  }

  const statusRank = (id: number): number => {
    const pr = progressByProgram.get(id)
    if (!pr) return 2
    const s = courseStatus(pr.done, pr.total)
    return s === 'in-progress' ? 0 : s === 'completed' ? 1 : 2
  }
  ;(programs as any[]).sort((a, b) => statusRank(a.id) - statusRank(b.id))

  return (
    <section className="shell auth-shell">
      <header className="auth-account-head">
        <div>
          <span className="eyebrow">
            <i>{t(locale, 'courses.auth.eyebrow')}</i>
          </span>
          <h1 className="section-title">{t(locale, 'courses.auth.accountTitle')}</h1>
        </div>
        <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center' }}>
          <Link className="btn btn--ghost" href={getLocalizedPath('/account/agent', locale)}>
            Agent (MCP)
          </Link>
          <LogoutButton locale={locale} />
        </div>
      </header>

      {programs.length === 0 ? (
        <p className="store-empty">{t(locale, 'courses.auth.empty')}</p>
      ) : (
        <div className="auth-course-grid">
          {programs.map((p: any) => {
            const isCohort = p.deliveryMode === 'cohort'
            const progress = progressByProgram.get(p.id)
            // Straight to the next lesson; a finished course, or one without lessons yet, opens its page.
            const next = progress && progress.done < progress.total ? progress.resumeSlug : null
            return (
            <Link
              key={p.id}
              href={getLocalizedPath(isCohort ? `/${p.slug}/dzisiaj` : next ? `/${p.slug}/learn/${next}` : `/${p.slug}`, locale)}
              className="course-card auth-course-card"
            >
              <span className="eyebrow">
                <i>{t(locale, 'courses.auth.courseEyebrow')}</i>
              </span>
              <h2 className="course-card__title">{p.title}</h2>
              {(() => {
                const pr = progress
                if (!pr?.total) return null
                return (
                  <div className="progressbar auth-progress" aria-label={t(locale, 'courses.progress.label')}>
                    <div className="progressbar__track"><div className="progressbar__fill" style={{ width: `${pr.pct}%` }} /></div>
                    <span className="progressbar__txt">{pr.done}/{pr.total} {t(locale, 'courses.progress.unit')}</span>
                  </div>
                )
              })()}
              <span className="auth-course-cta">
                {isCohort
                  ? 'Dzisiaj'
                  : t(locale, !next ? 'courses.auth.openSyllabus' : progress?.done ? 'courses.auth.resume' : 'courses.auth.notStarted')}
                <i className="icon" data-i="arrow" aria-hidden="true" />
              </span>
            </Link>
            )
          })}
        </div>
      )}
    </section>
  )
}
