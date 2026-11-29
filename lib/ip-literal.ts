// ── R33-B — pure, dependency-free IP literal validation ───────────────────────
// No `net` / Node built-in: lib/rate-limit.ts imports this, and that module must
// stay importable from any runtime it is pulled into (Node route handlers,
// NextAuth authorize(), and anything bundled for the edge in the future).
// Syntax only (RFC 4291 §2.2 text forms + RFC 5952 tolerance); no zone ids, no
// brackets, no ports, no prefix lengths — a header that carries any of those is
// not "a single IP literal" and must be rejected by the caller.

const IPV4_OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)'
const IPV4_RE = new RegExp(`^${IPV4_OCTET}(?:\\.${IPV4_OCTET}){3}$`)
const HEXTET_RE = /^[0-9a-f]{1,4}$/i

export function isIPv4Literal(s: string): boolean {
  return IPV4_RE.test(s)
}

/** Strict IPv6 text-form check: 8 hextets, or fewer with exactly one "::"
 *  standing for ≥ 1 zero group; an optional dotted IPv4 tail counts as 2. */
export function isIPv6Literal(s: string): boolean {
  if (typeof s !== 'string' || s.length < 2 || s.length > 45) return false
  const parts = s.split('::')
  if (parts.length > 2) return false

  const side = (chunk: string): string[] | null => (chunk === '' ? [] : chunk.split(':'))
  const head = side(parts[0])
  const tail = parts.length === 2 ? side(parts[1]) : []
  if (!head || !tail) return false

  const groups = [...head, ...tail]
  let count = 0
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i]
    const isLast = i === groups.length - 1
    if (HEXTET_RE.test(g)) { count += 1; continue }
    // Dotted IPv4 only as the very last group of the whole address.
    if (isLast && (parts.length === 1 || tail.length > 0) && IPV4_RE.test(g)) { count += 2; continue }
    return false // empty group (":::", leading/trailing single ':'), bad chars, 5+ hex digits
  }
  return parts.length === 2 ? count <= 7 : count === 8
}

export function isIPLiteral(s: string): boolean {
  return isIPv4Literal(s) || isIPv6Literal(s)
}
