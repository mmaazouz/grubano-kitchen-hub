import { describe, it, expect, beforeEach } from 'vitest'

// ── T12 — SHARED BEHAVIOURAL SCENARIOS FOR /eat/search RECENT SEARCHES ──────────────────────
//
// The scenarios drive a "tab" through the interface below: a session change, a render, a
// submitted search, « Effacer », a storage event from another tab, pagehide / pageshow. They are
// written once and run against:
//   · the FIXED wiring (tests/eat-search-recents-account-isolation.test.ts), which calls the real
//     lib/eat-search-recents exactly as app/[locale]/eat/search/page.tsx does (pinned on source);
//   · the ORIGINAL code of release 567d0414, extracted verbatim from git, to prove that the same
//     scenarios FAIL before the fix (baseline demonstration, not committed).
//
// The repo has no DOM harness (vitest `environment: 'node'`), so a "render" is the value the page
// computes during render, and an "effect" is the code the page runs in its effect.

export type Session = { status: 'loading' | 'authenticated' | 'unauthenticated'; id?: unknown }
export type Fresh = { user?: { id?: unknown } | null } | null

export interface Tab {
  /** A session change: returns the FIRST FRAME (before effects), then runs the effects. */
  setSession(s: Session): string[]
  /** What the idle view lists under « Recherches récentes » right now. */
  view(): string[]
  /** A search submitted from the page (field, recent row, all-restaurants row). */
  submit(term: string): void
  /** The submit handler captured by THIS render — to fire later (late write). */
  captureSubmit(): (term: string) => void
  /** « Effacer » */
  clear(): void
  /** A native `storage` event raised by another tab writing `key`. */
  storageEvent(key: string | null): void
  /** Leaving the page into the back/forward cache. */
  pagehide(): void
  /** Restored from the back/forward cache; `fresh` is what the server says the session is. */
  pageshow(fresh: Fresh | Error): Promise<void>
  /** Restored from the bfcache, the server answer arriving LATER (call the returned function). */
  pageshowPending(): (fresh: Fresh) => Promise<void>
}

export interface Harness {
  /** The shared localStorage of the Chrome profile. */
  storage: { clear(): void; keys(): string[]; getItem(k: string): string | null; setItem(k: string, v: string): void }
  /** A freshly mounted search page in a NEW tab (own module instance), sharing the storage. */
  openTab(): Promise<Tab>
  /** A freshly mounted search page in an EXISTING tab (same module instance) — e.g. Back. */
  remount(tab: Tab): Tab
  legacyKey: string
}

const A: Session = { status: 'authenticated', id: 'cl-qa-a-0001' }
const B: Session = { status: 'authenticated', id: 'cl-qa-b-0002' }
const OUT: Session = { status: 'unauthenticated' }
const LOADING: Session = { status: 'loading' }

export function runRecentsScenarios(label: string, makeHarness: () => Harness): void {
  describe(`T12 recents — ${label}`, () => {
    let h: Harness
    beforeEach(() => {
      h = makeHarness()
      h.storage.clear()
    })

    const allValues = () => h.storage.keys().map((k) => h.storage.getItem(k) ?? '').join('\n')

    // ── QA-A → QA-B ──────────────────────────────────────────────────────────────────────
    it('S1 QA-A → QA-B (sign-out, sign-in, new visit): B sees none of A\'s searches', async () => {
      const t = await h.openTab()
      t.setSession(A)
      t.submit('Sushi')
      t.submit('Pizza margherita')
      expect(t.view()).toEqual(['Pizza margherita', 'Sushi'])
      t.setSession(OUT)
      const b = h.remount(t)
      expect(b.setSession(B)).toEqual([])
      expect(b.view()).toEqual([])
      b.submit('Burger')
      expect(b.view()).toEqual(['Burger'])
    })

    it('S1b … and A\'s history is intact afterwards, not polluted by B', async () => {
      const t = await h.openTab()
      t.setSession(A)
      t.submit('Sushi')
      t.setSession(OUT)
      const b = h.remount(t)
      b.setSession(B)
      b.submit('Burger')
      b.setSession(OUT)
      const a = h.remount(b)
      a.setSession(A)
      expect(a.view()).toEqual(['Sushi'])
    })

    // ── QA-B → QA-A ──────────────────────────────────────────────────────────────────────
    it('S2 QA-B → QA-A: A sees none of B\'s searches, and B\'s « Effacer » does not wipe A', async () => {
      const t = await h.openTab()
      t.setSession(A)
      t.submit('Sushi')
      t.setSession(OUT)
      const b = h.remount(t)
      b.setSession(B)
      b.submit('Tacos')
      b.clear()
      expect(b.view()).toEqual([])
      b.setSession(OUT)
      const a = h.remount(b)
      a.setSession(A)
      expect(a.view()).toEqual(['Sushi'])
      expect(a.view()).not.toContain('Tacos')
    })

    it('S3 A → B in the SAME mount (session broadcast): no frame shows A\'s list under B', async () => {
      const t = await h.openTab()
      t.setSession(A)
      t.submit('Sushi')
      const first = t.setSession(B)
      expect(first).toEqual([])
      expect(t.view()).toEqual([])
    })

    // ── sign-out ─────────────────────────────────────────────────────────────────────────
    it('S4 sign-out in the same mount: the list disappears on the first frame', async () => {
      const t = await h.openTab()
      t.setSession(A)
      t.submit('Sushi')
      expect(t.setSession(OUT)).toEqual([])
      expect(t.view()).toEqual([])
    })

    it('S4b signed out: a search is NOT recorded anywhere, and nothing is shown', async () => {
      const t = await h.openTab()
      t.setSession(OUT)
      t.submit('Kebab')
      expect(t.view()).toEqual([])
      expect(allValues()).not.toContain('Kebab')
    })

    it('S4c after sign-out a NEW visitor visit shows nothing of A', async () => {
      const t = await h.openTab()
      t.setSession(A)
      t.submit('Sushi')
      t.setSession(OUT)
      const g = h.remount(t)
      expect(g.setSession(OUT)).toEqual([])
      expect(g.view()).toEqual([])
    })

    it('S5 identity unknown (loading, id missing/blank/non-string): no read, no write', async () => {
      const t = await h.openTab()
      t.setSession(A)
      t.submit('Sushi')
      for (const s of [LOADING, { status: 'authenticated' }, { status: 'authenticated', id: '' },
        { status: 'authenticated', id: '   ' }, { status: 'authenticated', id: 42 }] as Session[]) {
        const n = h.remount(t)
        expect(n.setSession(s)).toEqual([])
        expect(n.view()).toEqual([])
        n.submit('Leak')
      }
      expect(allValues()).not.toContain('Leak')
    })

    // ── late writes ──────────────────────────────────────────────────────────────────────
    it('S6 late write: a submit captured under A, fired after the session became B, writes nothing', async () => {
      const t = await h.openTab()
      t.setSession(A)
      t.submit('Sushi')
      const stale = t.captureSubmit()
      t.setSession(B)
      stale('Ramen')
      expect(t.view()).toEqual([])
      t.setSession(A)
      expect(t.view()).toEqual(['Sushi'])
      expect(allValues()).not.toContain('Ramen')
    })

    it('S6b late write while the identity is unresolved (loading) writes nothing', async () => {
      const t = await h.openTab()
      t.setSession(A)
      const stale = t.captureSubmit()
      t.setSession(LOADING)
      stale('Ramen')
      expect(allValues()).not.toContain('Ramen')
    })

    // ── two tabs ─────────────────────────────────────────────────────────────────────────
    it('S7 two tabs, two accounts: B\'s writes in tab 2 never appear in A\'s tab 1', async () => {
      const t1 = await h.openTab()
      t1.setSession(A)
      t1.submit('Sushi')
      const t2 = await h.openTab()
      t2.setSession(B)
      expect(t2.view()).toEqual([])
      t2.submit('Burger')
      for (const k of h.storage.keys()) t1.storageEvent(k)
      expect(t1.view()).toEqual(['Sushi'])
      // tab 1 reloads under A: still only A's
      const r = h.remount(t1)
      r.setSession(A)
      expect(r.view()).toEqual(['Sushi'])
    })

    it('S7b two tabs: tab 2 switches the account to B, tab 1 follows without showing A under B', async () => {
      const t1 = await h.openTab()
      t1.setSession(A)
      t1.submit('Sushi')
      const t2 = await h.openTab()
      t2.setSession(B) // sign-in elsewhere ⇒ next-auth broadcasts ⇒ tab 1 re-resolves
      expect(t1.setSession(B)).toEqual([])
      expect(t1.view()).toEqual([])
    })

    it('S7c two tabs, SAME account: « Effacer » in one tab empties the other', async () => {
      const t1 = await h.openTab()
      t1.setSession(A)
      t1.submit('Sushi')
      const t2 = await h.openTab()
      t2.setSession(A)
      expect(t2.view()).toEqual(['Sushi'])
      t2.clear()
      for (const k of [...h.storage.keys(), null]) t1.storageEvent(k)
      expect(t1.view()).toEqual([])
    })

    // ── Back navigation ──────────────────────────────────────────────────────────────────
    it('S8 Back (client router remount) after A → B: only B\'s list', async () => {
      const t = await h.openTab()
      t.setSession(A)
      t.submit('Sushi')
      t.setSession(B)
      const back = h.remount(t)
      expect(back.setSession(B)).toEqual([])
      expect(back.view()).toEqual([])
    })

    it('S8b Back from the bfcache: the frozen page holds no history, and B never gets A\'s back', async () => {
      const t = await h.openTab()
      t.setSession(A)
      t.submit('Sushi')
      t.pagehide()
      expect(t.view()).toEqual([]) // the snapshot that may be shown on restore
      await t.pageshow({ user: { id: B.id } })
      expect(t.view()).toEqual([])
      t.submit('Tacos') // React still believes A: must be refused
      expect(allValues()).not.toContain('Tacos')
    })

    it('S8c Back from the bfcache, server says signed out / errors: stays hidden', async () => {
      for (const fresh of [null, { user: null }, new Error('network')] as Array<Fresh | Error>) {
        h.storage.clear()
        const t = await h.openTab()
        t.setSession(A)
        t.submit('Sushi')
        t.pagehide()
        await t.pageshow(fresh)
        expect(t.view()).toEqual([])
      }
    })

    it('S8d Back from the bfcache, SAME account: the history comes back (function kept)', async () => {
      const t = await h.openTab()
      t.setSession(A)
      t.submit('Sushi')
      t.pagehide()
      await t.pageshow({ user: { id: A.id } })
      expect(t.view()).toEqual(['Sushi'])
    })

    it('S8e bfcache: the session check answers AFTER the account became B — A is not re-declared', async () => {
      const t = await h.openTab()
      t.setSession(A)
      t.submit('Sushi')
      t.pagehide()
      const answer = t.pageshowPending()
      t.setSession(B)
      await answer({ user: { id: A.id } }) // stale answer for the old owner
      expect(t.view()).toEqual([])
      t.submit('Burger') // B's own search must be recorded for B
      expect(t.view()).toEqual(['Burger'])
      t.setSession(A)
      expect(t.view()).toEqual(['Sushi'])
    })

    // ── legacy & corrupted storage ───────────────────────────────────────────────────────
    it('S9 the legacy global key is never attributed to the account that signs in', async () => {
      h.storage.setItem(h.legacyKey, JSON.stringify(['Secret de A', 'Pharmacie']))
      const t = await h.openTab()
      expect(t.setSession(B)).toEqual([])
      expect(t.view()).toEqual([])
      t.submit('Burger')
      expect(t.view()).toEqual(['Burger'])
      expect(allValues()).not.toContain('Secret de A')
    })

    it('S10 corrupted buckets read EMPTY and are overwritten cleanly by the next search', async () => {
      const t = await h.openTab()
      t.setSession(A)
      t.submit('Seed')
      const keys = h.storage.keys().filter((k) => k !== h.legacyKey)
      expect(keys.length).toBe(1)
      const k = keys[0]
      for (const bad of ['{not json', '["Sushi"]', 'null', '42', '{"v":2,"owner":"someone-else","terms":["X"]}',
        `{"v":2,"owner":${JSON.stringify(A.id)},"terms":"Sushi"}`, `{"owner":${JSON.stringify(A.id)},"terms":["NoVersion"]}`]) {
        h.storage.setItem(k, bad)
        const r = h.remount(t)
        r.setSession(A)
        expect(r.view(), bad).toEqual([])
      }
      h.storage.setItem(k, JSON.stringify({ v: 2, owner: A.id, terms: ['ok', 7, null, '  ', 'OK', ' trimmed '] }))
      const r = h.remount(t)
      r.setSession(A)
      expect(r.view()).toEqual(['ok', 'trimmed'])
      r.submit('Pizza')
      expect(r.view()).toEqual(['Pizza', 'ok', 'trimmed'])
    })

    // ── functions kept ───────────────────────────────────────────────────────────────────
    it('S11 limited history: 6 most recent, case-insensitive dedupe, trimmed', async () => {
      const t = await h.openTab()
      t.setSession(A)
      for (const q of ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7']) t.submit(q)
      t.submit('  A3 ')
      expect(t.view()).toEqual(['A3', 'a7', 'a6', 'a5', 'a4', 'a2'])
    })

    it('S12 the bucket is keyed by the stable id — never by the e-mail or the name', async () => {
      const t = await h.openTab()
      t.setSession(A)
      t.submit('Sushi')
      const ks = h.storage.keys()
      expect(ks.some((k) => k.includes(String(A.id)))).toBe(true)
      expect(ks.join('|')).not.toMatch(/@|qa-a@/i)
    })
  })
}
