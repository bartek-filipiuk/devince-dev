/**
 * notifyEvent — the server-side, MONEY-CRITICAL event pipe.
 *
 * Called from the Stripe webhook + checkout routes AFTER a grant/fulfillment is
 * durable. Two outputs, both best-effort:
 *   1) ALWAYS a structured `console.log` line (`{ event, ...payload }`) — for the
 *      structured-log layer (greppable, picked up by the host's log drain).
 *   2) OPTIONALLY a Discord message, only when `DISCORD_WEBHOOK_URL` is set — the
 *      owner's real-time sales pulse.
 *
 * CONTRACT: this function NEVER throws and never rejects. A broken log sink or a
 * failing Discord POST is a no-op. It MUST NOT be able to break, roll back, or
 * change the response of the webhook/checkout route that calls it. Env-gated:
 * unset `DISCORD_WEBHOOK_URL` == no Discord POST == today's behavior.
 */

export type EventKind =
  | 'purchase'
  | 'refund'
  | 'email_failed'
  | 'checkout_start'
  // MONEY-CRITICAL security alert: a `checkout.session.completed` arrived but the
  // amount paid does NOT reconcile against the item's real price (underpay /
  // substitution / unverifiable price). The grant is REFUSED; this fires so the
  // owner can investigate. Payload: { item, paid, expected, email }.
  | 'payment_mismatch'
  // An ASYNC payment (P24 / BLIK / bank transfer) was initiated but ultimately
  // FAILED (`checkout.session.async_payment_failed`). No grant was ever created
  // (the `completed` event arrived `unpaid` and was skipped), so there is nothing
  // to revoke — this is purely informational so the owner sees the abandoned
  // attempt. Payload: { item, email }.
  | 'payment_failed'
  // An allowed order bump could not be added at checkout (unpublished, closed,
  // or priced differently from the main program). The main course still sold.
  | 'bump_dropped'
  // The Stripe webhook threw: the buyer may have paid and has nothing yet. Stripe
  // retries, so this repeats until the event goes through. Payload: { item, orderId }.
  | 'fulfillment_failed'
  // Something the owner has to finish by hand; `item` says what. Payload: { item, orderId }.
  | 'needs_attention'

/**
 * Build the human-readable Discord line for an event. Pure + total: it reads
 * only optional fields off the payload and degrades gracefully when they are
 * absent, so it can never throw. Localized (PL) to match the owner's channel.
 */
export function formatDiscord(kind: EventKind, payload: Record<string, unknown>): string {
  const item = typeof payload.item === 'string' ? payload.item : undefined
  // PRIVACY: the buyer's e-mail is deliberately NOT rendered into the Discord
  // line (Discord Inc. = US transfer; data minimisation, art. 5(1)(c) RODO).
  // The Stripe Checkout Session id identifies the order instead — the owner
  // looks the buyer up in Stripe/admin. The structured console log (server
  // side, EU hosting) still carries the full payload for recovery.
  const orderId =
    typeof payload.orderId === 'string' && payload.orderId ? `zam. ${payload.orderId}` : undefined
  const amount = typeof payload.amount === 'number' ? payload.amount : undefined
  const currency = typeof payload.currency === 'string' ? payload.currency : 'pln'
  const failKind = typeof payload.kind === 'string' ? payload.kind : undefined
  const paid = typeof payload.paid === 'number' ? payload.paid : undefined
  const expected = typeof payload.expected === 'number' ? payload.expected : undefined

  // Amount arrives in minor units (cents/grosze). Format defensively — a bad
  // Intl input must not throw out of the best-effort pipe.
  let money: string | undefined
  if (amount !== undefined) {
    try {
      money = new Intl.NumberFormat('pl-PL', {
        style: 'currency',
        currency: currency.toUpperCase(),
      }).format(amount / 100)
    } catch {
      money = `${(amount / 100).toFixed(2)} ${currency.toUpperCase()}`
    }
  }

  const join = (parts: Array<string | undefined>) => parts.filter(Boolean).join(' · ')

  switch (kind) {
    case 'purchase':
      return join(['🎉 **Sprzedaż**', item, money, orderId])
    case 'refund':
      return join(['↩️ **Zwrot**', item, orderId])
    case 'email_failed':
      // `kind: 'ndqs-enroll'` signals the GRANT itself failed (recover by
      // re-POSTing enroll-by-email). Every other kind means the grant SUCCEEDED
      // but the email (download / set-password / magic-link) wasn't delivered.
      if (failKind === 'ndqs-enroll') {
        return join([
          '⚠️ **Enroll NDQS nie powiódł się**',
          orderId,
          'odzyskaj: re-POST /api/admin/enroll-by-email',
        ])
      }
      return join([
        '⚠️ **Mail nie dostarczony**',
        failKind,
        orderId ? `${orderId} (grant OK, odzyskaj ręcznie)` : '(grant OK, odzyskaj ręcznie)',
      ])
    case 'checkout_start':
      return join(['🛒 **Checkout**', item, money])
    case 'payment_mismatch': {
      // Amounts are minor units (grosze/cents). Render both so the owner sees
      // the underpayment/substitution at a glance.
      const fmt = (v: number | undefined) =>
        v === undefined ? undefined : `${(v / 100).toFixed(2)} ${currency.toUpperCase()}`
      const paidStr = paid !== undefined ? `zapłacono ${fmt(paid)}` : undefined
      const expStr = expected !== undefined ? `oczekiwano ${fmt(expected)}` : undefined
      return join(['🚨 **Płatność nie zgadza się z ceną**', item, paidStr, expStr, orderId])
    }
    case 'payment_failed':
      // Async payment (P24/BLIK/bank transfer) attempt that did not settle. No
      // grant existed, so this is informational only.
      return join(['❌ **Płatność async nieudana**', item, orderId])
    case 'bump_dropped':
      return join(['⚠️ **Order bump pominięty**', item, orderId])
    case 'needs_attention':
      return join(['⚠️ **Do zrobienia ręcznie**', item, orderId])
    case 'fulfillment_failed':
      return join([
        '🚨 **Webhook Stripe padł, klient mógł zapłacić i nic nie dostać**',
        item,
        orderId,
        'Stripe ponowi samo; szczegóły w logach',
      ])
    default:
      return join([String(kind), item, money, orderId])
  }
}

export async function notifyEvent(
  kind: EventKind,
  payload: Record<string, unknown>,
): Promise<void> {
  // 1) Always: structured log. Wrapped so a broken log sink can't throw.
  try {
    console.log(JSON.stringify({ event: kind, ...payload }))
  } catch {
    /* best-effort: never throw */
  }

  // 2) Optional: Discord. Env-gated — unset URL == no POST == no-op.
  const url = process.env.DISCORD_WEBHOOK_URL
  if (!url) return
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: formatDiscord(kind, payload) }),
    })
  } catch {
    /* best-effort: never throw — a failing Discord POST cannot break a grant */
  }
}
