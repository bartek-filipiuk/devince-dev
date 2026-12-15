import { describe, it, expect } from 'vitest'
import { tCount } from './translations'

describe('tCount', () => {
  it('picks the Polish form by number', () => {
    expect([0, 1, 2, 4, 5, 12, 16, 21, 22, 23].map((n) => tCount('pl', 'courses.count.stages', n))).toEqual([
      'etapów', 'etap', 'etapy', 'etapy', 'etapów', 'etapów', 'etapów', 'etapów', 'etapy', 'etapy',
    ])
    expect([1, 3, 5].map((n) => tCount('pl', 'courses.count.phases', n))).toEqual(['faza', 'fazy', 'faz'])
  })
  it('uses singular and plural in English', () => {
    expect([1, 3].map((n) => tCount('en', 'courses.count.stages', n))).toEqual(['stage', 'stages'])
  })
})

describe('checkoutBuyKey', () => {
  it('says „Kupuję kurs” only for courses sold with that wording', async () => {
    const { checkoutBuyKey } = await import('@/app/courses-app/_lib/consentKey')
    expect(checkoutBuyKey({ slug: 'strona-bez-ai-slopu' })).toBe('courses.syllabus.buyCourse')
    expect(checkoutBuyKey({ slug: 'audyt-z-omowieniem' })).toBe('courses.syllabus.buy')
    expect(checkoutBuyKey({})).toBe('courses.syllabus.buy')
  })
})
