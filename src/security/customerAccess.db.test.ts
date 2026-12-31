/**
 * What a logged-in customer reads through Payload's own REST API, on a real database. Runs with
 * TEST_DATABASE_URI (see webhook.db.test.ts); CI does.
 */
import { randomUUID } from 'node:crypto'
import type { Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const DB = process.env.TEST_DATABASE_URI

describe.skipIf(!DB)('a customer on the REST API, real database', () => {
  let payload: Payload
  const tokens: Record<string, string> = {}
  let get: (path: string, who?: string) => Promise<{ status: number; titles: string[] }>
  const id = randomUUID()

  beforeAll(async () => {
    vi.stubEnv('DATABASE_URI', DB)
    vi.stubEnv('PAYLOAD_SECRET', 'test-only-not-a-secret')
    const { getPayload } = await import('payload')
    const { REST_GET } = await import('@payloadcms/next/routes')
    const config = (await import('@payload-config')).default
    payload = await getPayload({ config })
    const context = { disableRevalidate: true }
    const program = (title: string, _status: string) =>
      payload.create({
        collection: 'program',
        overrideAccess: true,
        context,
        data: { title, slug: title, type: 'course', pricing: 'paid', priceCents: 4700, currency: 'pln', _status } as never,
      })
    const paid = await program(`paid-${id}`, 'published')
    await program(`draft-${id}`, 'draft')
    for (const [title, _status] of [[`lesson-${id}`, 'published'], [`lesson-draft-${id}`, 'draft']])
      await payload.create({
        collection: 'lessons',
        overrideAccess: true,
        context,
        data: { title, slug: title, nr: 1, program: paid.id, _status } as never,
      })
    for (const [who, data] of Object.entries({
      stranger: { roles: ['customer'] },
      owner: { roles: ['customer'], purchases: [paid.id] },
      admin: { roles: ['admin'] },
    })) {
      const login = { email: `${who}-${id}@example.com`, password: 'test-only-1' }
      await payload.create({ collection: 'users', overrideAccess: true, data: { ...login, ...data } as never })
      tokens[who] = (await payload.login({ collection: 'users', data: login })).token!
    }
    get = async (path, who) => {
      const res = await REST_GET(config)(
        new Request(`http://localhost/api/${path}?limit=0&depth=0`, {
          headers: who ? { Authorization: `JWT ${tokens[who]}` } : {},
        }),
        { params: Promise.resolve({ slug: path.split('/') }) },
      )
      const { docs = [] } = (await res.json()) as { docs?: Array<{ title?: string; version?: { title?: string } }> }
      return {
        status: res.status,
        titles: docs.map((doc) => doc.version?.title ?? doc.title ?? '').filter((title) => title.endsWith(id)),
      }
    }
  }, 60_000)

  afterAll(async () => {
    await payload?.destroy()
    vi.unstubAllEnvs()
  })

  it('reads the versions of no collection, not even of an own course; an admin does', async () => {
    const versioned = payload.config.collections.filter((collection) => collection.versions).map(({ slug }) => slug)
    expect(versioned).toContain('lessons')
    for (const slug of versioned)
      for (const who of [undefined, 'stranger', 'owner'])
        expect([slug, who, (await get(`${slug}/versions`, who)).status]).toEqual([slug, who, 403])
    expect((await get('lessons/versions', 'admin')).titles).toContain(`lesson-${id}`)
  })

  it('reads the published lessons of an own course only', async () => {
    expect(await get('lessons')).toEqual({ status: 403, titles: [] })
    expect(await get('lessons', 'stranger')).toEqual({ status: 403, titles: [] })
    expect(await get('lessons', 'owner')).toEqual({ status: 200, titles: [`lesson-${id}`] })
    expect((await get('lessons', 'admin')).titles).toHaveLength(2)
  })

  it('sees no unpublished course', async () => {
    for (const who of [undefined, 'stranger', 'owner'])
      expect((await get('program', who)).titles).toEqual([`paid-${id}`])
    expect((await get('program', 'admin')).titles).toHaveLength(2)
  })
})
