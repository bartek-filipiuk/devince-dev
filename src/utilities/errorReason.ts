/**
 * Why something failed, safe to log: a database error carries the whole query with its values in
 * `message` ("Failed query: … params: …"), so a live link or an e-mail. Its cause has the reason alone.
 */
export function errorReason(err: unknown): string {
  if (!(err instanceof Error)) return 'unknown error'
  const { cause } = err
  return cause instanceof Error ? cause.message : err.message.split(/\nparams:|Failed query:/)[0] || err.name
}
