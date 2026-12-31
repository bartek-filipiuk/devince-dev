import Link from 'next/link'
import type { Lesson, Program } from '@/payload-types'
import { t, tCount, type Locale } from '@/i18n'
import { getLocalizedPath } from '@/utilities/getLocale'
import { lessonsOutsidePhases, progressFor } from '@/utilities/courseProgress'

type Phase = NonNullable<Program['phases']>[number]

/**
 * „Program" — one `.phase-block` per `program.phases`, each with a head
 * (phase letter chip, „Faza {id} · {name}", hint, etapy count) and the
 * lessons whose `phaseId` matches, sorted by `nr`. Each lesson is a `.srow`
 * link to its learn URL with hard-gate / hybrid / decision badges and a time
 * range. Faithful to the handoff `#curriculum` / `.phase-block` / `.srow`.
 */
/** A video lesson is watched, not read. */
const timeUnitKey = (l: Lesson) => (l.type === 'video' ? 'courses.lesson.videoMin' : 'courses.lesson.readMin')

const lessonTime = (l: Lesson, unit: string) =>
  l.estTimeMin?.max ? `~${l.estTimeMin.max} ${unit}` : null

export function Curriculum({
  slug,
  phases,
  lessons,
  locale,
  enrolled,
  byPhase,
  totalTimeMax,
}: {
  slug: string
  phases: Phase[]
  lessons: Lesson[]
  locale: Locale
  enrolled: boolean
  byPhase?: Map<string, { done: number; total: number }>
  totalTimeMax?: number
}) {
  // No syllabus yet (e.g. a cohort course sold before content lands) → skip the
  // whole section instead of rendering a „0 faz · 0 etapów" heading.
  if (phases.length === 0 && lessons.length === 0) return null

  const renderLesson = (lesson: Lesson) => (
    <Link
      className="srow"
      // A lesson of somebody else's course only leads to a login: show how to get the course.
      href={enrolled ? getLocalizedPath(`/${slug}/learn/${lesson.slug}`, locale) : '#hero'}
      key={lesson.id}
    >
      <span className="srow__nr">{String(lesson.nr ?? 0).padStart(2, '0')}</span>
      <span className="srow__main">
        <span className="srow__name">
          {lesson.title}
          {lesson.hardGate ? (
            <span className="lk">
              <span className="icon" data-i="lock" aria-hidden="true" />
            </span>
          ) : null}
        </span>
        <span className="srow__badges">
          {lesson.hardGate ? (
            <span className="badge gate">{t(locale, 'courses.badge.gate')}</span>
          ) : null}
          {lesson.hybrid ? (
            <span className="badge hybrid">{t(locale, 'courses.badge.hybrid')}</span>
          ) : null}
          {lesson.kind === 'decision' ? (
            <span className="badge decision">{t(locale, 'courses.badge.decision')}</span>
          ) : null}
        </span>
        {lessonTime(lesson, t(locale, timeUnitKey(lesson))) ? (
          <span className="srow__time">{lessonTime(lesson, t(locale, timeUnitKey(lesson)))}</span>
        ) : null}
        {lesson.why ? <span className="srow__teaser">{lesson.why}</span> : null}
      </span>
      <span className="srow__go icon" data-i="arrow" aria-hidden="true" />
    </Link>
  )
  const outside = lessonsOutsidePhases(lessons, phases)

  return (
    <section className="block" id="curriculum-sec">
      <div className="block__head">
        <span className="eyebrow">
          <i>02</i>
          {t(locale, 'courses.syllabus.curriculumEyebrow')}
        </span>
        <h2 className="section-title">
          {/* „0 faz" says nothing — list only the non-zero counts. */}
          {phases.length > 0 ? <>{phases.length} {tCount(locale, 'courses.count.phases', phases.length)} · </> : null}
          {lessons.length} {tCount(locale, 'courses.count.stages', lessons.length)}
          {/* Under an hour, „~0 h” says nothing: count minutes instead. */}
          {totalTimeMax ? (
            totalTimeMax < 60 ? (
              <> · ~{totalTimeMax} {t(locale, 'courses.syllabus.totalTimeMinutes')}</>
            ) : (
              <> · ~{Math.round(totalTimeMax / 60)} {t(locale, 'courses.syllabus.totalTimeUnit')}</>
            )
          ) : null}
        </h2>
        {/* The hard-gate legend only means something in a course that has gates. */}
        {lessons.some((l) => l.hardGate) ? (
          <p>
            {t(locale, 'courses.syllabus.curriculumNote')}{' '}
            <span className="badge gate" style={{ verticalAlign: 'middle' }}>
              {t(locale, 'courses.badge.gate')}
            </span>
            {t(locale, 'courses.syllabus.curriculumNoteAfter')}
          </p>
        ) : null}
      </div>

      <div id="curriculum">
        {phases.map((phase) => {
          const rows = lessons
            .filter((l) => l.phaseId === phase.letter)
            .sort((a, b) => (a.nr ?? 0) - (b.nr ?? 0))

          return (
            <div className="phase-block" key={phase.letter}>
              <div className="phase-block__head">
                <div className="pl">{phase.letter}</div>
                <div className="pm">
                  <h3>
                    {t(locale, 'courses.syllabus.phase')} {phase.letter} · {phase.name}
                  </h3>
                  {phase.hint ? <p>{phase.hint}</p> : null}
                </div>
                <div className="pc">
                  <b>{rows.length}</b>{' '}
                  {tCount(locale, 'courses.count.stages', rows.length)}
                </div>
                {byPhase ? (() => {
                  const pp = byPhase.get(phase.letter ?? '') ?? { done: 0, total: rows.length }
                  const pr = progressFor(pp.total, pp.done)
                  return (
                    <div className="pc-progress">
                      <div className="progressbar__track"><div className="progressbar__fill" style={{ width: `${pr.pct}%` }} /></div>
                      <span>{pr.done}/{pr.total}</span>
                    </div>
                  )
                })() : null}
              </div>

              {rows.map(renderLesson)}
            </div>
          )
        })}
        {outside.length ? (
          <div className="phase-block">
            {phases.length ? (
              <div className="phase-block__head">
                <div className="pm">
                  <h3>{t(locale, 'courses.syllabus.otherLessons')}</h3>
                </div>
              </div>
            ) : null}
            {outside.map(renderLesson)}
          </div>
        ) : null}
      </div>
    </section>
  )
}
