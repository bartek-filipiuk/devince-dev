// Brevo (Sendinblue) transactional email helper.
//
// Purchase e-mails (course access, download links) and the password reset of
// /api/password-reset. Payload itself has no email adapter.

import { ACCESS_LINK_DAYS, onboardingFor } from './purchaseOnboarding'

const BREVO_URL = 'https://api.brevo.com/v3/smtp/email'

export async function sendTransactionalEmail(args: {
  to: string
  subject?: string
  htmlContent?: string
  templateId?: number
  params?: Record<string, unknown>
}): Promise<unknown> {
  const apiKey = process.env.BREVO_API_KEY
  if (!apiKey) throw new Error('BREVO_API_KEY not set')
  // Brevo's transactional API REQUIRES a sender (400 "sender is missing"
  // otherwise). The email must be a verified sender on the Brevo account.
  const body: Record<string, unknown> = {
    sender: {
      email: process.env.BREVO_SENDER_EMAIL ?? 'bartek@devince.dev',
      name: process.env.BREVO_SENDER_NAME ?? 'Devince',
    },
    to: [{ email: args.to }],
  }
  if (args.templateId) {
    body.templateId = args.templateId
    body.params = args.params
  } else {
    body.subject = args.subject
    body.htmlContent = args.htmlContent
  }
  const res = await fetch(BREVO_URL, {
    method: 'POST',
    headers: { 'api-key': apiKey, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`Brevo ${res.status}: ${await res.text()}`)
  return res.json()
}

/**
 * Brevo's transactional API returns `{ messageId }` on success. Extract it (for
 * delivery tracking / correlating later Brevo events back to a download grant).
 */
export function messageIdOf(res: unknown): string | null {
  if (res && typeof res === 'object' && 'messageId' in res) {
    const id = (res as { messageId?: unknown }).messageId
    return typeof id === 'string' && id.length > 0 ? id : null
  }
  return null
}

/**
 * Minimal HTML-escape for values interpolated into the fallback email body.
 * Product titles are admin-entered (low risk), but a title like `C++ "Guide"`
 * would otherwise produce malformed HTML — escape for correctness + defence.
 */
function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * Format the consent timestamp for the durable-medium confirmation. Always in
 * Europe/Warsaw (the seller's jurisdiction) so the recorded date is unambiguous
 * regardless of the buyer's timezone. Falls back to the raw ISO string if the
 * timestamp can't be parsed.
 */
function formatConsentDate(locale: 'pl' | 'en', iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'pl-PL', {
    dateStyle: 'long',
    timeStyle: 'short',
    timeZone: 'Europe/Warsaw',
  }).format(d)
}

/**
 * Art. 38 pkt 13 durable-medium confirmation block. Echoes back the consent the
 * buyer gave at checkout (express consent to immediate delivery + acknowledged
 * loss of the right of withdrawal) with the recorded date — this email IS the
 * confirmation on a durable medium that the statute requires.
 */
function buildConsentLine(locale: 'pl' | 'en', iso: string): string {
  const when = formatConsentDate(locale, iso)
  if (locale === 'en') {
    return `<hr/><p style="font-size:13px;color:#555"><strong>Confirmation of consent (Art. 38(13) of the Consumer Rights Act):</strong> on ${when} you gave express consent to begin delivery of the digital content immediately and acknowledged that, upon performance (making the file available), you lose the right of withdrawal. This message constitutes confirmation of that consent on a durable medium.</p>`
  }
  return `<hr/><p style="font-size:13px;color:#555"><strong>Potwierdzenie zgody (art. 38 pkt 13 ustawy o prawach konsumenta):</strong> w dniu ${when} wyrazili Państwo wyraźną zgodę na natychmiastowe rozpoczęcie dostarczania treści cyfrowej i przyjęli do wiadomości, że z chwilą wykonania umowy (udostępnienia pliku) tracą Państwo prawo odstąpienia od umowy. Niniejsza wiadomość stanowi potwierdzenie tej zgody na trwałym nośniku.</p>`
}

// Only the button: the devince-apps CLI of installHint takes the address without a language.
const englishPage = (link: string) => link.replace('/download/', '/en/download/')

// Same text for every product: the package carries its own instructions, and Claude Code products
// can be installed from the link with the public devince-apps CLI. Generic on purpose, so the
// e-mail needs no per-product field.
function installHint(locale: 'pl' | 'en', link: string): string {
  const cmd = `npx devince-apps install ${esc(link)}`
  return locale === 'en'
    ? `<p style="font-size:13px;color:#555">The installation guide is inside the package. A Claude Code product installs with one command in your terminal:<br/><code>${cmd}</code></p>`
    : `<p style="font-size:13px;color:#555">Instrukcja instalacji jest w paczce. Produkt do Claude Code zainstalujesz jedną komendą w terminalu:<br/><code>${cmd}</code></p>`
}

export async function sendDownloadLinkEmail(args: {
  to: string
  link: string
  productTitle: string
  locale?: 'pl' | 'en'
  // ISO timestamp of the buyer's Art. 38 pkt 13 consent. When present, the email
  // carries the durable-medium confirmation block. Absent for legacy purchases
  // made before the consent gate existed.
  withdrawalConsentAt?: string
}): Promise<string | null> {
  const locale = args.locale === 'en' ? 'en' : 'pl'
  const consentLine = args.withdrawalConsentAt
    ? buildConsentLine(locale, args.withdrawalConsentAt)
    : ''

  const templateId = process.env.BREVO_DOWNLOAD_TEMPLATE_ID
  if (templateId) {
    const res = await sendTransactionalEmail({
      to: args.to,
      templateId: Number(templateId),
      params: { LINK: args.link, PRODUCT: args.productTitle, CONSENT: consentLine, LOCALE: locale },
    })
    return messageIdOf(res)
  }

  const copy =
    locale === 'en'
      ? {
          subject: `Your purchase: ${args.productTitle} — download link`,
          body: `<p>Thank you for purchasing <strong>${esc(args.productTitle)}</strong>.</p><p><a href="${esc(englishPage(args.link))}">Download files</a></p>${installHint('en', args.link)}<p>The link expires after 7 days and has a download limit. If it expires — just reply to this email.</p>`,
        }
      : {
          subject: `Twój zakup: ${args.productTitle} — link do pobrania`,
          body: `<p>Dziękujemy za zakup <strong>${esc(args.productTitle)}</strong>.</p><p><a href="${esc(args.link)}">Pobierz pliki</a></p>${installHint('pl', args.link)}<p>Link wygaśnie po 7 dniach i ma limit pobrań. Jeśli wygaśnie — odpisz na tego maila.</p>`,
        }

  const res = await sendTransactionalEmail({
    to: args.to,
    subject: copy.subject,
    htmlContent: copy.body + consentLine,
  })
  return messageIdOf(res)
}

/**
 * Product-update / re-download email to a past buyer (e.g. a security update).
 * Service communication about a product they purchased — bilingual PL/EN (the
 * grant doesn't store the buyer's locale). Returns the Brevo messageId for
 * delivery tracking. Optional `note` carries the reason (e.g. "Security fix v1.0.7").
 */
export async function sendProductUpdateEmail(args: {
  to: string
  link: string
  productTitle: string
  note?: string
}): Promise<string | null> {
  const noteBlock = args.note
    ? `<p style="margin:14px 0;padding:10px 14px;background:#f4f4f6;border-radius:6px">${esc(args.note)}</p>`
    : ''
  const pl =
    `<p>Cześć! Produkt, który kupiłeś — <strong>${esc(args.productTitle)}</strong> — ma nową wersję do pobrania.</p>` +
    noteBlock +
    `<p><a href="${esc(args.link)}">Pobierz najnowszą wersję</a></p>` +
    installHint('pl', args.link) +
    `<p style="font-size:13px;color:#555">Link wygaśnie po 7 dniach i ma limit pobrań. To wiadomość serwisowa dotycząca zakupionego produktu — jeśli nie chcesz takich powiadomień, odpisz na tego maila.</p>`
  const en =
    `<hr/><p>Hi! The product you purchased — <strong>${esc(args.productTitle)}</strong> — has a new version available.</p>` +
    noteBlock +
    `<p><a href="${esc(args.link)}">Download the latest version</a></p>` +
    installHint('en', args.link) +
    `<p style="font-size:13px;color:#555">The link expires after 7 days and has a download limit. This is a service message about a product you purchased — to stop these, just reply to this email.</p>`
  const res = await sendTransactionalEmail({
    to: args.to,
    subject: `Aktualizacja: ${args.productTitle} — nowa wersja / Update available`,
    htmlContent: pl + en,
  })
  return messageIdOf(res)
}

/**
 * Seller sale notification — a "you made a sale" receipt to the shop owner,
 * fired (best-effort) from the Stripe webhook after a durable grant. Separate
 * from the buyer's download/access email and from the Discord pulse; many
 * sellers prefer an email record of each sale.
 *
 * Recipient: SELLER_NOTIFY_EMAIL, else the Brevo sender, else bartek@devince.dev
 * (a verified sender), so it works out of the box. NEVER throws — a failure here
 * must not affect fulfillment; it swallows its own errors (like notifyEvent).
 */
export async function sendSellerSaleNotification(args: {
  surface: 'apps' | 'courses'
  item: string
  tier?: string
  amountCents?: number
  currency?: string
  buyerEmail: string
  // Per-product checklist (purchaseOnboarding.ts), so the sale email says what to do now.
  todo?: string[]
}): Promise<void> {
  try {
    const to =
      process.env.SELLER_NOTIFY_EMAIL ?? process.env.BREVO_SENDER_EMAIL ?? 'bartek@devince.dev'
    const curr = (args.currency ?? 'pln').toUpperCase()
    let money = '—'
    if (typeof args.amountCents === 'number') {
      try {
        money = new Intl.NumberFormat('pl-PL', { style: 'currency', currency: curr }).format(
          args.amountCents / 100,
        )
      } catch {
        money = `${(args.amountCents / 100).toFixed(2)} ${curr}`
      }
    }
    const subject = `Nowa sprzedaż: ${args.item}${args.tier ? ` · ${args.tier}` : ''} (${money})`
    const rows = [
      `<li><strong>Produkt:</strong> ${esc(args.item)}</li>`,
      args.tier ? `<li><strong>Pakiet:</strong> ${esc(args.tier)}</li>` : '',
      `<li><strong>Kwota:</strong> ${esc(money)}</li>`,
      `<li><strong>Kupujący:</strong> ${esc(args.buyerEmail)}</li>`,
      `<li><strong>Sklep:</strong> ${args.surface === 'apps' ? 'Aplikacje (download)' : 'Kursy'}</li>`,
    ].join('')
    await sendTransactionalEmail({
      to,
      subject,
      htmlContent:
        `<p>🎉 <strong>Nowa sprzedaż</strong></p><ul>${rows}</ul>` +
        (args.todo?.length
          ? `<p><strong>Do zrobienia:</strong></p><ol>${args.todo.map((t) => `<li>${esc(t)}</li>`).join('')}</ol>`
          : '') +
        `<p style="font-size:13px;color:#555">${
          args.surface === 'apps'
            ? 'Szczegóły i pełna lista zamówień: panel admina (Download Grants).'
            : 'Kupujący: panel admina, Users (filtr Purchases). Płatność i zwrot: Stripe, Payments.'
        }</p>`,
    })
  } catch (err) {
    // Best-effort: an owner-notification failure must never break fulfillment.
    console.error('[brevo] seller sale notification failed (fulfillment unaffected):', err)
  }
}

/** The set-password link asked for on /forgot-password. */
export async function sendPasswordResetEmail(args: { to: string; token: string; locale: 'pl' | 'en' }) {
  const base = process.env.NEXT_PUBLIC_COURSES_URL ?? 'https://courses.devince.dev'
  const link = `${base}${args.locale === 'en' ? '/en' : ''}/set-password?token=${args.token}`
  const text =
    args.locale === 'en'
      ? {
          subject: 'Your link to set a new password',
          lead: 'Somebody, most likely you, asked for a new password for your Devince account.',
          button: 'Set a new password',
          note: `The link works once, for ${ACCESS_LINK_DAYS} days. Only the newest one is valid. If it was not you, ignore this message: your password stays as it is.`,
        }
      : {
          subject: 'Link do ustawienia nowego hasła',
          lead: 'Ktoś, najpewniej Ty, poprosił o nowe hasło do konta w Devince.',
          button: 'Ustaw nowe hasło',
          note: `Link działa raz, przez ${ACCESS_LINK_DAYS} dni. Ważny jest tylko najnowszy. Jeśli to nie Ty, zignoruj tę wiadomość: hasło zostaje bez zmian.`,
        }
  return sendTransactionalEmail({
    to: args.to,
    subject: text.subject,
    htmlContent:
      `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;color:#16191d;max-width:560px">` +
      `<p>${text.lead}</p>` +
      `<p style="margin:24px 0"><a href="${esc(link)}" style="background:#d6262c;color:#ffffff;text-decoration:none;font-weight:bold;padding:12px 20px;border-radius:6px;display:inline-block">${text.button}</a></p>` +
      `<p style="font-size:13px;color:#555">${text.note}<br/><a href="${esc(link)}">${esc(link)}</a></p>` +
      `<p style="margin-top:24px">Bartek</p></div>`,
  })
}

export async function sendCourseAccessEmail(args: {
  to: string
  token: string
  isNew: boolean
  programId: string
  // Post-purchase redirect (e.g. `/<program-slug>`), baked into the activation
  // link so the buyer lands on their course right after setting a password.
  next?: string
  // ISO timestamp of the buyer's Art. 38 pkt 13 consent. When present, the email
  // carries the durable-medium confirmation block. Absent for legacy / out-of-flow
  // purchases made before the consent gate existed.
  withdrawalConsentAt?: string
  // Picks the per-product "what happens next" copy (purchaseOnboarding.ts).
  program?: { slug?: string; title?: string }
  // Order bump bought in the same checkout: one extra "co dalej" line.
  bump?: { title?: string }
}) {
  // Course access mails are Polish-only for now (the courses surface is PL); the
  // consent block is built in PL to match. If/when EN courses ship, thread a
  // `locale` arg through here like sendDownloadLinkEmail does.
  const locale: 'pl' | 'en' = 'pl'
  const base = process.env.NEXT_PUBLIC_COURSES_URL ?? 'https://courses.devince.dev'
  const link = `${base}/set-password?token=${args.token}${args.next ? `&next=${args.next}` : ''}`
  const consentLine = args.withdrawalConsentAt
    ? buildConsentLine(locale, args.withdrawalConsentAt)
    : ''
  const ob = onboardingFor(args.program?.slug, args.program?.title)
  const obSteps = args.bump?.title
    ? [...ob.steps, `W tym samym panelu masz już też „${args.bump.title}”.`]
    : ob.steps
  const templateId = process.env.BREVO_COURSE_ACCESS_TEMPLATE_ID
  // A product with its own "co dalej" always gets our copy; the Brevo template is the generic look.
  if (templateId && obSteps.length === 0) {
    return sendTransactionalEmail({
      to: args.to,
      templateId: Number(templateId),
      params: { activationLink: link, CONSENT: consentLine, LOCALE: locale },
    })
  }
  const linkNote = args.isNew
    ? `Link działa ${ACCESS_LINK_DAYS} dni. Jeśli wygaśnie, odpisz na tego maila, wyślę nowy.`
    : `Masz już konto: możesz się zalogować jak zwykle albo ustawić nowe hasło tym linkiem (działa ${ACCESS_LINK_DAYS} dni).`
  const steps = obSteps.length
    ? `<p style="margin:24px 0 8px"><strong>Co dalej</strong></p><ol style="padding-left:20px;margin:0">${obSteps
        .map((s) => `<li style="margin:0 0 8px">${esc(s)}</li>`)
        .join('')}</ol>`
    : ''
  return sendTransactionalEmail({
    to: args.to,
    subject: ob.subject,
    htmlContent:
      `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;color:#16191d;max-width:560px">` +
      `<p>${esc(ob.lead)}</p>` +
      `<p style="margin:24px 0"><a href="${esc(link)}" style="background:#d6262c;color:#ffffff;text-decoration:none;font-weight:bold;padding:12px 20px;border-radius:6px;display:inline-block">Ustaw hasło i wejdź</a></p>` +
      `<p style="font-size:13px;color:#555">${esc(linkNote)}<br/>Jeśli przycisk nie działa, skopiuj adres: <a href="${esc(link)}">${esc(link)}</a></p>` +
      steps +
      `<p style="margin-top:24px">Pytanie albo coś się zmieniło? Odpisz na tego maila, czytam go sam.<br/>Bartek</p>` +
      `</div>` +
      consentLine,
  })
}
