import { NextRequest, NextResponse } from 'next/server'
import { validateAuth } from '../../_lib/auth.js'
import { createErrorResponse, createSuccessResponse, handleRouteError } from '../../_lib/errors.js'
import {
  getPayloadClient,
  parseLocale,
  resolveDocId,
  isErrorResponse,
  toDocSummary,
  validateUrl,
} from '../../_lib/payload.js'
import { readOne } from '../../_lib/read.js'
import type { CreateProgramRequest } from '../../_lib/types.js'

const VALID_TYPES = ['course', 'workshop', 'event'] as const
const VALID_FORMATS = ['online', 'physical', 'hybrid'] as const
const VALID_PRICING = ['free', 'paid'] as const
const VALID_ACCESS_MODES = ['paid', 'lead-magnet'] as const
const VALID_CONSENT_MODES = ['digital-content', 'terms-only'] as const

export async function GET(request: NextRequest, { params }: { params: Promise<{ idOrSlug: string }> }) {
  const authError = validateAuth(request)
  if (authError) return authError
  try {
    const { idOrSlug } = await params
    const payload = await getPayloadClient()
    return readOne(payload, 'program', idOrSlug, request)
  } catch (error) {
    return handleRouteError('Read program', error)
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ idOrSlug: string }> },
) {
  const authError = validateAuth(request)
  if (authError) return authError

  let body: Partial<CreateProgramRequest>
  try {
    body = (await request.json()) as Partial<CreateProgramRequest>
  } catch {
    return createErrorResponse('VALIDATION_ERROR', 'Request body must be valid JSON')
  }

  try {
    const { idOrSlug } = await params
    const locale = parseLocale(request)
    if (isErrorResponse(locale)) return locale

    const payload = await getPayloadClient()

    const programId = await resolveDocId(payload, 'program', idOrSlug, locale)
    if (isErrorResponse(programId)) return programId

    const data: Record<string, unknown> = {}

    if (body.title !== undefined) data.title = body.title
    if (body._status !== undefined) data._status = body._status
    if (body.heroImage !== undefined) data.heroImage = body.heroImage
    if (body.meta !== undefined) data.meta = body.meta
    if (body.publishedAt !== undefined) data.publishedAt = body.publishedAt
    if (body.heroHeadline !== undefined) data.heroHeadline = body.heroHeadline
    if (body.heroDescription !== undefined) data.heroDescription = body.heroDescription
    if (body.startDate !== undefined) data.startDate = body.startDate
    if (body.endDate !== undefined) data.endDate = body.endDate
    if (body.locationName !== undefined) data.locationName = body.locationName
    if (body.locationAddress !== undefined) data.locationAddress = body.locationAddress
    if (body.duration !== undefined) data.duration = body.duration
    if (body.ctaLabel !== undefined) data.ctaLabel = body.ctaLabel
    if (body.stripePaymentLink !== undefined) data.stripePaymentLink = body.stripePaymentLink
    if (body.stripePriceId !== undefined) data.stripePriceId = body.stripePriceId
    if (body.priceCents !== undefined) data.priceCents = body.priceCents
    if (body.currency !== undefined) data.currency = body.currency

    if (body.type !== undefined) {
      if (!(VALID_TYPES as readonly string[]).includes(body.type)) {
        return createErrorResponse(
          'VALIDATION_ERROR',
          `type must be one of: ${VALID_TYPES.join(', ')}`,
        )
      }
      data.type = body.type
    }
    if (body.format !== undefined) {
      if (!(VALID_FORMATS as readonly string[]).includes(body.format)) {
        return createErrorResponse(
          'VALIDATION_ERROR',
          `format must be one of: ${VALID_FORMATS.join(', ')}`,
        )
      }
      data.format = body.format
    }
    if (body.pricing !== undefined) {
      if (!(VALID_PRICING as readonly string[]).includes(body.pricing)) {
        return createErrorResponse(
          'VALIDATION_ERROR',
          `pricing must be one of: ${VALID_PRICING.join(', ')}`,
        )
      }
      data.pricing = body.pricing
    }
    if (body.accessMode !== undefined) {
      if (!(VALID_ACCESS_MODES as readonly string[]).includes(body.accessMode)) {
        return createErrorResponse(
          'VALIDATION_ERROR',
          `accessMode must be one of: ${VALID_ACCESS_MODES.join(', ')}`,
        )
      }
      data.accessMode = body.accessMode
    }
    if (body.checkoutConsentMode !== undefined) {
      if (!(VALID_CONSENT_MODES as readonly string[]).includes(body.checkoutConsentMode)) {
        return createErrorResponse(
          'VALIDATION_ERROR',
          `checkoutConsentMode must be one of: ${VALID_CONSENT_MODES.join(', ')}`,
        )
      }
      data.checkoutConsentMode = body.checkoutConsentMode
    }

    if (body.ctaUrl !== undefined) {
      const urlError = validateUrl(body.ctaUrl, 'ctaUrl')
      if (urlError) return urlError
      data.ctaUrl = body.ctaUrl
    }
    if (body.onlineLink !== undefined) {
      const urlError = validateUrl(body.onlineLink, 'onlineLink')
      if (urlError) return urlError
      data.onlineLink = body.onlineLink
    }

    // Sylabus tab. audience/requirements: string[] -> [{ item }].
    if (body.phases !== undefined) data.phases = body.phases
    if (body.outcomes !== undefined) data.outcomes = body.outcomes
    if (body.audience !== undefined) {
      data.audience = Array.isArray(body.audience) ? body.audience.map((item) => ({ item })) : body.audience
    }
    if (body.requirements !== undefined) {
      data.requirements = Array.isArray(body.requirements)
        ? body.requirements.map((item) => ({ item }))
        : body.requirements
    }
    if (body.level !== undefined) data.level = body.level
    if (body.featured !== undefined) data.featured = body.featured
    if (body.salesClosed !== undefined) data.salesClosed = body.salesClosed

    const program = await payload.update({
      collection: 'program',
      id: programId,
      data,
      locale,
      // API-key-authenticated server route, no Payload user session. Bypass
      // collection access explicitly so admin-only Program write access allows it.
      overrideAccess: true,
      // Always write the MAIN doc (draft:false) so `_status` actually toggles
      // publish state. Passing draft:true would save a draft version BESIDE the
      // still-published one — `_status:'draft'` would NOT unpublish (same bug the
      // products route avoids). `_status` in `data` governs publish/unpublish.
      draft: false,
    })

    return createSuccessResponse(toDocSummary(program))
  } catch (error) {
    return handleRouteError('Update program', error)
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ idOrSlug: string }> },
) {
  const authError = validateAuth(request)
  if (authError) return authError

  try {
    const { idOrSlug } = await params
    const locale = parseLocale(request)
    if (isErrorResponse(locale)) return locale

    const payload = await getPayloadClient()

    const programId = await resolveDocId(payload, 'program', idOrSlug, locale)
    if (isErrorResponse(programId)) return programId

    await payload.delete({ collection: 'program', id: programId, overrideAccess: true })

    return NextResponse.json({ deleted: true, id: programId })
  } catch (error) {
    return handleRouteError('Delete program', error)
  }
}
