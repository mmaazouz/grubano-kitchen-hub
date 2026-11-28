import { isIP } from 'net'

// ── R33 — bounded, per-process sliding-window limiter for /api/partners/register ──
// Replaces the route-local Map whose opportunistic prune (a) never bounded the
// number of keys still inside the window and (b) re-scanned the WHOLE map on
// every request once it held > 2000 entries (quadratic CPU, event-loop stall).
//
// Invariant: the Map is kept in ascending order of each key's LAST RECORDED hit
// (a recorded hit moves the key to the end; a refused hit does not move it).
// Hence expired keys always form a PREFIX of the iteration order, and the first
// key is the least-recently-active one. Consequences:
//   • expiry sweep = drop from the front until the first live key → amortised O(1);
//   • hard cap     = evict from the front → memory is bounded by maxKeys entries,
//     each holding at most `max` timestamps and a key of bounded length.
// Eviction can only forget the least-recently-active bucket after `maxKeys` newer
// distinct keys were seen in the window — an attacker able to mint that many
// keys already escapes any per-key quota, so the cap trades nothing real away.
// Still per process: a restart or another Passenger process starts empty.

export interface SlidingWindowLimiter {
  /** Records a hit for `key`; returns true (refuse) when the key is over quota. */
  hit(key: string, now?: number): boolean
  size(): number
  reset(): void
  /** Test-only introspection. */
  __keys(): string[]
}

export function createSlidingWindowLimiter(opts: {
  max: number
  windowMs: number
  maxKeys: number
}): SlidingWindowLimiter {
  const { max, windowMs, maxKeys } = opts
  const map = new Map<string, number[]>()

  function sweepExpired(now: number) {
    // Only the front is inspected: ordered by last hit, everything after the
    // first live key is at least as recent. No full-map copy or scan.
    while (map.size > 0) {
      const [k, v] = map.entries().next().value as [string, number[]]
      if (now - v[v.length - 1] >= windowMs) map.delete(k)
      else break
    }
  }

  return {
    hit(key, now = Date.now()) {
      sweepExpired(now)
      const hits = (map.get(key) ?? []).filter((t) => now - t < windowMs)
      if (hits.length >= max) {
        map.set(key, hits) // existing key: position (last recorded hit) unchanged
        return true
      }
      hits.push(now)
      map.delete(key) // move to the end: most recently active
      map.set(key, hits)
      while (map.size > maxKeys) {
        const oldest = map.keys().next().value as string
        map.delete(oldest)
      }
      return false
    },
    size: () => map.size,
    reset: () => map.clear(),
    __keys: () => Array.from(map.keys()),
  }
}

// ── Bucket key normalisation ──────────────────────────────────────────────────
// Takes the ALREADY-RESOLVED client address (lib/rate-limit resolveClientIp — the
// trust strategy is NOT changed here) and maps equivalent spellings of one
// network origin to one bucket:
//   • IPv4, optional ":port" stripped;
//   • IPv4-mapped IPv6 (::ffff:a.b.c.d) → the IPv4;
//   • IPv6 (brackets / port / zone stripped) → its /64 prefix — a single
//     subscriber is routinely delegated a whole /64, so per-address buckets let
//     one host rotate through 2^64 fresh quotas;
//   • 'unknown' kept as the shared bucket;
//   • anything else → 'raw:' + first 64 chars, so an oversized forged value can
//     never be stored verbatim (memory per key stays bounded).
const MAX_RAW_KEY = 64

function expandIPv6(ip: string): number[] | null {
  let s = ip
  const v4 = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s)
  if (v4) {
    const o = v4.slice(2, 6).map(Number)
    s = `${v4[1]}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`
  }
  const halves = s.split('::')
  if (halves.length > 2) return null
  const head = halves[0] ? halves[0].split(':') : []
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0
  if (fill < 0) return null
  const groups = [...head, ...Array<string>(fill).fill('0'), ...tail]
  if (groups.length !== 8) return null
  const nums = groups.map((g) => parseInt(g, 16))
  return nums.every((x) => Number.isInteger(x) && x >= 0 && x <= 0xffff) ? nums : null
}

export function normalizeIpKey(raw: string): string {
  let s = (raw ?? '').trim().toLowerCase()
  if (s === '' || s === 'unknown') return 'unknown'

  const v4port = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.exec(s)
  if (v4port) s = v4port[1]
  if (isIP(s) === 4) return s

  const bracket = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(s)
  if (bracket) s = bracket[1]
  s = s.replace(/%.*$/, '') // zone id (fe80::1%eth0)
  if (isIP(s) === 6) {
    const g = expandIPv6(s)
    if (g) {
      if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
        return `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`
      }
      return 'v6/64:' + g.slice(0, 4).map((x) => x.toString(16)).join(':')
    }
  }
  return 'raw:' + s.slice(0, MAX_RAW_KEY)
}

// ── The route's limiter: 5 submissions / client / hour (unchanged policy) ─────
export const PARTNER_REGISTER_RATE_MAX = 5
export const PARTNER_REGISTER_RATE_WINDOW_MS = 60 * 60 * 1000
// 10 000 live buckets × (≤ 5 timestamps + key ≤ ~70 chars) stays well under a
// few MB, far above any legitimate hourly partner-signup volume.
export const PARTNER_REGISTER_MAX_KEYS = 10_000

export const partnerRegisterLimiter = createSlidingWindowLimiter({
  max: PARTNER_REGISTER_RATE_MAX,
  windowMs: PARTNER_REGISTER_RATE_WINDOW_MS,
  maxKeys: PARTNER_REGISTER_MAX_KEYS,
})
