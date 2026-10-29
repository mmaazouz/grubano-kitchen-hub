import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

// ── AUDIT M5 — /_next/image is switched off ─────────────────────────────────────────────────────────
//
// The app never renders `next/image`, but the optimizer route was live in the standalone build. Without
// sharp it falls back to the ORIGINAL bytes and still CACHES them under .next/cache/images, keyed on
// url/w/q/Accept: an anonymous caller varying the query of one public image writes a fresh copy per
// request, unbounded — on an o2switch account whose disk quota the PRODUCTION site shares. With
// `images.unoptimized: true`, next-server answers 404 before reading or caching anything
// (next/dist/server/next-server.js handleNextImageRequest: `loader !== 'default' || unoptimized`).
// Same source-pin style as tests/order-notification-scheduler.test.ts.

const ROOT = join(__dirname, '..')
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8')

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(join(ROOT, dir))) {
    const rel = join(dir, name)
    if (statSync(join(ROOT, rel)).isDirectory()) sources(rel, out)
    else if (/\.(ts|tsx)$/.test(name)) out.push(rel)
  }
  return out
}

describe('/_next/image optimizer', () => {
  it('next.config.js sets images.unoptimized: true', () => {
    expect(/images:\s*\{\s*unoptimized:\s*true\s*\}/.test(read('next.config.js'))).toBe(true)
  })

  it('nothing in app/ or components/ relies on next/image (the switch-off changes no rendering)', () => {
    const users = [...sources('app'), ...sources('components')].filter((f) => /from ['"]next\/image['"]/.test(read(f)))
    expect(users).toEqual([])
  })
})
