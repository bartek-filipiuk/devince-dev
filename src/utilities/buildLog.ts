/**
 * Dane do bloku BuildLogHero: ostatnie wpisy "build loga" (posty + projekty),
 * statystyki platformy i aktualnie budowany element z globala roadmap.
 *
 * Payload przychodzi jako argument (DI) — testowalne bez bazy.
 * Zapytania z overrideAccess: false ⇒ tylko opublikowane dokumenty. Wyjątek: filmy
 * (kolekcja tylko dla admina) — tam filtruje visibleVideos().
 */

import type { Where } from 'payload'

import { visibleVideos } from '@/collections/Videos'

type FindResult = {
  docs: Array<{
    slug?: string | null
    title?: string | null
    publishedAt?: string | null
    youtubeId?: string | null
  }>
  totalDocs: number
}

export type BuildLogPayload = {
  find: (args: {
    collection: string
    depth?: number
    limit?: number
    locale?: string
    overrideAccess?: boolean
    sort?: string
    select?: Record<string, boolean>
    pagination?: boolean
    where?: Where
  }) => Promise<FindResult>
  findGlobal: (args: {
    slug: string
    locale?: string
    depth?: number
  }) => Promise<{ items?: Array<{ title?: string | null; status?: string | null }> | null }>
}

export type BuildLogEntry = {
  date: string
  title: string
  href: string
  kind: 'post' | 'project'
}

export type PlatformStats = {
  projectsLive: number
  coursesForSale: number
}

const RECENT = {
  depth: 0,
  overrideAccess: false,
  sort: '-publishedAt',
  select: { title: true, slug: true, publishedAt: true },
} as const

async function findRecent(
  payload: BuildLogPayload,
  collection: 'posts' | 'projects',
  locale: string,
  limit: number,
): Promise<FindResult> {
  return payload.find({ ...RECENT, collection, locale, limit })
}

export async function getBuildLogEntries(
  payload: BuildLogPayload,
  locale: string,
  limit = 4,
): Promise<BuildLogEntry[]> {
  const [posts, projects] = await Promise.all([
    findRecent(payload, 'posts', locale, limit),
    findRecent(payload, 'projects', locale, limit),
  ])

  const toEntries = (result: FindResult, kind: BuildLogEntry['kind']): BuildLogEntry[] =>
    result.docs
      .filter((d) => Boolean(d.publishedAt && d.slug && d.title))
      .map((d) => ({
        date: d.publishedAt as string,
        title: d.title as string,
        href: `/${kind === 'post' ? 'posts' : 'projects'}/${d.slug}`,
        kind,
      }))

  return [...toEntries(posts, 'post'), ...toEntries(projects, 'project')]
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, limit)
}

export type LatestVideo = { youtubeId: string; title: string; date: string }

export async function getLatestVideos(payload: BuildLogPayload, limit = 3): Promise<LatestVideo[]> {
  const { docs } = await payload.find({
    collection: 'videos',
    depth: 0,
    limit,
    overrideAccess: true,
    pagination: false,
    sort: '-publishedAt',
    // Transcripts are up to 200k characters each, so never load whole films here.
    select: { title: true, youtubeId: true, publishedAt: true },
    where: visibleVideos(),
  })
  return docs.map((d) => ({
    youtubeId: d.youtubeId as string,
    title: d.title as string,
    date: d.publishedAt as string,
  }))
}

// The query form of isProgramPurchasable(): published courses a visitor can buy
// now. Workshops, events and closed editions are programs too, so a bare count
// of the collection overstates the offer.
const COURSES_FOR_SALE: Where = {
  and: [
    { type: { equals: 'course' } },
    { pricing: { equals: 'paid' } },
    { salesClosed: { not_equals: true } },
    { or: [{ stripePriceId: { exists: true } }, { priceCents: { greater_than: 0 } }] },
  ],
}

export async function getPlatformStats(
  payload: BuildLogPayload,
  locale: string,
): Promise<PlatformStats> {
  const [projects, courses] = await Promise.all([
    // limit: 1 — interesuje nas tylko totalDocs (limit: 0 w Payload zwraca WSZYSTKIE dokumenty)
    payload.find({ collection: 'projects', locale, limit: 1, overrideAccess: false, pagination: true }),
    payload.find({
      collection: 'program',
      locale,
      limit: 1,
      overrideAccess: false,
      pagination: true,
      where: COURSES_FOR_SALE,
    }),
  ])

  return {
    projectsLive: projects.totalDocs,
    coursesForSale: courses.totalDocs,
  }
}

export async function getCurrentlyBuilding(
  payload: BuildLogPayload,
  locale: string,
): Promise<string | null> {
  const roadmap = await payload.findGlobal({ slug: 'roadmap', locale, depth: 0 })
  const wip = (roadmap.items ?? []).find((i) => i.status === 'in_progress')
  return wip?.title ?? null
}
