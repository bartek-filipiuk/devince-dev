import type { Payload } from 'payload'

/** A course-asset id as the client may send it: a positive integer. */
export const isAssetId = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0

/** The asset exists, so a lesson write gets a 400 instead of a foreign-key 500. */
export async function courseAssetExists(payload: Payload, id: number): Promise<boolean> {
  const doc = await payload.findByID({ collection: 'course-assets', id, depth: 0, overrideAccess: true, disableErrors: true })
  return !!doc
}
