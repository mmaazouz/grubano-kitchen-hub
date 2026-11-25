import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

// ── RECETTE V1 · R-K5 — EVERY WEB STORAGE KEY OF THE APP IS ENUMERATED AND CLASSIFIED ────────────────
//
// The manual protocol (R-K5) asks the tester to open DevTools > Application > Local/Session Storage under
// account B after account A used the same profile, and check that no value of A is readable by B. A
// tester can only see the keys that the pages they happened to visit wrote. This suite reads the SOURCE:
// it parses app/, components/, lib/ and middleware.ts with the TypeScript compiler (comments and strings
// are never mistaken for code) and lists every `localStorage.<m>(<key>)` / `sessionStorage.<m>(<key>)`.
//
// The list must EQUAL the classified inventory below — an exact enumeration, not an allowlist: a new
// storage call anywhere fails this test until someone decides which class it belongs to, and a removed
// one fails it too (the inventory cannot silently rot). The isolation behaviour of each owner-scoped
// store is executed by its own suite (column `provenBy`).
//
// Classes:
//   owner-scoped     key derived from the signed-in owner (or stamped with it) — A's value is never read under B
//   legacy-purge     removal of a pre-isolation global key
//   transient-flow   short-lived flag of a flow in progress (no account data)
//   device-pref      device preference (theme, splash seen) — no account data
//   accepted-p3      GLOBAL to the device and readable by the next account: known residual, accepted for V1
//   gated-off        behind a flag that is OFF by default (route notFound()s) — re-classify before enabling

type Klass = 'owner-scoped' | 'legacy-purge' | 'transient-flow' | 'device-pref' | 'accepted-p3' | 'gated-off'
type Entry = { klass: Klass; provenBy?: string; note?: string }

const ROOT = path.resolve(__dirname, '../..')

const INVENTORY: Record<string, Entry> = {
  // /eat consumer cart + favourites (lib/eat-cart)
  'lib/eat-cart.ts :: sessionStorage.getItem(keyFor(o))':          { klass: 'owner-scoped', provenBy: 'tests/eat-cart-account-isolation.test.ts' },
  'lib/eat-cart.ts :: sessionStorage.setItem(keyFor(o))':          { klass: 'owner-scoped', provenBy: 'tests/eat-cart-account-isolation.test.ts' },
  'lib/eat-cart.ts :: sessionStorage.removeItem(keyFor(o))':       { klass: 'owner-scoped', provenBy: 'tests/eat-cart-account-isolation.test.ts' },
  'lib/eat-cart.ts :: sessionStorage.getItem(keyFor(target))':     { klass: 'owner-scoped', provenBy: 'tests/eat-cart-account-isolation.test.ts', note: 'guest → account promotion, explicit checkout path only' },
  'lib/eat-cart.ts :: sessionStorage.removeItem(keyFor(target))':  { klass: 'owner-scoped', provenBy: 'tests/eat-cart-account-isolation.test.ts' },
  'lib/eat-cart.ts :: sessionStorage.getItem(PROMOTE_INTENT_KEY)':    { klass: 'transient-flow', note: 'guest-cart promotion intent flag' },
  'lib/eat-cart.ts :: sessionStorage.setItem(PROMOTE_INTENT_KEY)':    { klass: 'transient-flow' },
  'lib/eat-cart.ts :: sessionStorage.removeItem(PROMOTE_INTENT_KEY)': { klass: 'transient-flow' },
  'lib/eat-cart.ts :: sessionStorage.removeItem(LEGACY_KEY)':      { klass: 'legacy-purge', note: "old global 'grubano_cart'" },
  'lib/eat-cart.ts :: localStorage.getItem(favKeyFor(owner))':     { klass: 'owner-scoped', provenBy: 'tests/eat-favorites-account-isolation.test.ts' },
  'lib/eat-cart.ts :: localStorage.setItem(key)':                  { klass: 'owner-scoped', provenBy: 'tests/eat-favorites-account-isolation.test.ts' },
  'lib/eat-cart.ts :: localStorage.removeItem(key)':               { klass: 'owner-scoped', provenBy: 'tests/eat-favorites-account-isolation.test.ts' },
  // saved addresses (lib/eat-addresses)
  'lib/eat-addresses.ts :: localStorage.getItem(keyFor(o))':       { klass: 'owner-scoped', provenBy: 'tests/eat-addresses-account-isolation.test.ts' },
  'lib/eat-addresses.ts :: localStorage.setItem(keyFor(o))':       { klass: 'owner-scoped', provenBy: 'tests/eat-addresses-account-isolation.test.ts' },
  'lib/eat-addresses.ts :: localStorage.removeItem(LEGACY_KEY)':   { klass: 'legacy-purge', note: "old global 'grubano_addresses'" },
  // geolocation (owner stamp next to the coordinates)
  'lib/use-geolocation.ts :: localStorage.getItem(STORAGE_KEY)':    { klass: 'owner-scoped', provenBy: 'tests/eat-geolocation-account-isolation.test.ts', note: 'coordinates read only when OWNER_KEY matches' },
  'lib/use-geolocation.ts :: localStorage.setItem(STORAGE_KEY)':    { klass: 'owner-scoped', provenBy: 'tests/eat-geolocation-account-isolation.test.ts' },
  'lib/use-geolocation.ts :: localStorage.removeItem(STORAGE_KEY)': { klass: 'owner-scoped', provenBy: 'tests/eat-geolocation-account-isolation.test.ts' },
  'lib/use-geolocation.ts :: localStorage.getItem(OWNER_KEY)':      { klass: 'owner-scoped', provenBy: 'tests/eat-geolocation-account-isolation.test.ts' },
  'lib/use-geolocation.ts :: localStorage.setItem(OWNER_KEY)':      { klass: 'owner-scoped', provenBy: 'tests/eat-geolocation-account-isolation.test.ts' },
  'lib/use-geolocation.ts :: localStorage.removeItem(OWNER_KEY)':   { klass: 'owner-scoped', provenBy: 'tests/eat-geolocation-account-isolation.test.ts' },
  // /eat/search recent searches (lib/eat-search-recents) — T12: was the global 'grubano_search_recents'
  'lib/eat-search-recents.ts :: localStorage.getItem(recentsKeyFor(owner))':    { klass: 'owner-scoped', provenBy: 'tests/eat-search-recents-account-isolation.test.ts' },
  'lib/eat-search-recents.ts :: localStorage.setItem(recentsKeyFor(owner))':    { klass: 'owner-scoped', provenBy: 'tests/eat-search-recents-account-isolation.test.ts' },
  'lib/eat-search-recents.ts :: localStorage.removeItem(recentsKeyFor(owner))': { klass: 'owner-scoped', provenBy: 'tests/eat-search-recents-account-isolation.test.ts' },
  'lib/eat-search-recents.ts :: localStorage.removeItem(LEGACY_RECENTS_KEY)':   { klass: 'legacy-purge', note: "old global 'grubano_search_recents' — never read, deleted" },
  // operator supply cart (operator side, same discipline)
  'lib/supply-cart.ts :: localStorage.getItem(keyFor(operatorId, supplierId))': { klass: 'owner-scoped', provenBy: 'tests/supply-cart-account-isolation.test.ts' },
  'lib/supply-cart.ts :: localStorage.getItem(k)':     { klass: 'owner-scoped', provenBy: 'tests/supply-cart-account-isolation.test.ts' },
  'lib/supply-cart.ts :: localStorage.setItem(k)':     { klass: 'owner-scoped', provenBy: 'tests/supply-cart-account-isolation.test.ts' },
  'lib/supply-cart.ts :: localStorage.removeItem(k)':  { klass: 'owner-scoped', provenBy: 'tests/supply-cart-account-isolation.test.ts' },
  'lib/supply-cart.ts :: localStorage.key(i)':         { klass: 'owner-scoped', provenBy: 'tests/supply-cart-account-isolation.test.ts', note: 'enumeration to purge other owners' },
  'lib/supply-cart.ts :: localStorage.length':         { klass: 'owner-scoped', provenBy: 'tests/supply-cart-account-isolation.test.ts' },
  // device preferences
  'lib/eat-theme.ts :: localStorage.getItem(KEY)': { klass: 'device-pref', note: "'grubano_theme'" },
  'lib/eat-theme.ts :: localStorage.setItem(KEY)': { klass: 'device-pref' },
  "app/[locale]/eat/page.tsx :: sessionStorage.getItem('grubano_splash_seen')": { klass: 'device-pref' },
  'app/[locale]/eat/splash/page.tsx :: sessionStorage.setItem(SPLASH_KEY)':     { klass: 'device-pref' },
  // magic-link flow: the e-mail typed on /eat/auth, read back on /eat/magic in the same tab
  "app/[locale]/eat/auth/page.tsx :: sessionStorage.setItem('gb_magic_email')": { klass: 'transient-flow', note: 'tab-scoped, the address the visitor typed' },
  'app/[locale]/eat/magic/page.tsx :: sessionStorage.getItem(EMAIL_KEY)':      { klass: 'transient-flow' },
  'app/[locale]/eat/magic/page.tsx :: sessionStorage.removeItem(EMAIL_KEY)':   { klass: 'transient-flow' },
  // accepted residuals (global to the device)
  "app/[locale]/eat/r/[id]/reserver/page.tsx :: localStorage.setItem('grubano_last_reservation')": { klass: 'accepted-p3', note: 'reservations are out of V1 (0 table)' },
  // /eat-next redesign — CONSUMER_REDESIGN_ENABLED off ⇒ every route notFound()s
  'app/[locale]/eat-next/cart-store.ts :: sessionStorage.getItem(EAT_NEXT_CART_KEY)':    { klass: 'gated-off', note: 'GLOBAL key, no owner: re-classify before enabling the flag' },
  'app/[locale]/eat-next/cart-store.ts :: sessionStorage.setItem(EAT_NEXT_CART_KEY)':    { klass: 'gated-off' },
  'app/[locale]/eat-next/cart-store.ts :: sessionStorage.removeItem(EAT_NEXT_CART_KEY)': { klass: 'gated-off' },
}

// Files that NAME a storage API without calling it in code — each with the reason.
const MENTION_ONLY: Record<string, string> = {
  'app/[locale]/layout.tsx': "inline <script> string that only reads 'grubano_theme' (anti-flash theme)",
  'app/[locale]/eat-next/cart/page.tsx': 'comment',
  'app/[locale]/eat/account/page.tsx': 'comment',
  'app/[locale]/eat/checkout/[orderId]/page.tsx': 'comment',
  'app/api/eat/addresses/route.ts': 'comment',
  'app/api/eat/my-session/route.ts': 'comment',
  'app/api/orders/route.ts': 'comment',
  'components/onboarding/OnboardingChat.tsx': 'comment',
}

const STORAGE = /localStorage|sessionStorage/

function listSources(): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.(ts|tsx)$/.test(e.name)) out.push(p)
    }
  }
  for (const d of ['app', 'components', 'lib']) walk(path.join(ROOT, d))
  out.push(path.join(ROOT, 'middleware.ts'))
  return out
}

const rel = (p: string) => path.relative(ROOT, p).split(path.sep).join('/')

/** Every storage access in CODE, as `file :: api.member(firstArg)` (member alone when not called). */
function scanStorageCalls(file: string, src: string): string[] {
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const found: string[] = []
  const visit = (n: ts.Node) => {
    if (ts.isIdentifier(n) && (n.text === 'localStorage' || n.text === 'sessionStorage')) {
      let base: ts.Node = n
      let parent = n.parent
      // window.localStorage.x → treat `window.localStorage` as the base
      if (ts.isPropertyAccessExpression(parent) && parent.name === n) { base = parent; parent = parent.parent }
      if (ts.isPropertyAccessExpression(parent) && parent.expression === base) {
        const member = parent.name.text
        const call = parent.parent
        const arg = ts.isCallExpression(call) && call.expression === parent
          ? `(${call.arguments[0] ? call.arguments[0].getText(sf) : ''})`
          : ''
        found.push(`${file} :: ${n.text}.${member}${arg}`)
      } else {
        // a bare reference (aliasing `const s = window.localStorage`, `typeof localStorage`, passing it
        // as an argument) — escapes the per-call review, so it is reported and must be classified by hand
        found.push(`${file} :: ${n.text} (bare reference)`)
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return found
}

const sources = listSources()
const mentioning = sources.filter((p) => STORAGE.test(readFileSync(p, 'utf8')))
const calls = Array.from(new Set(mentioning.flatMap((p) => scanStorageCalls(rel(p), readFileSync(p, 'utf8'))))).sort()
const callFiles = new Set(calls.map((c) => c.split(' :: ')[0]))

describe('[R-K5] the scanner itself (positive controls)', () => {
  it('detects a call, its key expression, a window.-prefixed call and an alias', () => {
    const src = [
      "localStorage.setItem('k1', 'v')",
      'window.sessionStorage.getItem(keyFor(owner))',
      '// localStorage.setItem("in-a-comment")',
      'const s = "sessionStorage.getItem(in-a-string)"',
      'const alias = localStorage',
      'const alias2 = window.sessionStorage',
    ].join('\n')
    expect(scanStorageCalls('x.ts', src)).toEqual([
      "x.ts :: localStorage.setItem('k1')",
      'x.ts :: sessionStorage.getItem(keyFor(owner))',
      'x.ts :: localStorage (bare reference)',
      'x.ts :: sessionStorage (bare reference)',
    ])
  })

  it('finds the known owner-scoped stores in the real tree (the scan is not blind)', () => {
    expect(calls.length).toBeGreaterThanOrEqual(30)
    for (const f of ['lib/eat-cart.ts', 'lib/eat-addresses.ts', 'lib/use-geolocation.ts', 'lib/supply-cart.ts']) {
      expect(callFiles.has(f), f).toBe(true)
    }
  })
})

describe('[R-K5] every storage access is enumerated and classified', () => {
  it('the scanned calls EQUAL the inventory (new or removed call ⇒ classify it here)', () => {
    expect(calls).toEqual(Object.keys(INVENTORY).sort())
  })

  it('no aliasing of a storage object anywhere (aliases escape the per-call review)', () => {
    expect(calls.filter((c) => c.endsWith('(bare reference)'))).toEqual([])
  })

  it('every file that names a storage API either calls it (classified) or is listed as mention-only', () => {
    const mentionFiles = mentioning.map(rel).filter((f) => !callFiles.has(f)).sort()
    expect(mentionFiles).toEqual(Object.keys(MENTION_ONLY).sort())
  })

  it("the layout's inline script touches the theme key only", () => {
    const src = readFileSync(path.join(ROOT, 'app/[locale]/layout.tsx'), 'utf8')
    const keys = Array.from(src.matchAll(/(?:local|session)Storage\.(?:getItem|setItem|removeItem)\('([^']+)'/g)).map((m) => m[1])
    expect(keys).toEqual(['grubano_theme'])
  })

  it('every owner-scoped entry names an existing isolation suite', () => {
    for (const [k, e] of Object.entries(INVENTORY)) {
      if (e.klass !== 'owner-scoped') continue
      expect(e.provenBy, k).toBeTruthy()
      expect(() => readFileSync(path.join(ROOT, e.provenBy!)), `${k} → ${e.provenBy}`).not.toThrow()
    }
  })

  it('the key constants behind the residual and gated classes are the ones reported in the recette', () => {
    const constOf = (file: string, name: string) =>
      new RegExp(`const ${name} = '([^']+)'`).exec(readFileSync(path.join(ROOT, file), 'utf8'))?.[1]
    // T12: the recents are no longer a residual — the old global key survives only as the purged legacy
    expect(constOf('lib/eat-search-recents.ts', 'LEGACY_RECENTS_KEY')).toBe('grubano_search_recents')
    expect(constOf('lib/eat-search-recents.ts', 'RECENTS_PREFIX')).toBe('grubano_search_recents.v2.')
    expect(constOf('app/[locale]/eat-next/cart-store.ts', 'EAT_NEXT_CART_KEY')).toBe('grubano:eat-next:cart')
    expect(constOf('lib/eat-theme.ts', 'KEY')).toBe('grubano_theme')
  })

  it('the gated-off store is really behind a default-OFF flag', () => {
    const layout = readFileSync(path.join(ROOT, 'app/[locale]/eat-next/layout.tsx'), 'utf8')
    expect(layout).toMatch(/if \(!isConsumerRedesignEnabled\(\)\) notFound\(\)/)
    expect(readFileSync(path.join(ROOT, 'lib/consumer-redesign.ts'), 'utf8'))
      .toMatch(/process\.env\.CONSUMER_REDESIGN_ENABLED === 'true'/)
  })
})
