import { getCachedGlobal } from '@/utilities/getGlobals'
import Link from 'next/link'
import React from 'react'

import type { Footer, SiteSetting } from '@/payload-types'

import { ThemeSelector } from '@/providers/Theme/ThemeSelector'
import { CMSLink } from '@/components/Link'
import { Logo } from '@/components/Logo/Logo'
import { SocialLinks } from '@/components/SocialLinks'
import { ContactInfo } from '@/components/ContactInfo'
import { NewsletterForm } from '@/components/NewsletterForm'
import { defaultLocale, t, type Locale } from '@/i18n'
import { getLocalizedPath } from '@/utilities/getLocale'

export async function Footer({ locale = defaultLocale }: { locale?: Locale }) {
  const footerData = (await getCachedGlobal('footer', locale, 1)()) as Footer
  const siteSettings = (await getCachedGlobal('site-settings', locale, 1)()) as SiteSetting

  const navItems = footerData?.navItems || []
  const showSocialLinks = footerData?.showSocialLinks ?? true
  const showContactInfo = footerData?.showContactInfo ?? true
  const showNewsletter = footerData?.showNewsletter ?? true
  // Brand shown in the footer = "Devince" (same source as <title>/OG). The
  // CMS siteSettings.siteName still holds the legacy "Devins" (the company's
  // CEIDG name, which belongs only in the legal seller data), so it is not
  // used as the brand label here.
  const brand = process.env.NEXT_PUBLIC_SITE_NAME || 'Devince'

  return (
    <footer className="mt-auto border-t border-border bg-black dark:bg-card text-white">
      <div className="container py-12">
        {/* Main Footer Grid */}
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-8 mb-8">
          {/* Logo Column */}
          <div>
            <Link className="flex items-center mb-4" href={getLocalizedPath('/', locale)}>
              <Logo />
            </Link>
            <p className="text-gray-400 text-sm">{t(locale, 'footer.tagline')}</p>
          </div>

          {/* Navigation Column */}
          <div>
            <h3 className="font-semibold mb-4 text-white">{t(locale, 'footer.navigation')}</h3>
            <nav className="flex flex-col gap-2">
              {navItems.map(({ link }, i) => {
                return (
                  <CMSLink
                    className="text-gray-400 hover:text-white transition-colors"
                    key={i}
                    {...link}
                    locale={locale}
                    appearance="inline"
                  />
                )
              })}
            </nav>
          </div>

          {/* Contact Info Column */}
          {showContactInfo && siteSettings?.contact && (
            <div>
              <h3 className="font-semibold mb-4 text-white">{t(locale, 'footer.contact')}</h3>
              <ContactInfo contact={siteSettings.contact} locale={locale} />
            </div>
          )}

          {/* Newsletter Column */}
          {showNewsletter && (
            <div>
              <h3 className="font-semibold mb-4 text-white">
                {footerData?.newsletterTitle || t(locale, 'newsletter.subscribeTitle')}
              </h3>
              {footerData?.newsletterDescription && (
                <p className="text-gray-400 text-sm mb-4">
                  {footerData.newsletterDescription}
                </p>
              )}
              <NewsletterForm />
            </div>
          )}
        </div>

        {/* Bottom Row */}
        <div className="flex flex-col md:flex-row justify-between items-center gap-4 pt-8 border-t border-gray-800">
          <div className="flex items-center gap-4">
            <ThemeSelector />
            <span className="text-gray-400 text-sm">
              &copy; {new Date().getFullYear()}{' '}
              {brand}
            </span>
          </div>

          {/* Legal Links */}
          <nav className="flex items-center gap-4 text-sm">
            <Link
              className="text-gray-400 hover:text-white transition-colors"
              href={getLocalizedPath('/regulamin', locale)}
            >
              {t(locale, 'legal.terms')}
            </Link>
            <Link
              className="text-gray-400 hover:text-white transition-colors"
              href={getLocalizedPath('/polityka-prywatnosci', locale)}
            >
              {t(locale, 'legal.privacy')}
            </Link>
          </nav>

          {/* Social Links */}
          {showSocialLinks && siteSettings?.socialLinks && (
            <SocialLinks links={siteSettings.socialLinks} />
          )}
        </div>
      </div>
    </footer>
  )
}
