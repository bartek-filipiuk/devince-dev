'use client'

import { defaultLocale, locales } from '@/i18n/config'

const PREFIXED = new RegExp(`^/(${locales.join('|')})(?=/|$)`)

/**
 * The same page in the other language, with its query. The address is read at the click: the
 * layout holding this switcher stays as it is when a soft navigation changes the page, so a
 * link made on the server would lead to the page the visit started on.
 *
 * A full navigation, not next/link, for the same reason: the menu and the footer have to change.
 */
export function LanguageSwitch({ locale }: { locale: string }) {
  return (
    <div className="lang-switch">
      {locales.map((l) => {
        const prefix = l === defaultLocale ? '' : `/${l}`
        return (
          <a
            key={l}
            href={`${prefix}/`}
            onClick={(e) => {
              const { pathname, search, hash } = window.location
              e.currentTarget.href = `${prefix}${pathname.replace(PREFIXED, '') || '/'}${search}${hash}`
            }}
            aria-current={l === locale ? 'true' : undefined}
          >
            {l.toUpperCase()}
          </a>
        )
      })}
    </div>
  )
}
