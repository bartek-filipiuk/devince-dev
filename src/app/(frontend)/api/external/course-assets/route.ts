import { NextRequest } from 'next/server'
import type { File } from 'payload'
import { validateAuth } from '../_lib/auth.js'
import { createErrorResponse, createSuccessResponse, handleRouteError } from '../_lib/errors.js'
import { getPayloadClient } from '../_lib/payload.js'

// Course downloads (zips, PDFs), up to 200MB. No mimetype allow-list: course-assets
// are private, admin-gated, and only ever delivered through the enrollment-gated
// /api/course/download/[lessonId] route.
const MAX_FILE_SIZE = 200 * 1024 * 1024

/**
 * POST /api/external/course-assets — upload a private course file (multipart,
 * field `file`, optional `alt`). Returns the course-asset id to set as a lesson's
 * `downloadFile` (lesson type 'download').
 *
 * Auth: Bearer EXTERNAL_API_TOKEN. The file lands in the private `course-assets`
 * collection (staticDir private-media), never publicly served.
 */
export async function POST(request: NextRequest) {
  const authError = validateAuth(request)
  if (authError) return authError

  try {
    const formData = await request.formData()
    const uploaded = formData.get('file')
    const rawAlt = formData.get('alt')

    if (rawAlt !== null && typeof rawAlt !== 'string') {
      return createErrorResponse('VALIDATION_ERROR', 'alt must be a string')
    }

    if (!uploaded || !(uploaded instanceof Blob)) {
      return createErrorResponse('VALIDATION_ERROR', 'file field is required')
    }
    if (uploaded.size === 0) {
      return createErrorResponse('VALIDATION_ERROR', 'file is empty')
    }
    if (uploaded.size > MAX_FILE_SIZE) {
      return createErrorResponse(
        'VALIDATION_ERROR',
        `File too large. Maximum size is ${MAX_FILE_SIZE / 1024 / 1024}MB`,
      )
    }

    const arrayBuffer = await uploaded.arrayBuffer()
    const file: File = {
      name: (uploaded as globalThis.File).name || `asset-${Date.now()}`,
      data: Buffer.from(arrayBuffer),
      mimetype: uploaded.type || 'application/octet-stream',
      size: uploaded.size,
    }

    const payload = await getPayloadClient()
    const asset = await payload.create({
      collection: 'course-assets',
      data: { ...(rawAlt && { alt: rawAlt }) },
      file,
    })

    return createSuccessResponse(
      {
        id: asset.id,
        filename: asset.filename ?? null,
        mimeType: asset.mimeType ?? null,
        filesize: asset.filesize ?? null,
      },
      201,
    )
  } catch (error) {
    return handleRouteError('Upload course-asset', error)
  }
}
