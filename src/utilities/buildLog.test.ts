import { describe, expect, it, vi } from 'vitest'

import {
  getBuildLogEntries,
  getCurrentlyBuilding,
  getLatestVideos,
  getPlatformStats,
} from './buildLog'

const post = (slug: string, publishedAt: string, title = slug) => ({
  slug,
  title,
  publishedAt,
})

function fakePayload({
  posts = [] as ReturnType<typeof post>[],
  projects = [] as ReturnType<typeof post>[],
  roadmapItems = [] as { title: string; status: string }[],
} = {}) {
  return {
    find: vi.fn(async ({ collection }: { collection: string }) => {
      if (collection === 'posts') return { docs: posts, totalDocs: posts.length }
      if (collection === 'projects') return { docs: projects, totalDocs: projects.length }
      if (collection === 'program') return { docs: [], totalDocs: 3 }
      throw new Error(`unexpected collection ${collection}`)
    }),
    findGlobal: vi.fn(async () => ({ items: roadmapItems })),
  }
}

describe('getBuildLogEntries', () => {
  it('merges posts and projects sorted by publishedAt desc and applies limit', async () => {
    const payload = fakePayload({
      posts: [post('p-new', '2026-07-01'), post('p-old', '2026-05-01')],
      projects: [post('proj-mid', '2026-06-01')],
    })
    const entries = await getBuildLogEntries(payload, 'pl', 2)
    expect(entries.map((e) => e.title)).toEqual(['p-new', 'proj-mid'])
    expect(entries[0]).toMatchObject({ kind: 'post', href: '/posts/p-new' })
    expect(entries[1]).toMatchObject({ kind: 'project', href: '/projects/proj-mid' })
  })

  it('skips docs without publishedAt and returns [] when nothing published', async () => {
    const payload = fakePayload({
      posts: [{ slug: 'draftish', title: 'draftish', publishedAt: '' }],
    })
    expect(await getBuildLogEntries(payload, 'pl')).toEqual([])
  })
})

describe('getLatestVideos', () => {
  it('never asks for scheduled or hidden films, nor for transcripts', async () => {
    const find = vi.fn(async (_args: unknown) => ({
      docs: [{ youtubeId: 'B_XJGgIZea4', title: 'Film', publishedAt: '2026-12-27' }],
      totalDocs: 1,
    }))
    const payload = { find, findGlobal: vi.fn() }
    expect(await getLatestVideos(payload)).toEqual([
      { youtubeId: 'B_XJGgIZea4', title: 'Film', date: '2026-12-27' },
    ])

    const args = find.mock.calls[0][0] as {
      select: object
      where: { and: [{ publishedAt: { less_than_equal: string } }, object] }
    }
    expect(Date.parse(args.where.and[0].publishedAt.less_than_equal)).toBeLessThanOrEqual(Date.now())
    expect(args.where.and[1]).toEqual({ hidden: { not_equals: true } })
    expect(Object.keys(args.select).sort()).toEqual(['publishedAt', 'title', 'youtubeId'])
  })
})

describe('getPlatformStats', () => {
  it('counts live projects and only the courses that can be bought', async () => {
    const payload = fakePayload({ projects: [post('b', '2026-07-02')] })
    expect(await getPlatformStats(payload, 'pl')).toEqual({ projectsLive: 1, coursesForSale: 3 })

    const query = payload.find.mock.calls
      .map(([args]) => args as { collection: string; where?: unknown })
      .find((args) => args.collection === 'program')
    expect(query?.where).toMatchObject({
      and: expect.arrayContaining([
        { type: { equals: 'course' } },
        { pricing: { equals: 'paid' } },
        { salesClosed: { not_equals: true } },
      ]),
    })
  })
})

describe('getCurrentlyBuilding', () => {
  it('returns the first in_progress roadmap item title', async () => {
    const payload = fakePayload({
      roadmapItems: [
        { title: 'done thing', status: 'done' },
        { title: 'wip thing', status: 'in_progress' },
      ],
    })
    expect(await getCurrentlyBuilding(payload, 'pl')).toBe('wip thing')
  })

  it('returns null when nothing is in progress', async () => {
    expect(await getCurrentlyBuilding(fakePayload(), 'pl')).toBeNull()
  })
})
