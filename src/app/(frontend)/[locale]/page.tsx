import React from 'react'
import { notFound } from 'next/navigation'
import { isValidLocale } from '@/i18n'
import PageTemplate, { generateMetadata, dynamic } from './[slug]/page'

// Middleware lets file-like paths (/robots.txt, /wp-login.php) through without a
// locale rewrite, so they land here with the file name as `locale`. Without this
// check every one of them served the homepage with a 200.
export default async function HomePage(props: { params: Promise<{ locale: string }> }) {
  const { locale } = await props.params
  if (!isValidLocale(locale)) notFound()
  return <PageTemplate {...props} />
}

export { generateMetadata, dynamic }
