import Link from 'next/link'
import type { Program } from '@/payload-types'
import { t, tCount, type Locale } from '@/i18n'
import { getLocalizedPath } from '@/utilities/getLocale'
import { formatPrice } from '@/utilities/formatPrice'
import { CourseCheckoutButton } from './CourseCheckoutButton'
import { CourseLeadMagnet } from './CourseLeadMagnet'
import { isProgramPurchasable } from '@/utilities/programPurchasable'
import { checkoutBuyKey, checkoutConsentKey, checkoutConsentLinks } from '../_lib/consentKey'

type Meta = {
  phases: number
  stages: number
  hardGates: number
  timeMin: number
  timeMax: number
}

type Phase = NonNullable<Program['phases']>[number]

/**
 * Syllabus hero — variant A „spine" only (handoff Sylabus.html `.hero-a`).
 * Editorial split: eyebrow + headline + lead + meta chips + CTAs on the left,
 * a `.spine-card` aside listing the course phases on the right. The A/B
 * switcher and variant B from the handoff are intentionally dropped.
 */
export function SyllabusHero({
  program,
  meta,
  phases,
  stageCounts,
  firstLessonSlug,
  enrolled,
  locale,
  resumeSlug,
  started,
  allDone,
  loginHref,
}: {
  program: Program
  meta: Meta
  phases: Phase[]
  /** phaseId → number of lessons (etapy) in that phase */
  stageCounts: Map<string, number>
  firstLessonSlug: string | null
  enrolled: boolean
  locale: Locale
  resumeSlug?: string | null
  /** At least one lesson is done. */
  started?: boolean
  allDone?: boolean
  /** Only for a visitor who is not logged in: an owner must not take the price for theirs. */
  loginHref?: string
}) {
  const headline = program.heroHeadline || program.title
  const startHref = getLocalizedPath(
    firstLessonSlug ? `/${program.slug}/learn/${firstLessonSlug}` : `/${program.slug}`,
    locale,
  )
  // Lead magnet (free-for-email): not enrolled → email capture form (takes
  // precedence over the paid path).
  const leadMagnet = program.accessMode === 'lead-magnet' && !enrolled
  // Paid + not enrolled + purchasable → show the consent checkout CTA.
  const paidLocked =
    !leadMagnet &&
    !enrolled &&
    isProgramPurchasable(program)
  // Closed edition, visitor did not buy it: say so instead of the fallback
  // "start" link, which would only lead a non-buyer into the paywall.
  const salesClosed = !leadMagnet && !enrolled && program.pricing === 'paid' && !!program.salesClosed

  // Zero-value chips carry no information (a cohort course pre-syllabus would
  // show „0 faz · 0 etapów · 0 hard-gate") — render only what exists.
  const chips: Array<{ value: string; label: string; gate?: boolean }> = [
    { value: `${meta.phases}`, label: tCount(locale, 'courses.count.phases', meta.phases) },
    { value: `${meta.stages}`, label: tCount(locale, 'courses.count.stages', meta.stages) },
    { value: `${meta.hardGates}`, label: t(locale, 'courses.syllabus.metaGates'), gate: true },
  ].filter((c) => c.value !== '0')

  return (
    <header className="hero" id="hero" data-variant="a">
      <div className="shell">
        <div className="hero-a">
          <div>
            <span className="eyebrow">{t(locale, 'courses.syllabus.eyebrow')}</span>
            <h1>{headline}</h1>
            {program.heroDescription ? <p className="lead">{program.heroDescription}</p> : null}

            {chips.length ? (
              <div className="meta">
                {chips.map((c) => (
                  <span className={c.gate ? 'm gateflag' : 'm'} key={c.label}>
                    <b>{c.value}</b>
                    <span>{c.label}</span>
                  </span>
                ))}
              </div>
            ) : null}

            <div className="cta">
              {!enrolled &&
              !leadMagnet &&
              program.pricing === 'paid' &&
              !program.salesClosed &&
              typeof program.priceCents === 'number' ? (
                <span className="hero__price">
                  {formatPrice(program.priceCents, program.currency ?? 'pln')}
                </span>
              ) : null}
              {leadMagnet ? (
                <CourseLeadMagnet slug={program.slug} locale={locale} />
              ) : salesClosed ? (
                <p className="cta__closed">{t(locale, 'courses.syllabus.salesClosed')}</p>
              ) : paidLocked ? (
                <CourseCheckoutButton
                  slug={program.slug}
                  locale={locale}
                  label={t(locale, checkoutBuyKey(program))}
                  consentLabel={t(locale, checkoutConsentKey(program))}
                  consentLinks={checkoutConsentLinks(program, locale)}
                  processingLabel={t(locale, 'courses.checkout.processing')}
                  errorLabel={t(locale, 'courses.checkout.error')}
                  consentRequiredLabel={t(locale, 'courses.checkout.consentRequired')}
                  newsletterLabel={t(locale, 'courses.checkout.newsletter')}
                />
              ) : enrolled && !firstLessonSlug ? (
                <p className="cta__closed">{t(locale, 'courses.syllabus.lessonsSoon')}</p>
              ) : (
                <Link
                  className="btn btn--primary btn--lg"
                  href={
                    enrolled && resumeSlug
                      ? getLocalizedPath(`/${program.slug}/learn/${resumeSlug}`, locale)
                      : startHref
                  }
                >
                  <span className="icon" data-i="play" aria-hidden="true" />
                  <span>
                    {enrolled
                      ? allDone
                        ? t(locale, 'courses.syllabus.allDone')
                        : t(locale, started ? 'courses.syllabus.resume' : 'courses.auth.notStarted')
                      : program.ctaLabel || t(locale, 'courses.syllabus.cta')}
                  </span>
                </Link>
              )}
            </div>
            {loginHref ? (
              <p className="hero__login">
                {t(locale, 'courses.syllabus.haveCourse')}{' '}
                <Link href={loginHref}>{t(locale, 'courses.auth.submit')}</Link>
              </p>
            ) : null}
          </div>

          {phases.length ? (
          <aside className="spine-card" aria-label={t(locale, 'courses.syllabus.spineLabel')}>
            <div className="sc-h">
              {meta.phases} {tCount(locale, 'courses.count.phases', meta.phases)}
            </div>
            <div className="spine">
              {phases.map((p) => {
                const count = stageCounts.get(p.letter) ?? 0
                return (
                  <div className="row" key={p.letter}>
                    <div className="dot">{p.letter}</div>
                    <div className="nm">{p.name}</div>
                    <div className="ct">
                      {count} {t(locale, 'courses.syllabus.stageShort')}
                    </div>
                  </div>
                )
              })}
            </div>
          </aside>
          ) : null}
        </div>
      </div>
    </header>
  )
}
