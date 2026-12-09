import { describe, it, expect } from 'vitest'
import { checkoutConsentKey, checkoutConsentLinks } from './consentKey'

describe('checkout consent links', () => {
  it('workshop (terms-only) links the general terms, privacy and the stronaw5dni workshop terms', () => {
    const links = checkoutConsentLinks(
      { slug: 'od-localhosta-do-produkcji', checkoutConsentMode: 'terms-only' },
      'pl',
    )
    expect(links.map((l) => l.href)).toEqual([
      'https://devince.dev/regulamin',
      'https://devince.dev/polityka-prywatnosci',
      'https://stronaw5dni.pl/regulamin.html#warsztat',
    ])
    expect(checkoutConsentKey({ checkoutConsentMode: 'terms-only' })).toBe(
      'courses.checkout.consentTerms',
    )
  })

  it('EN uses the /en legal pages', () => {
    const links = checkoutConsentLinks(
      { slug: 'od-localhosta-do-produkcji', checkoutConsentMode: 'terms-only' },
      'en',
    )
    expect(links[0].href).toBe('https://devince.dev/en/regulamin')
    expect(links[2].label).toBe('Workshop terms')
  })

  it('audit service (terms-only) links its section of the sprint terms', () => {
    const links = checkoutConsentLinks(
      { slug: 'audyt-z-omowieniem', checkoutConsentMode: 'terms-only' },
      'pl',
    )
    expect(links[2]).toEqual({
      href: 'https://security.devince.dev/regulamin.html#audyt',
      label: 'Regulamin usługi',
    })
  })

  it('security sprint (terms-only) links its own course terms', () => {
    const links = checkoutConsentLinks(
      { slug: 'sprint-bezpieczenstwa', checkoutConsentMode: 'terms-only' },
      'pl',
    )
    expect(links.map((l) => l.href)).toEqual([
      'https://devince.dev/regulamin',
      'https://devince.dev/polityka-prywatnosci',
      'https://security.devince.dev/regulamin.html',
    ])
    expect(links[2].label).toBe('Regulamin kursu')
  })

  it('AI-slop presale (terms-only) links its own course terms', () => {
    const links = checkoutConsentLinks(
      { slug: 'strona-bez-ai-slopu', checkoutConsentMode: 'terms-only' },
      'pl',
    )
    expect(links[2]).toEqual({
      href: 'https://strony.devince.dev/regulamin.html',
      label: 'Regulamin minikursu',
    })
  })

  it('other terms-only programs get only the general documents', () => {
    const links = checkoutConsentLinks({ slug: 'x', checkoutConsentMode: 'terms-only' }, 'pl')
    expect(links).toHaveLength(2)
  })

  it('digital-content (Art. 38) consent stays link-free', () => {
    expect(checkoutConsentLinks({ slug: 'od-localhosta-do-produkcji' }, 'pl')).toEqual([])
  })
})
