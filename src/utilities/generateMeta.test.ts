import { describe, expect, it } from 'vitest'
import { generateMeta } from './generateMeta'

describe('generateMeta', () => {
  it('gives the homepage a title and description of its own, not the template ones', async () => {
    const meta = await generateMeta({ doc: { title: 'Home', slug: 'home' }, locale: 'pl', path: '/' })
    expect(meta.title).toMatch(/^Sam buduję i sprzedaję aplikacje z AI \| /)
    expect(meta.description).not.toMatch(/Payload/)
    expect(JSON.stringify(meta.openGraph?.images)).toContain('/og-devince.png')
  })

  it('falls back to the document title, and lets the CMS meta title win', async () => {
    const plain = await generateMeta({ doc: { title: 'O mnie', slug: 'about' }, path: '/about' })
    expect(plain.title).toMatch(/^O mnie \| /)
    const custom = await generateMeta({ doc: { title: 'O mnie', meta: { title: 'Kim jestem' } }, path: '/about' })
    expect(custom.title).toMatch(/^Kim jestem \| /)
  })
})
