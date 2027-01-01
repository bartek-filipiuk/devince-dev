import { describe, expect, it, vi } from 'vitest'

vi.mock('./[slug]/page', () => ({ default: () => null, generateMetadata: vi.fn(), dynamic: 'force-dynamic' }))

import HomePage from './page'

const open = (locale: string) => HomePage({ params: Promise.resolve({ locale }) })

describe('homepage route', () => {
  it('answers 404 for file-like paths that middleware lets through', async () => {
    for (const path of ['wp-login.php', 'foo.txt']) {
      await expect(open(path)).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/)
    }
  })

  it('renders for both real locales', async () => {
    await expect(open('pl')).resolves.toBeTruthy()
    await expect(open('en')).resolves.toBeTruthy()
  })
})
