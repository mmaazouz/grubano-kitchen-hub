import { describe, it, expect, beforeEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { runRecentsScenarios, type Harness, type Tab, type Session, type Fresh } from './helpers/search-recents-scenarios'

// ── T12 — CROSS-ACCOUNT RECENT SEARCHES ON /eat/search (P1 confidentialité) ────────────────
//
// WHAT WAS WRONG (staging 567d0414, campagne de 30 tests humains). The page kept the recent
// searches under ONE localStorage key, `grubano_search_recents`, global to the Chrome profile:
// QA-A's searches were listed under QA-B after a change of account.
//
// HOW IT IS PROVEN.
//   1. The shared scenarios (QA-A→QA-B, QA-B→QA-A, sign-out, Back + bfcache, two tabs, legacy and
//      corrupted storage, late writes) run the REAL lib/eat-search-recents against an in-memory
//      localStorage, wired exactly as the page wires it — "a tab" is its own module instance
//      (vi.resetModules), so the declared owner is per tab like in a browser.
//   2. Source pins prove the page IS wired that way (render-time gate, identity-keyed effect,
//      re-validated writes, bfcache handlers, no direct storage access, no legacy key).
//   3. Library cases pin the edges (encoding, refusals, event filtering).

class MemStorage {
  private m = new Map<string, string>()
  get length(): number { return this.m.size }
  key(i: number): string | null { return Array.from(this.m.keys())[i] ?? null }
  getItem(k: string): string | null { return this.m.has(k) ? (this.m.get(k) as string) : null }
  setItem(k: string, v: string): void { this.m.set(k, String(v)) }
  removeItem(k: string): void { this.m.delete(k) }
  clear(): void { this.m.clear() }
  keys(): string[] { return Array.from(this.m.keys()) }
}
const local = new MemStorage()
;(globalThis as { window?: unknown }).window = new EventTarget()
;(globalThis as { localStorage?: unknown }).localStorage = local

type Lib = typeof import('@/lib/eat-search-recents')

/** One mounted search page, calling the library exactly as app/[locale]/eat/search/page.tsx. */
function mountPage(lib: Lib): Tab {
  let ownerNow: string | null = null
  let state: { owner: string | null; terms: string[] } = { owner: null, terms: [] }
  lib.purgeLegacyRecents() // useEffect(() => purgeLegacyRecents(), [])
  let effectOwner: string | null = null
  let effectRan = false
  let generation = 0 // `alive`: a cleanup bumps it, a late callback of an older effect is dropped
  const runOwnerEffect = () => {
    generation += 1
    state = lib.syncRecents(ownerNow)
    effectOwner = ownerNow
    effectRan = true
  }
  const submitFor = (owner: string | null) => (term: string) => {
    const tt = term.trim()
    if (tt && owner !== null) {
      const next = lib.pushRecentFor(owner, tt)
      if (next !== null) state = { owner, terms: next }
    }
  }
  const view = () => lib.visibleRecents(state, ownerNow)
  return {
    setSession(s: Session) {
      ownerNow = lib.recentsOwner(s.status, s.id)
      const firstFrame = view()
      if (!effectRan || ownerNow !== effectOwner) runOwnerEffect() // deps: [recentsOwnerNow]
      return firstFrame
    },
    view,
    submit: (term) => submitFor(ownerNow)(term),
    captureSubmit: () => submitFor(ownerNow),
    clear() {
      if (lib.clearRecentsFor(ownerNow)) state = { owner: ownerNow, terms: [] }
    },
    storageEvent(key) {
      const owner = effectOwner
      if (owner !== null && lib.recentsStorageIsMine({ key }, owner)) state = lib.syncRecents(owner)
    },
    pagehide() {
      if (effectOwner === null) return
      lib.setRecentsOwner(null)
      state = { owner: null, terms: [] }
    },
    async pageshow(fresh: Fresh | Error) {
      return this.pageshowPending()(fresh as Fresh).catch(() => undefined)
    },
    pageshowPending() {
      const owner = effectOwner
      const gen = generation
      if (owner === null) return async () => undefined
      lib.setRecentsOwner(null)
      state = { owner: null, terms: [] }
      return async (fresh: Fresh | Error) => {
        try {
          const f = fresh instanceof Error ? await Promise.reject(fresh) : await Promise.resolve(fresh)
          const alive = gen === generation
          if (alive && lib.ownerAfterRestore(owner, f) === owner) state = lib.syncRecents(owner)
        } catch { /* stay hidden: fail closed */ }
      }
    },
  }
}

const tabLib = new WeakMap<Tab, Lib>()

runRecentsScenarios('FIXED (lib/eat-search-recents)', (): Harness => ({
  storage: local,
  legacyKey: 'grubano_search_recents',
  async openTab() {
    vi.resetModules()
    const lib = await import('@/lib/eat-search-recents')
    const t = mountPage(lib)
    tabLib.set(t, lib)
    return t
  },
  remount(tab) {
    const lib = tabLib.get(tab) as Lib
    const t = mountPage(lib)
    tabLib.set(t, lib)
    return t
  },
}))

// ══ Library edges ═════════════════════════════════════════════════════════════════════════
describe('T12 recents — library edges', () => {
  let lib: Lib
  beforeEach(async () => {
    local.clear()
    vi.resetModules()
    lib = await import('@/lib/eat-search-recents')
  })

  it('the key is the v2 prefix + the ENCODED id; the value repeats the owner', () => {
    lib.setRecentsOwner('a/b.c')
    expect(lib.pushRecentFor('a/b.c', 'Sushi')).toEqual(['Sushi'])
    expect(local.keys()).toEqual(['grubano_search_recents.v2.u.a%2Fb.c'])
    expect(JSON.parse(local.getItem('grubano_search_recents.v2.u.a%2Fb.c') as string))
      .toEqual({ v: 2, owner: 'a/b.c', terms: ['Sushi'] })
  })

  it('every write and clear is refused unless the owner is the DECLARED one', () => {
    expect(lib.pushRecentFor('A', 'x')).toBeNull()      // nobody declared
    lib.setRecentsOwner('B')
    expect(lib.pushRecentFor('A', 'x')).toBeNull()      // someone else declared
    expect(lib.clearRecentsFor('A')).toBe(false)
    expect(lib.readRecentsFor('A')).toEqual([])
    expect(lib.pushRecentFor(null, 'x')).toBeNull()
    expect(lib.pushRecentFor('B', '   ')).toBeNull()    // empty term
    expect(local.keys()).toEqual([])
  })

  it('a read is refused for a non-declared owner EVEN WHEN that owner\'s bucket exists', () => {
    lib.setRecentsOwner('A'); lib.pushRecentFor('A', 'secret-A')
    expect(lib.readRecentsFor('A')).toEqual(['secret-A']) // positive control: seeded and readable
    lib.setRecentsOwner('B')
    expect(lib.readRecentsFor('A')).toEqual([])
    lib.setRecentsOwner(null)
    expect(lib.readRecentsFor('A')).toEqual([])
    expect(local.getItem(lib.recentsKeyFor('A'))).toContain('secret-A') // refused, not destroyed
  })

  it('« Effacer » removes only the declared account\'s bucket', () => {
    lib.setRecentsOwner('A'); lib.pushRecentFor('A', 'a')
    lib.setRecentsOwner('B'); lib.pushRecentFor('B', 'b')
    expect(lib.clearRecentsFor('B')).toBe(true)
    expect(local.keys()).toEqual([lib.recentsKeyFor('A')])
  })

  it('storage events: own key and clear() only; nothing for an unknown owner', () => {
    expect(lib.recentsStorageIsMine({ key: lib.recentsKeyFor('A') }, 'A')).toBe(true)
    expect(lib.recentsStorageIsMine({ key: null }, 'A')).toBe(true)
    expect(lib.recentsStorageIsMine({ key: lib.recentsKeyFor('B') }, 'A')).toBe(false)
    expect(lib.recentsStorageIsMine({ key: 'grubano_search_recents' }, 'A')).toBe(false)
    expect(lib.recentsStorageIsMine({ key: null }, null)).toBe(false)
  })

  it('ownerAfterRestore resumes only on the same fresh id', () => {
    expect(lib.ownerAfterRestore('A', { user: { id: 'A' } })).toBe('A')
    expect(lib.ownerAfterRestore('A', { user: { id: 'B' } })).toBeNull()
    expect(lib.ownerAfterRestore('A', { user: {} })).toBeNull()
    expect(lib.ownerAfterRestore('A', null)).toBeNull()
    expect(lib.ownerAfterRestore(null, { user: { id: 'A' } })).toBeNull()
  })

  it('no window (server render): nothing declared, nothing read', () => {
    const w = (globalThis as { window?: unknown }).window
    try {
      lib.setRecentsOwner('A'); lib.pushRecentFor('A', 'seed')
      delete (globalThis as { window?: unknown }).window
      expect(lib.readRecentsFor('A')).toEqual([])
      expect(lib.pushRecentFor('A', 'x')).toBeNull()
    } finally {
      ;(globalThis as { window?: unknown }).window = w
    }
  })
})

// ══ Source pins — the page is wired the way the scenarios run it ═════════════════════════════
describe('T12 recents — /eat/search page wiring (source)', () => {
  const ROOT = path.resolve(__dirname, '..')
  const src = readFileSync(path.join(ROOT, 'app/[locale]/eat/search/page.tsx'), 'utf8').replace(/\r\n/g, '\n')
  const code = src.split('\n').filter((l) => !/^\s*(\/\/|\/\*\*?|\*)/.test(l)).join('\n')
  const lines = (re: RegExp) => code.split('\n').filter((l) => re.test(l)).map((l) => l.trim())

  it('no direct Web Storage access and no legacy key left in the page', () => {
    expect(code).not.toMatch(/localStorage|sessionStorage/)
    expect(src).not.toMatch(/'grubano_search_recents'/)
    expect(code).not.toMatch(/\b(readRecents|pushRecent|clearRecents)\(/)
  })

  it('the owner is the stable session id, resolved during render', () => {
    expect(code).toContain('const favLiveUserId = (favSession?.user as { id?: string } | undefined)?.id')
    expect(code).toContain('const recentsOwnerNow = recentsOwner(favSessionStatus, favLiveUserId)')
    expect(lines(/recentsOwner\(/)).toEqual(['const recentsOwnerNow = recentsOwner(favSessionStatus, favLiveUserId)'])
    expect(code).not.toMatch(/recentsOwner\([^)]*(email|name)/)
  })

  it('the ONLY list rendered is the render-time gated one', () => {
    expect(code).toContain('const recents = visibleRecents(recentsState, recentsOwnerNow)')
    // every line that touches the raw state is enumerated — a new reader fails here
    expect(lines(/recentsState\b/)).toEqual([
      'const [recentsState, setRecentsState] = useState<RecentsState>(EMPTY_RECENTS)',
      'const recents = visibleRecents(recentsState, recentsOwnerNow)',
    ])
    expect(lines(/recents\.map\(/)).toEqual(['{recents.map((term) => ('])
  })

  it('the owner effect is keyed on the identity and starts by declaring it', () => {
    const at = code.indexOf('setRecentsState(syncRecents(recentsOwnerNow))')
    expect(at).toBeGreaterThan(-1)
    const end = code.indexOf('}, [recentsOwnerNow /* recents-owner-deps */])', at)
    expect(end).toBeGreaterThan(at)
    const body = code.slice(at, end)
    expect(body).toMatch(/if \(recentsOwnerNow === null\) return/)
    expect(body).toMatch(/if \(recentsStorageIsMine\(e, owner\)\) setRecentsState\(syncRecents\(owner\)\)/)
    expect(body).toMatch(/window\.addEventListener\('pagehide', onHide\)/)
    expect(body).toMatch(/window\.addEventListener\('pageshow', onShow\)/)
    expect(body).toMatch(/flushSync\(\(\) => setRecentsState\(EMPTY_RECENTS\)\)/)
    expect(body).toMatch(/if \(!e\.persisted\) return\n\s*setRecentsOwner\(null\)\n\s*setRecentsState\(EMPTY_RECENTS\)/)
    expect(body).toMatch(/if \(recentsLive && ownerAfterRestore\(owner, fresh\) === owner\) setRecentsState\(syncRecents\(owner\)\)/)
    expect(code.slice(end - 400, end)).toMatch(/return \(\) => \{\n\s*recentsLive = false/)
    expect(body).toMatch(/window\.removeEventListener\('storage', onStore\)/)
    expect(code).toContain('useEffect(() => purgeLegacyRecents(), [])')
  })

  it('submit and « Effacer » go through the re-validating library calls', () => {
    expect(code).toMatch(/if \(tt && recentsOwnerNow !== null\) \{\n\s*const next = pushRecentFor\(recentsOwnerNow, tt\)\n\s*if \(next !== null\) setRecentsState\(\{ owner: recentsOwnerNow, terms: next \}\)/)
    expect(code).toContain('if (clearRecentsFor(recentsOwnerNow)) setRecentsState({ owner: recentsOwnerNow, terms: [] })')
    expect(lines(/setRecentsState\(/).length).toBe(7)
  })

  it('favourites, results gate and navigation are untouched by this lot', () => {
    expect(code).toContain('const favs = favsOwner !== null && favsState.owner === favsOwner ? favsState.ids : NO_FAVS')
    expect(code).toContain('const results = rowsAreMine ? resultState.rows : NO_ROWS')
    expect(code).toMatch(/router\.push\(tt \? `\/eat\/search\?q=\$\{encodeURIComponent\(tt\)\}` : '\/eat\/search'\)/)
  })
})
