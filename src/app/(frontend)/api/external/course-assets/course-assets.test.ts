import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('../_lib/payload.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../_lib/payload.js')>()),
  getPayloadClient: vi.fn(),
}))

const TOKEN = 'test-secret-token-32-chars-long!!'
function upload(file: Blob | null, auth = true) {
  const fd = new FormData()
  if (file) fd.append('file', file, 'pakiet.zip')
  return new NextRequest('http://localhost/api/external/course-assets', {
    method: 'POST',
    headers: auth ? { authorization: `Bearer ${TOKEN}` } : {},
    body: fd,
  })
}

describe('POST /api/external/course-assets', () => {
  beforeEach(() => {
    process.env.EXTERNAL_API_TOKEN = TOKEN
    vi.clearAllMocks()
  })

  it('401 without a token, before Payload is touched', async () => {
    const { getPayloadClient } = await import('../_lib/payload.js')
    const { POST } = await import('./route.js')
    expect((await POST(upload(new Blob(['x']), false))).status).toBe(401)
    expect(getPayloadClient).not.toHaveBeenCalled()
  })

  it('400 for a missing or empty file', async () => {
    const { POST } = await import('./route.js')
    expect((await POST(upload(null))).status).toBe(400)
    expect((await POST(upload(new Blob([])))).status).toBe(400)
  })

  it('stores the file in the private course-assets collection', async () => {
    const { getPayloadClient } = await import('../_lib/payload.js')
    const create = vi.fn().mockResolvedValue({ id: 5, filename: 'pakiet.zip', mimeType: 'application/zip', filesize: 3 })
    vi.mocked(getPayloadClient).mockResolvedValue({ create } as never)
    const { POST } = await import('./route.js')
    const res = await POST(upload(new Blob(['abc'], { type: 'application/zip' })))
    expect(res.status).toBe(201)
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ collection: 'course-assets' }))
  })
})
