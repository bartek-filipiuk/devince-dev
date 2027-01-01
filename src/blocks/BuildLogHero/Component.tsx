import React from 'react'
import Image from 'next/image'
import Link from 'next/link'

import type { BuildLogHeroBlock as BuildLogHeroProps } from '@/payload-types'
import { defaultLocale, t, tCount, type Locale } from '@/i18n'

import { CMSLink } from '@/components/Link'
import RichText from '@/components/RichText'
import configPromise from '@payload-config'
import { getPayload } from 'payload'
import { getLocalizedPath } from '@/utilities/getLocale'
import {
  getBuildLogEntries,
  getCurrentlyBuilding,
  getLatestVideos,
  getPlatformStats,
  type BuildLogPayload,
} from '@/utilities/buildLog'

/**
 * BuildLogHero Block - Server Component
 *
 * Hero "Build Log": asymetryczny headline + panel z ostatnimi
 * wpisami (Posts/Projects/Roadmap), pod nim ostatnie filmy z YouTube (Videos)
 * + zdanie z liczbami platformy.
 * Struktura tutaj, wygląd w theme.css (sekcja 24):
 * - .blh-section / .blh-inner / .blh-eyebrow / .blh-headline / .blh-lede / .blh-ctas
 * - .blh-log / .blh-log-bar / .blh-log-body / .blh-log-row / .blh-log-date / .blh-log-msg
 * - .blh-side / .blh-video / .blh-video-thumb / .blh-video-title
 * - .blh-facts
 */
export const BuildLogHeroBlock: React.FC<BuildLogHeroProps & { locale?: Locale }> = async ({
  eyebrow,
  headline,
  lede,
  primaryCTA,
  secondaryCTA,
  showLog,
  showStats,
  customStatLabel,
  customStatValue,
  locale = defaultLocale,
}) => {
  // ponytail: Payload's `find`/`findGlobal` types collection slugs as a literal
  // union; buildLog.ts's DI-friendly BuildLogPayload types them as `string` (so
  // it stays testable without a real Payload instance). Structural cast bridges
  // the two — same pattern already used at src/app/(frontend)/api/stripe/webhook/route.ts.
  const payload = (await getPayload({ config: configPromise })) as unknown as BuildLogPayload

  const [entries, stats, building, videos] = await Promise.all([
    showLog ? getBuildLogEntries(payload, locale, 4) : Promise.resolve([]),
    showStats ? getPlatformStats(payload, locale) : Promise.resolve(null),
    showLog ? getCurrentlyBuilding(payload, locale) : Promise.resolve(null),
    showLog ? getLatestVideos(payload) : Promise.resolve([]),
  ])

  const fmtDate = (iso: string) =>
    new Intl.DateTimeFormat(locale === 'pl' ? 'pl-PL' : 'en-US', {
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(iso))

  const facts = [
    stats &&
      `${stats.projectsLive} ${tCount(locale, 'hero.count.projects', stats.projectsLive)}, ${stats.coursesForSale} ${tCount(locale, 'hero.count.courses', stats.coursesForSale)}.`,
    showStats && customStatLabel && customStatValue && `${customStatLabel}: ${customStatValue}.`,
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <section className="blh-section hero-section">
      <div className="hero-background" aria-hidden="true" />
      <div className="container">
        <div className="blh-inner">
          <div className="blh-main">
            {eyebrow && <p className="blh-eyebrow">{eyebrow}</p>}
            <h1 className="blh-headline hero-headline">{headline}</h1>
            {lede && (
              <div className="blh-lede">
                <RichText data={lede} enableGutter={false} />
              </div>
            )}
            <div className="blh-ctas">
              {primaryCTA?.label && (
                <CMSLink {...primaryCTA} locale={locale} className="hero-cta-primary" />
              )}
              {secondaryCTA?.label && (
                <CMSLink {...secondaryCTA} locale={locale} className="hero-cta-secondary" />
              )}
            </div>
          </div>

          {showLog && (
            <div className="blh-side">
              <aside className="blh-log" aria-label={t(locale, 'hero.recent')}>
                <div className="blh-log-bar">
                  <span>{t(locale, 'hero.recent')}</span>
                </div>
                <div className="blh-log-body">
                  {building && (
                    <div className="blh-log-row">
                      <span className="blh-log-date blh-log-live">●</span>
                      <span className="blh-log-msg">
                        <b>{building}</b> <span className="blh-log-live">{t(locale, 'hero.building')}…</span>
                      </span>
                    </div>
                  )}
                  {entries.map((entry) => (
                    <Link
                      key={entry.href}
                      href={getLocalizedPath(entry.href, locale)}
                      className="blh-log-row"
                    >
                      <span className="blh-log-date">{fmtDate(entry.date)}</span>
                      <span className="blh-log-msg">
                        <b>{entry.title}</b>
                      </span>
                    </Link>
                  ))}
                </div>
              </aside>

              {videos.length > 0 && (
                <aside className="blh-log" aria-label={t(locale, 'hero.videos')}>
                  <div className="blh-log-bar">
                    <span>{t(locale, 'hero.videos')}</span>
                  </div>
                  <div className="blh-log-body">
                    {videos.map((video) => (
                      <a
                        key={video.youtubeId}
                        href={`https://youtu.be/${video.youtubeId}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="blh-video"
                      >
                        {/* Through the image optimizer, so loading the page does not
                            send the visitor's IP address to Google. */}
                        <Image
                          src={`https://i.ytimg.com/vi/${video.youtubeId}/mqdefault.jpg`}
                          alt=""
                          width={160}
                          height={90}
                          className="blh-video-thumb"
                        />
                        <span>
                          <b className="blh-video-title">{video.title}</b>
                          <span className="blh-log-date">{fmtDate(video.date)}</span>
                        </span>
                      </a>
                    ))}
                  </div>
                </aside>
              )}
            </div>
          )}
        </div>

        {facts && <p className="blh-facts">{facts}</p>}
      </div>
    </section>
  )
}
