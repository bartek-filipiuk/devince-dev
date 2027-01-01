import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// .gitignore once listed both files, so they worked locally and were missing in
// production. In CI the checkout holds only tracked files, which this relies on.
describe('public SEO files', () => {
  it('robots.txt points to the sitemap index, and the index lists both sitemaps', () => {
    expect(readFileSync('public/robots.txt', 'utf8')).toContain('Sitemap: https://devince.dev/sitemap.xml')
    const index = readFileSync('public/sitemap.xml', 'utf8')
    expect(index).toContain('/pages-sitemap.xml')
    expect(index).toContain('/posts-sitemap.xml')
  })
})
