// ── /eat/search RECENT SEARCHES — ONE BUCKET PER ACCOUNT (T12, confidentialité) ──────────────
//
// WHAT WAS WRONG. `app/[locale]/eat/search/page.tsx` kept the recent searches under ONE
// localStorage key, `grubano_search_recents`, for the whole browser, with no identity in the key
// and none in the value. QA-A searched « Sushi »; QA-A signed out; QA-B signed in on the same
// Chrome profile and saw « Sushi » under « Recherches récentes ». B's own searches were then
// pushed onto A's list, and B's « Effacer » wiped A's history.
//
// THE OWNER IS THE STABLE ACCOUNT ID. `session.user.id` (= token.sub = Operator.id, set in
// lib/auth.ts) — never the name or the e-mail, which are display data and can change. The key
// is `grubano_search_recents.v2.u.<encoded id>` and the stored envelope REPEATS the owner, so a
// value that landed under the wrong key (hand edit, copy, an old bundle) reads EMPTY.
//
// NO HISTORY WITHOUT A KNOWN ACCOUNT. A visitor (unauthenticated), a session still loading, an
// authenticated session without a usable id: no read, no write, nothing shown. A guest bucket
// would be shared by every anonymous person on the device and would show, after a sign-out, what
// was typed before — exactly the class of leak this lot closes. Fail closed.
//
// THE LEGACY GLOBAL KEY IS NEVER READ AND IS PURGED. Its content cannot be attributed: it is the
// union of whoever searched on this browser before this lot. Adopting it into the first account
// that signs in would hand A's history to B permanently, so it is deleted, not migrated.
//
// WRITES ARE RE-VALIDATED. The page declares the owner from the live session; every write and
// every clear refuses unless the owner it was asked for IS the declared one. A handler captured
// under A and run after the session became B (late write) is refused and returns null.

export const LEGACY_RECENTS_KEY = 'grubano_search_recents'
export const RECENTS_PREFIX = 'grubano_search_recents.v2.'
export const RECENTS_MAX = 6

/** A recents owner is a raw, stable account id. There is no guest owner. */
export type RecentsOwner = string

type RecentsEnvelope = { v: 2; owner: RecentsOwner; terms: string[] }

let declaredOwner: RecentsOwner | null = null

/**
 * The recents owner a next-auth session implies — computed DURING RENDER from `useSession()`,
 * so it changes in the same render as the session (an effect would run one frame late).
 * FAIL CLOSED: null while loading, for a visitor, and for an authenticated session whose id is
 * missing, not a string, or blank.
 */
export function recentsOwner(status: string, userId?: unknown): RecentsOwner | null {
  if (status !== 'authenticated') return null
  if (typeof userId !== 'string' || userId.trim() === '') return null
  return userId
}

/** The bucket of one account. The id is encoded so no id can forge another key shape. */
export function recentsKeyFor(owner: RecentsOwner): string {
  return `${RECENTS_PREFIX}u.${encodeURIComponent(owner)}`
}

/** Declare (or un-declare with null) the account the page currently belongs to. */
export function setRecentsOwner(owner: RecentsOwner | null): void {
  if (typeof window === 'undefined') return // module state is shared across requests there
  declaredOwner = owner
}

export function getRecentsOwner(): RecentsOwner | null {
  return declaredOwner
}

/** Browser only. A missing or throwing storage is handled by each call's try/catch. */
function hasStorage(): boolean {
  return typeof window !== 'undefined'
}

function sanitize(list: unknown[]): string[] {
  const out: string[] = []
  for (const v of list) {
    if (typeof v !== 'string') continue
    const t = v.trim()
    if (!t || out.some((x) => x.toLowerCase() === t.toLowerCase())) continue
    out.push(t)
    if (out.length >= RECENTS_MAX) break
  }
  return out
}

/**
 * This account's recent searches. [] unless `owner` is the DECLARED owner, and [] for anything
 * unattributable: missing bucket, invalid JSON, a bare array (the legacy shape), an envelope that
 * names another owner, a non-array `terms`. Non-string / blank / duplicate entries are dropped.
 */
export function readRecentsFor(owner: RecentsOwner | null): string[] {
  if (!hasStorage() || !owner || owner !== declaredOwner) return []
  try {
    const raw = localStorage.getItem(recentsKeyFor(owner))
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
    const env = parsed as Partial<RecentsEnvelope>
    if (env.v !== 2 || env.owner !== owner || !Array.isArray(env.terms)) return []
    return sanitize(env.terms)
  } catch {
    return []
  }
}

/**
 * Record a submitted search for a NAMED owner (most recent first, case-insensitive dedupe,
 * capped at RECENTS_MAX). Returns the new list, or null when REFUSED (unknown or non-declared
 * owner, empty term, storage unavailable) — the caller must then change nothing.
 */
export function pushRecentFor(owner: RecentsOwner | null, term: string): string[] | null {
  if (!hasStorage() || !owner || owner !== declaredOwner) return null
  const t = typeof term === 'string' ? term.trim() : ''
  if (!t) return null
  const next = sanitize([t, ...readRecentsFor(owner)])
  try {
    const env: RecentsEnvelope = { v: 2, owner, terms: next }
    localStorage.setItem(recentsKeyFor(owner), JSON.stringify(env))
  } catch {
    /* storage full / disabled — history is a convenience */
  }
  return next
}

/** « Effacer » — removes THIS account's bucket only. false when refused. */
export function clearRecentsFor(owner: RecentsOwner | null): boolean {
  if (!hasStorage() || !owner || owner !== declaredOwner) return false
  try {
    localStorage.removeItem(recentsKeyFor(owner))
  } catch {
    /* ignore */
  }
  return true
}

/** Delete the pre-isolation global key. Never read: its content belongs to nobody provable. */
export function purgeLegacyRecents(): void {
  if (!hasStorage()) return
  try {
    localStorage.removeItem(LEGACY_RECENTS_KEY)
  } catch {
    /* ignore */
  }
}

/**
 * Does a native `storage` event (another tab) concern THIS owner's bucket? Another account's
 * bucket must not even cause a re-read. `key === null` is localStorage.clear(): re-reading is
 * safe because the read itself is owner-gated.
 */
export function recentsStorageIsMine(e: Pick<StorageEvent, 'key'>, owner: RecentsOwner | null): boolean {
  if (!owner) return false
  return e.key === null || e.key === recentsKeyFor(owner)
}

/** What the page holds in React state: the terms AND the owner they were read for. */
export type RecentsState = { owner: RecentsOwner | null; terms: string[] }
export const NO_RECENTS: string[] = Object.freeze([]) as unknown as string[]

/**
 * The page's owner effect, as ONE call: declare the owner (null un-declares, so every write is
 * refused while the identity is unknown) and return the state to hold — this owner's terms, or
 * nothing. Kept here so the effect the page runs is the code the tests execute.
 */
export function syncRecents(owner: RecentsOwner | null): RecentsState {
  setRecentsOwner(owner)
  if (owner === null) return { owner: null, terms: [] }
  return { owner, terms: readRecentsFor(owner) }
}

/**
 * THE RENDER-TIME GATE. The only list the screen may show: the state's terms if they were read
 * for the owner the CURRENT render's session implies, otherwise none. Closes the first frame
 * after A→B, before any effect has re-read the storage.
 */
export function visibleRecents(state: RecentsState, ownerNow: RecentsOwner | null): string[] {
  return ownerNow !== null && state.owner === ownerNow ? state.terms : NO_RECENTS
}

/**
 * Back/forward cache. A page restored from the bfcache resumes with the React session it had
 * when it was left, which may no longer be the cookie's. The page hides its recents on
 * `pagehide`, and on a persisted `pageshow` re-asks the server for the session: it may resume
 * only if the FRESH session still names the owner it holds. Anything else stays hidden until
 * `useSession()` itself catches up (fail closed).
 */
export function ownerAfterRestore(
  held: RecentsOwner | null,
  fresh: { user?: unknown } | null | undefined,
): RecentsOwner | null {
  if (held === null) return null
  const user = fresh && typeof fresh.user === 'object' && fresh.user !== null ? (fresh.user as { id?: unknown }) : null
  const freshOwner = recentsOwner(user ? 'authenticated' : 'unauthenticated', user?.id)
  return freshOwner === held ? held : null
}

/** Test-only: forget the declared owner between cases. */
export function __resetRecentsOwner(): void {
  declaredOwner = null
}
