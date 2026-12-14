/**
 * `attachment` Content-Disposition that survives any stored filename: an ASCII
 * fallback (headers must be ByteStrings, so "ł" or "ż" would throw) plus the exact
 * name as RFC 5987 `filename*`, which browsers prefer.
 */
export function attachmentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`
}
