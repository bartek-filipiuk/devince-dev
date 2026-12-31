/**
 * Tests for POST /api/free-claim — the lead-magnet email-capture endpoint.
 *
 * This route grants NO access itself; it validates the item is a published
 * lead-magnet SERVER-SIDE, signs a claim token, and fires Brevo's double opt-in
 * carrying that token in the redirectionUrl. The grant happens later at
 * /claim/confirmed when the email owner clicks Brevo's link.
 *
 * Harness: mock `payload` (getPayload → { find }), mock brevoContacts so we can
 * assert the DOI call + inspect the signed token. NextRequest needs a full URL.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'

const find = vi.fn()
vi.mock('payload', () => ({ getPayload: vi.fn(async () => ({ find })) }))
vi.mock('@payload-config', () => ({ default: Promise.resolve({}) }))

const brevoDoubleOptin = vi.fn(async (_args: unknown) => true)
vi.mock('@/utilities/brevoContacts', () => ({ brevoDoubleOptin }))

import { verifyClaim } from '@/utilities/claimToken'

function makeReq(body: Record<string, unknown>, headers?: Record<string, string>): NextRequest {
  return new NextRequest('http://localhost/api/free-claim', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(headers ?? {}) },
    body: JSON.stringify(body),
  })
}

function mockItem(item: Record<string, unknown> | null) {
  find.mockResolvedValue({ docs: item ? [item] : [] })
}

const LEAD_PRODUCT = { id: 7, title: 'Free Template', slug: 'free-template', accessMode: 'lead-magnet' }
const PAID_PRODUCT = { id: 8, title: 'Paid Template', slug: 'paid-template', accessMode: 'paid' }
const LEAD_PROGRAM = { id: 16, title: 'Free Course', slug: 'free-course', accessMode: 'lead-magnet' }

describe('POST /api/free-claim', () => {
  let savedSecret: string | undefined
  let savedTpl: string | undefined
  let savedList: string | undefined
  let savedLeadList: string | undefined
  let savedLeadTpl: string | undefined

  beforeEach(() => {
    vi.clearAllMocks()
    vi.resetModules()
    savedSecret = process.env.CLAIM_TOKEN_SECRET
    savedTpl = process.env.BREVO_DOI_TEMPLATE_ID
    savedList = process.env.BREVO_LIST_ID
    savedLeadList = process.env.BREVO_LEADMAGNET_LIST_ID
    savedLeadTpl = process.env.BREVO_LEADMAGNET_DOI_TEMPLATE_ID
    delete process.env.BREVO_LEADMAGNET_DOI_TEMPLATE_ID
    process.env.CLAIM_TOKEN_SECRET = 'claim-secret-test'
    process.env.BREVO_DOI_TEMPLATE_ID = '1'
    process.env.BREVO_LIST_ID = '12'
    process.env.BREVO_LEADMAGNET_LIST_ID = '34'
  })
  afterEach(() => {
    restore('CLAIM_TOKEN_SECRET', savedSecret)
    restore('BREVO_DOI_TEMPLATE_ID', savedTpl)
    restore('BREVO_LIST_ID', savedList)
    restore('BREVO_LEADMAGNET_LIST_ID', savedLeadList)
    restore('BREVO_LEADMAGNET_DOI_TEMPLATE_ID', savedLeadTpl)
  })

  it('returns 503 when the DOI template is not configured', async () => {
    delete process.env.BREVO_DOI_TEMPLATE_ID
    const { POST } = await import('./route')
    mockItem(LEAD_PRODUCT)
    const res = await POST(makeReq({ surface: 'apps', slug: 'free-template', email: 'a@b.pl' }))
    expect(res.status).toBe(503)
    expect(brevoDoubleOptin).not.toHaveBeenCalled()
  })

  it.each([
    ['own lead-magnet template when set', '9', '9'],
    ['shared newsletter template as fallback', undefined, '1'],
  ])('confirm mail uses the %s', async (_label, leadTpl, expected) => {
    if (leadTpl) process.env.BREVO_LEADMAGNET_DOI_TEMPLATE_ID = leadTpl
    const { POST } = await import('./route')
    mockItem(LEAD_PRODUCT)
    const res = await POST(makeReq({ surface: 'apps', slug: 'free-template', email: 't@b.pl' }))
    expect(res.status).toBe(200)
    expect(brevoDoubleOptin).toHaveBeenCalledWith(expect.objectContaining({ templateId: expected }))
  })

  it('serves with only the lead-magnet template set (no newsletter template)', async () => {
    delete process.env.BREVO_DOI_TEMPLATE_ID
    process.env.BREVO_LEADMAGNET_DOI_TEMPLATE_ID = '9'
    const { POST } = await import('./route')
    mockItem(LEAD_PRODUCT)
    const res = await POST(makeReq({ surface: 'apps', slug: 'free-template', email: 'u@b.pl' }))
    expect(res.status).toBe(200)
  })

  it('rejects an invalid email (400) without hitting the DB', async () => {
    const { POST } = await import('./route')
    const res = await POST(makeReq({ surface: 'apps', slug: 'free-template', email: 'not-an-email' }))
    expect(res.status).toBe(400)
    expect(find).not.toHaveBeenCalled()
    expect(brevoDoubleOptin).not.toHaveBeenCalled()
  })

  it('rejects an invalid surface (400)', async () => {
    const { POST } = await import('./route')
    const res = await POST(makeReq({ surface: 'ndqs', slug: 'x', email: 'a@b.pl' }))
    expect(res.status).toBe(400)
    expect(brevoDoubleOptin).not.toHaveBeenCalled()
  })

  it('returns 404 for an unknown / unpublished item', async () => {
    const { POST } = await import('./route')
    mockItem(null)
    const res = await POST(makeReq({ surface: 'apps', slug: 'nope', email: 'a@b.pl' }))
    expect(res.status).toBe(404)
    expect(brevoDoubleOptin).not.toHaveBeenCalled()
  })

  it('returns 400 for a PAID item (cannot make a paid item free)', async () => {
    const { POST } = await import('./route')
    mockItem(PAID_PRODUCT)
    const res = await POST(makeReq({ surface: 'apps', slug: 'paid-template', email: 'a@b.pl' }))
    expect(res.status).toBe(400)
    expect(brevoDoubleOptin).not.toHaveBeenCalled()
  })

  it('says so when the confirmation e-mail did not go out (502), and opens the English page for /en', async () => {
    const { POST } = await import('./route')
    mockItem(LEAD_PRODUCT)
    brevoDoubleOptin.mockResolvedValueOnce(false)
    const res = await POST(makeReq({ surface: 'apps', slug: 'free-template', email: 'fail@b.pl', locale: 'en' }))
    expect(res.status).toBe(502)
    const arg = brevoDoubleOptin.mock.calls[0][0] as { redirectionUrl: string }
    expect(new URL(arg.redirectionUrl).pathname).toBe('/en/claim/confirmed')
  })

  it('valid apps lead-magnet → 200 + DOI fired with a signed app token + leadmagnet attrs', async () => {
    const { POST } = await import('./route')
    mockItem(LEAD_PRODUCT)
    const res = await POST(makeReq({ surface: 'apps', slug: 'free-template', email: 'a@b.pl' }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })

    expect(brevoDoubleOptin).toHaveBeenCalledOnce()
    const arg = brevoDoubleOptin.mock.calls[0][0] as {
      email: string
      listId: number
      templateId: unknown
      redirectionUrl: string
      attributes: Record<string, unknown>
    }
    expect(arg.email).toBe('a@b.pl')
    // No newsletter field → claims-only list, never the newsletter list.
    expect(arg.listId).toBe(34)
    expect(arg.attributes).toEqual({ SOURCE: 'leadmagnet', PRODUCT: 'free-template', SURFACE: 'apps' })

    // The redirectionUrl carries the signed claim token at /claim/confirmed.
    const url = new URL(arg.redirectionUrl)
    expect(url.pathname).toBe('/claim/confirmed')
    const grant = url.searchParams.get('grant')
    expect(grant).toBeTruthy()
    // The token must verify and bind kind=app + the REAL item id (from the DB,
    // not the client) + the submitted email.
    expect(verifyClaim(grant as string)).toMatchObject({ kind: 'app', itemId: '7', email: 'a@b.pl' })
  })

  it('valid courses lead-magnet → DOI fired with a signed course token', async () => {
    const { POST } = await import('./route')
    mockItem(LEAD_PROGRAM)
    const res = await POST(makeReq({ surface: 'courses', slug: 'free-course', email: 'c@d.pl' }))
    expect(res.status).toBe(200)
    const arg = brevoDoubleOptin.mock.calls[0][0] as { redirectionUrl: string; attributes: Record<string, unknown> }
    expect(arg.attributes).toEqual({ SOURCE: 'leadmagnet', PRODUCT: 'free-course', SURFACE: 'courses' })
    const grant = new URL(arg.redirectionUrl).searchParams.get('grant')
    expect(verifyClaim(grant as string)).toMatchObject({ kind: 'course', itemId: '16', email: 'c@d.pl' })
  })

  /**
   * Consent split (art. 7(4) GDPR, art. 398 PKE): the material is delivered with
   * no strings; only a strict boolean `true` puts the contact on the newsletter
   * list. Strings, numbers and missing values are NOT consent.
   */
  describe('newsletter consent', () => {
    const listFor = async (extra: Record<string, unknown>) => {
      const { POST } = await import('./route')
      mockItem(LEAD_PRODUCT)
      const res = await POST(makeReq({ surface: 'apps', slug: 'free-template', email: 'n@b.pl', ...extra }))
      expect(res.status).toBe(200)
      return (brevoDoubleOptin.mock.calls[0][0] as { listId: number }).listId
    }

    it('newsletter: true → newsletter list', async () => {
      expect(await listFor({ newsletter: true })).toBe(12)
    })
    it.each([
      ['missing', {}],
      ['false', { newsletter: false }],
      ['"true" string', { newsletter: 'true' }],
      ['"on" string', { newsletter: 'on' }],
      ['1', { newsletter: 1 }],
      ['null', { newsletter: null }],
      ['object', { newsletter: { value: true } }],
    ])('newsletter %s → claims-only list', async (_label, extra) => {
      expect(await listFor(extra)).toBe(34)
    })

    it('missing claims list → 503, never falls back to the newsletter list', async () => {
      delete process.env.BREVO_LEADMAGNET_LIST_ID
      const { POST } = await import('./route')
      mockItem(LEAD_PRODUCT)
      const res = await POST(makeReq({ surface: 'apps', slug: 'free-template', email: 'n@b.pl' }))
      expect(res.status).toBe(503)
      expect(brevoDoubleOptin).not.toHaveBeenCalled()
    })

    it('ticked box but newsletter list unset → 503, no DOI', async () => {
      delete process.env.BREVO_LIST_ID
      const { POST } = await import('./route')
      mockItem(LEAD_PRODUCT)
      const res = await POST(
        makeReq({ surface: 'apps', slug: 'free-template', email: 'n@b.pl', newsletter: true }),
      )
      expect(res.status).toBe(503)
      expect(brevoDoubleOptin).not.toHaveBeenCalled()
    })
  })

  it('rate-limits repeated hits from the same IP+email (429)', async () => {
    const { POST } = await import('./route')
    mockItem(LEAD_PRODUCT)
    const ip = { 'x-forwarded-for': '203.0.113.9' }
    const body = { surface: 'apps', slug: 'free-template', email: 'spam@victim.com' }
    // The route caps at 3/min/(IP+email). The 4th must be 429.
    expect((await POST(makeReq(body, ip))).status).toBe(200)
    expect((await POST(makeReq(body, ip))).status).toBe(200)
    expect((await POST(makeReq(body, ip))).status).toBe(200)
    const blocked = await POST(makeReq(body, ip))
    expect(blocked.status).toBe(429)
    // DOI must only have fired for the 3 allowed hits, never the blocked one.
    expect(brevoDoubleOptin).toHaveBeenCalledTimes(3)
  })


  /**
   * Regresja produkcyjna (2026-07-31): formularz lead-magnetu został użyty do
   * signup bombingu — 49 maili DOI na 22 obce adresy w 11 godzin, jeden adres
   * dostał 15 wiadomości. Limiter istniał, ale był kluczowany po parze IP+e-mail,
   * więc bot podstawiający inny adres przy każdym żądaniu dostawał za każdym
   * razem NOWY klucz i nigdy nie trafiał w limit.
   *
   * Potrzebne są trzy niezależne bariery: po IP (jedno źródło nie rozsyła w kółko),
   * po adresie (ofiara nie dostaje serii niezależnie od tego, z ilu IP leci atak)
   * i globalna (rozproszony atak ma sufit).
   */
  it('BLOKUJE jedno IP rozsyłające na wiele różnych adresów', async () => {
    const { POST } = await import('./route')
    mockItem(LEAD_PRODUCT)
    const ip = { 'x-forwarded-for': '198.51.100.7' }
    const hit = (n: number) =>
      POST(makeReq({ surface: 'apps', slug: 'free-template', email: `ofiara${n}@example.com` }, ip))
    for (let i = 0; i < 5; i++) expect((await hit(i)).status).toBe(200)
    // Szósty adres z tego samego IP to już rozsyłka, nie człowiek.
    expect((await hit(99)).status).toBe(429)
    expect(brevoDoubleOptin).toHaveBeenCalledTimes(5)
  })

  it('BLOKUJE bombardowanie jednego adresu z wielu różnych IP', async () => {
    const { POST } = await import('./route')
    mockItem(LEAD_PRODUCT)
    const body = { surface: 'apps', slug: 'free-template', email: 'ofiara@gmail.com' }
    const from = (ip: string) => POST(makeReq(body, { 'x-forwarded-for': ip }))
    expect((await from('203.0.113.1')).status).toBe(200)
    expect((await from('203.0.113.2')).status).toBe(200)
    expect((await from('203.0.113.3')).status).toBe(200)
    // Ta sama ofiara, czwarte źródło — to już seria, blokujemy niezależnie od IP.
    expect((await from('203.0.113.4')).status).toBe(429)
    expect(brevoDoubleOptin).toHaveBeenCalledTimes(3)
  })

  it('ma globalny sufit wysyłek (bezpiecznik na atak rozproszony)', async () => {
    const { POST } = await import('./route')
    mockItem(LEAD_PRODUCT)
    // Za każdym razem inne IP i inny adres, żeby ominąć obie poprzednie bariery.
    const hit = (n: number) =>
      POST(
        makeReq(
          { surface: 'apps', slug: 'free-template', email: `rozproszony${n}@example.com` },
          { 'x-forwarded-for': `10.0.${Math.floor(n / 250)}.${n % 250}` },
        ),
      )
    let allowed = 0
    for (let i = 0; i < 260; i++) if ((await hit(i)).status === 200) allowed++
    expect(allowed).toBe(250)
    expect(brevoDoubleOptin).toHaveBeenCalledTimes(250)
  })

  it('is neutral: same 200 shape whether or not the item exists is NOT leaked — unknown still 404', async () => {
    // Sanity: we DO distinguish unknown (404) from paid (400) for the caller's
    // own UX, but we never reveal whether the EMAIL is already a contact. The
    // success body is a constant {ok:true} regardless of email.
    const { POST } = await import('./route')
    mockItem(LEAD_PRODUCT)
    const r1 = await POST(makeReq({ surface: 'apps', slug: 'free-template', email: 'new@x.pl' }))
    expect(await r1.json()).toEqual({ ok: true })
  })
})

function restore(k: string, v: string | undefined) {
  if (v === undefined) delete process.env[k]
  else process.env[k] = v
}
