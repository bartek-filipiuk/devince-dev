import { describe, it, expect } from 'vitest'
import { attachmentDisposition } from './contentDisposition'

describe('attachmentDisposition', () => {
  it('is a valid header value for Polish, quotes and CR/LF in the name', () => {
    for (const name of ['zażółć gęślą.zip', 'a"b\\c.pdf', 'x\r\nSet-Cookie: y.zip', 'plain.zip']) {
      const v = attachmentDisposition(name)
      expect(() => new Headers({ 'Content-Disposition': v })).not.toThrow()
      expect(v).not.toMatch(/[\r\n]/)
    }
    expect(attachmentDisposition('zażółć.zip')).toBe(
      `attachment; filename="za____.zip"; filename*=UTF-8''za%C5%BC%C3%B3%C5%82%C4%87.zip`,
    )
  })
})
