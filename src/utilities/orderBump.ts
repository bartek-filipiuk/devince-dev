/**
 * Order bumps: the one extra program a landing may add to a main program's
 * checkout (one checkbox, a second line item in the same Stripe session).
 * Only the pairs listed here are honoured, so a crafted `bumpSlug` cannot pull
 * an arbitrary program into a checkout whose consent was given for the main one.
 *
 * ponytail: content-in-code keyed by slug, like consentKey.ts. Move to a
 * Program field (needs a migration) once there are more than a handful of pairs.
 */
const BUMP_BY_MAIN: Record<string, string> = {
  'strona-bez-ai-slopu': 'paczka-10-briefow-branzowych',
}

/** The requested bump slug when it is the bump allowed for this main program, else null. */
export function allowedBumpSlug(mainSlug: string, requested: unknown): string | null {
  if (typeof requested !== 'string' || !requested) return null
  return Object.hasOwn(BUMP_BY_MAIN, mainSlug) && BUMP_BY_MAIN[mainSlug] === requested ? requested : null
}

/** Sold as a bump: the storefront hides it from anyone who does not own it. */
export function isBumpOnly(slug: string | null | undefined): boolean {
  return !!slug && Object.values(BUMP_BY_MAIN).includes(slug)
}
