import { describe, it, expect } from 'vitest'
import { tCount } from './translations'

describe('tCount', () => {
  it('picks the Polish form by number', () => {
    expect([1, 2, 4, 5, 12, 16, 22, 23].map((n) => tCount('pl', 'courses.count.stages', n))).toEqual([
      'etap', 'etapy', 'etapy', 'etapów', 'etapów', 'etapów', 'etapy', 'etapy',
    ])
    expect([1, 3, 5].map((n) => tCount('pl', 'courses.count.phases', n))).toEqual(['faza', 'fazy', 'faz'])
  })
  it('uses singular and plural in English', () => {
    expect([1, 3].map((n) => tCount('en', 'courses.count.stages', n))).toEqual(['stage', 'stages'])
  })
})
