import Link from 'next/link'
import type { Program } from '@/payload-types'
import { t, type Locale } from '@/i18n'
import { getLocalizedPath } from '@/utilities/getLocale'
import { CourseCheckoutButton } from './CourseCheckoutButton'
import { CourseLeadMagnet } from './CourseLeadMagnet'
import { isProgramPurchasable } from '@/utilities/programPurchasable'
import { checkoutBuyKey, checkoutConsentKey, checkoutConsentLinks } from '../_lib/consentKey'

/**
 * Closing `.cta-band` (handoff) for a visitor who does not have the course yet;
 * an owner has the list of lessons right above it. The decorative „+" corners come from
 * the `.cta-band::before/::after` CSS.
 */
export function CtaBand({
  program,
  firstLessonSlug,
  locale,
}: {
  program: Program
  firstLessonSlug: string | null
  locale: Locale
}) {
  const href = getLocalizedPath(
    firstLessonSlug ? `/${program.slug}/learn/${firstLessonSlug}` : `/${program.slug}`,
    locale,
  )
  // Lead magnet (free-for-email): email capture form (takes
  // precedence over the paid path).
  const leadMagnet = program.accessMode === 'lead-magnet'
  // Paid + purchasable → show the consent checkout CTA.
  const paidLocked = !leadMagnet && isProgramPurchasable(program)
  // Closed edition, visitor did not buy it: say so instead of the fallback
  // "start" link, which would only lead a non-buyer into the paywall.
  const salesClosed = !leadMagnet && program.pricing === 'paid' && !!program.salesClosed

  return (
    <div className="cta-band">
      <h2>{t(locale, 'courses.syllabus.ctaBandTitle')}</h2>
      <p>{t(locale, 'courses.syllabus.ctaBandBody')}</p>
      <div className="cta">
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
        ) : (
          <Link className="btn btn--primary btn--lg" href={href}>
            <span className="icon" data-i="play" aria-hidden="true" />
            <span>{program.ctaLabel || t(locale, 'courses.syllabus.cta')}</span>
          </Link>
        )}
      </div>
    </div>
  )
}
