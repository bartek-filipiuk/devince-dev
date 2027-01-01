import { expect, it } from 'vitest'
import { errorReason } from './errorReason'

it('gives the reason of a database error without the values of the query', () => {
  const query = 'Failed query: insert into "claim_grants" values ($1)\nparams: secret-token,a@b.pl'
  expect(errorReason(new Error(query, { cause: new Error('connection lost') }))).toBe('connection lost')
  expect(errorReason(new Error(query))).toBe('Error')
  expect(errorReason(new Error('DOWNLOAD_TOKEN_SECRET is not set'))).toBe('DOWNLOAD_TOKEN_SECRET is not set')
  expect(errorReason('x')).toBe('unknown error')
})
