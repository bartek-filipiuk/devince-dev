import type { Metadata } from 'next'
import type { ReactNode } from 'react'
import { headers } from 'next/headers'

import { getLocale } from '@/utilities/getLocale.server'
import { t } from '@/i18n'

import '../_shared/checkout.css'
import './app-theme.css'
import { UmamiScript } from '@/components/UmamiScript'
import { AppsNav } from './_components/Nav'
import { AppsFooter } from './_components/Footer'

export async function generateMetadata(): Promise<Metadata> {
  const locale = await getLocale()
  return {
    title: {
      default: t(locale, 'apps.meta.title'),
      template: t(locale, 'apps.meta.titleTemplate'),
    },
    description: t(locale, 'apps.meta.description'),
  }
}

// No-FOUC: read the persisted theme and apply the `light` class before paint.
// Runs in <head> so the correct theme is set before the body renders.
const NO_FOUC = `(function(){try{var t=localStorage.getItem('apps:theme');if(t==='light')document.documentElement.classList.add('light');}catch(e){}})();`

/**
 * Isolated ROOT layout for the apps subdomain. Because this repo has no
 * top-level app/layout.tsx (roots live per route tree), this <html> wrapper
 * is the root layout for every /apps-app/* route — fully isolated from
 * the main site's (frontend) layout and theme.
 */
export default async function AppsRootLayout({ children }: { children: ReactNode }) {
  const locale = await getLocale()
  const pathname = (await headers()).get('x-pathname') ?? ''

  return (
    <html lang={locale} className="dark" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: NO_FOUC }} />
        {/* The address of a download page is the key to the files: not for analytics. */}
        {pathname.includes('/download/') ? null : <UmamiScript />}
      </head>
      <body>
        <a className="skip-link" href="#main">
          {t(locale, 'apps.skip')}
        </a>
        <AppsNav locale={locale} />
        <main id="main">{children}</main>
        <AppsFooter locale={locale} />
      </body>
    </html>
  )
}
