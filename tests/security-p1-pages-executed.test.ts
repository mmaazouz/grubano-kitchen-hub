import { describe, it, expect, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

// ── P1 ACCOUNT SWITCH — THE REAL PAGES, EXECUTED AGAINST THE REAL ORDER ROUTES ─────────────────────
//
// tests/eat-checkout-account-isolation.test.ts and tests/eat-order-aux-account-scope.test.ts prove the
// discipline of PR #26 / #27 on a MODEL of each page (plus source pins). This suite runs the pages
// THEMSELVES — app/[locale]/eat/checkout/[orderId]/page.tsx, …/order/[orderId]/{pickup,rate,help}/page.tsx
// and (merged PR #21) …/track/[orderId]/page.tsx — on a minimal deterministic hook runtime
// (tests/support/hook-runtime), and answers their requests with the REAL route handlers
// GET /api/orders/[id], POST /api/orders/[id]/pay, POST /api/orders/[id]/confirm and
// GET /api/orders/[id]/courier-position (Prisma, NextAuth's getToken and Stripe mocked). The browser
// cookie is modelled as `w.cookie` and captured AT SEND TIME, exactly like a browser attaches it.
//
// /api/claims is answered by a small stub that applies the route's owner rule (its real ownership is
// pinned by tests/claims-routes.test.ts); everything the help page does with the answer is its own code.
//
// The scenario of interest is NextAuth's cross-tab broadcast: the session moves A → B while the page
// stays MOUNTED and `status` never leaves 'authenticated'. `runtime.render()` produces the FIRST frame
// under B before any effect ran — the frame the render-time gates exist for.

const A = 'user-A'
const B = 'user-B'
const ORDER_A = 'ord_A_100001'
const ORDER_B = 'ord_B_200002'
const A_MARKERS = ['RESTO-OF-A', 'DISH-OF-A', '23,45', 'cs_ord_A_100001']

const w = vi.hoisted(() => ({
  session: { status: 'loading' as 'loading' | 'authenticated' | 'unauthenticated', userId: undefined as string | undefined },
  /** Whom the browser cookie authenticates RIGHT NOW (attached to a request when it is SENT). */
  cookie: null as string | null,
  /** The identity the handler being served authenticates (set per served request). */
  reqUser: null as string | null,
  orderId: '',
  router: { push: vi.fn(), replace: vi.fn(), back: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() },
}))
const stubs = vi.hoisted(() => ({
  Stripe: function StripeTicketPaymentStub() { return null },
  Wallet: function WalletPaymentButtonStub() { return null },
  QR:     function QRCodeSVGStub() { return null },
  Link:   function LinkStub(p: { children?: unknown }) { return p.children ?? null },
  Claim:  function ClaimSectionStub() { return null },
  Map:    function CourierMapStub() { return null },
}))
const { db, stripe, intents } = vi.hoisted(() => {
  const intents = new Map<string, { id: string; client_secret: string; amount: number; application_fee_amount: number; transfer_data?: { destination: string }; status: string }>()
  return {
    intents,
    db: {
      // R96 (cf26a761) — POST /pay stores the new PI by compare-and-set (`order.updateMany`), not `order.update`.
      order:              { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
      promotion:          { findUnique: vi.fn(async () => null) },
      restaurant:         { findUnique: vi.fn() },
      refund:             { findMany: vi.fn(async () => []) },
      ledgerEntry:        { findMany: vi.fn(async () => []) },
      loyaltyTransaction: { findMany: vi.fn(async () => []) },
      operator:           { findUnique: vi.fn(async () => null) },
      emailDispatch:      { findFirst: vi.fn(async () => null) },
    },
    stripe: {
      createTicketPayment: vi.fn(async (o: { amountCents: number; connect?: { destination: string; applicationFeeCents: number }; extraMetadata: { orderId: string } }) => {
        const pi = {
          id: `pi_${o.extraMetadata.orderId}`, client_secret: `cs_${o.extraMetadata.orderId}_secret`, amount: o.amountCents,
          application_fee_amount: o.connect?.applicationFeeCents ?? 0,
          transfer_data: o.connect ? { destination: o.connect.destination } : undefined, status: 'requires_payment_method',
        }
        intents.set(pi.id, pi)
        return pi
      }),
      retrieveIntent:    vi.fn(async (id: string) => { const pi = intents.get(id); if (!pi) throw new Error('no such intent'); return pi }),
      cancelIntent:      vi.fn(async () => ({})),
      getPublishableKey: vi.fn(() => 'pk_test_x'),
      eurosToCents:      (e: number) => Math.round(e * 100),
    },
  }
})

vi.mock('react', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('react')
  const { runtime } = await import('./support/hook-runtime')
  const merged = { ...actual, ...runtime.hooks }
  return { ...merged, default: merged }
})
vi.mock('next-auth/react', () => ({
  useSession: () => ({
    status: w.session.status,
    data: w.session.status === 'authenticated' ? { user: { id: w.session.userId, name: `Name ${w.session.userId}` } } : null,
  }),
}))
vi.mock('next/navigation', () => ({ useParams: () => ({ orderId: w.orderId }) }))
vi.mock('@/navigation', () => ({ useRouter: () => w.router, Link: stubs.Link }))
vi.mock('next-intl', () => {
  const tFor = (ns: string) => {
    const t = (k: string, v?: Record<string, unknown>) =>
      `${ns}.${k}${v ? ' ' + Object.values(v).filter((x) => typeof x !== 'function').join(' ') : ''}`
    t.rich = (k: string, v?: Record<string, unknown>) =>
      `${ns}.${k}${v ? ' ' + Object.values(v).filter((x) => typeof x !== 'function').join(' ') : ''}`
    return t
  }
  return { useTranslations: tFor, useLocale: () => 'fr' }
})
vi.mock('@/components/payments/StripeTicketPayment', () => ({ default: stubs.Stripe }))
vi.mock('@/components/eat/WalletPaymentButton', () => ({ default: stubs.Wallet }))
vi.mock('qrcode.react', () => ({ QRCodeSVG: stubs.QR }))
vi.mock('@/components/claims/ClaimSection', () => ({ default: stubs.Claim }))
vi.mock('@/components/CourierMap', () => ({ default: stubs.Map }))
vi.mock('@/lib/eat-addresses', () => ({
  readAddresses: () => [], formatAddress: () => '', currentAddressStamp: () => null,
  sessionAddressStamp: () => null, ADDRESS_EVENT: 'grubano:eat-addresses',
}))
// ── server side ──
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('next-auth/jwt', () => ({ getToken: async () => (w.reqUser ? { sub: w.reqUser, role: 'consumer' } : null) }))
vi.mock('@/lib/establishment-scope', () => ({ resolveEstablishmentScope: async () => ({ ok: false, status: 403, error: 'Accès refusé' }) }))
vi.mock('@/lib/stripe', () => stripe)
vi.mock('@/lib/franchise-royalty', () => ({
  computeFranchiseRoyalty: async () => ({ royaltyCents: 0, franchisorOperatorId: null, pointOfSaleId: null, rate: 0 }),
  recordFranchiseRoyalty: async () => undefined,
}))
vi.mock('@/lib/ledger', () => ({ recordCourierTipLedgerEntry: async () => ({ ok: true }) }))
vi.mock('@/lib/transactional-emails', () => ({ sendOrderConfirmation: vi.fn(async () => undefined), sendRestaurantNewOrderEmail: vi.fn(async () => undefined) }))

import * as React from 'react'
import { runtime, walk, type ElementLike, type Painted } from './support/hook-runtime'
import CheckoutPage from '@/app/[locale]/eat/checkout/[orderId]/page'
import PickupPassScreen from '@/app/[locale]/eat/order/[orderId]/pickup/page'
import OrderHelpScreen from '@/app/[locale]/eat/order/[orderId]/help/page'
import TrackPage from '@/app/[locale]/eat/track/[orderId]/page'
import RateScreen from '@/app/[locale]/eat/order/[orderId]/rate/page'
import { GET as ORDER_GET } from '@/app/api/orders/[id]/route'
import { POST as PAY } from '@/app/api/orders/[id]/pay/route'
import { POST as CONFIRM } from '@/app/api/orders/[id]/confirm/route'
import { GET as COURIER_GET } from '@/app/api/orders/[id]/courier-position/route'

vi.stubGlobal('React', React)
vi.stubGlobal('window', { addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true })

// ── data ───────────────────────────────────────────────────────────────────────────────────────
type Row = Record<string, unknown> & { id: string; consumerId: string }
function orderRow(id: string, owner: string, tag: string, total: number, over: Partial<Row> = {}): Row {
  return {
    id, consumerId: owner, restaurantId: 'r1', status: 'received', fulfillmentType: 'pickup',
    items: [{ name: `DISH-OF-${tag}`, qty: 1, price: total }], subtotal: total, deliveryFee: 0, total, discount: 0,
    promotionId: null, loyaltyCreditCents: 0, pointsRedeemed: 0, tipCents: 0, estimatedTime: 30, trackingUrl: null,
    deliveryAddress: null, paymentMethod: 'card', paymentStatus: null, pointsEarned: 0, stripePaymentIntentId: null,
    pointOfSaleId: null, smallOrderFeeCents: 0, createdAt: new Date(0), updatedAt: new Date(0),
    restaurant: { id: 'r1', name: `RESTO-OF-${tag}`, logo: null, address: `1 rue ${tag}`, city: 'Paris', lat: null, lng: null, deliveryTime: 20, pickupPrepTime: 15, deliveryPrepTime: null },
    ...over,
  }
}
let ORDERS: Record<string, Row> = {}

// ── network: every request is HELD until the test serves it; the cookie is captured at send time ──
interface Call { url: string; method: string; cookie: string | null; body?: string; served: boolean; status?: number; resolve: (r: Response) => void; reject: (e: unknown) => void }
let net: Call[] = []
vi.stubGlobal('fetch', (url: string, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
  net.push({ url, method: (init?.method ?? 'GET').toUpperCase(), cookie: w.cookie, body: typeof init?.body === 'string' ? init.body : undefined, served: false, resolve, reject })
}))

/** /api/claims stub — the route's owner rule (not_owner discloses nothing). */
let claimsAnswer: (owner: boolean) => { status: number; body: unknown } = () => ({ status: 200, body: { enabled: false } })
let claimPostAnswer: (owner: boolean) => { status: number; body: unknown } = (owner) => owner ? { status: 201, body: { claim: { id: 'clm_new' } } } : { status: 403, body: { error: 'x', reason: 'not_owner' } }

async function serve(c: Call): Promise<void> {
  if (c.served) return
  w.reqUser = c.cookie
  let res: Response
  const claims = c.url.match(/^\/api\/claims(?:\?orderId=(.+))?$/)
  const m = c.url.match(/^\/api\/orders\/([^/?]+)(\/pay|\/confirm|\/courier-position)?$/)
  if (claims) {
    const orderId = c.method === 'GET' ? decodeURIComponent(claims[1] ?? '') : (JSON.parse(c.body ?? '{}') as { orderId?: string }).orderId ?? ''
    const owner = !!c.cookie && ORDERS[orderId]?.consumerId === c.cookie
    const a = c.method === 'GET' ? claimsAnswer(owner) : claimPostAnswer(owner)
    res = new Response(JSON.stringify(a.body), { status: a.status, headers: { 'content-type': 'application/json' } })
  } else if (m) {
    const id = decodeURIComponent(m[1])
    const req = new NextRequest(`http://x${c.url}`, { method: c.method })
    res = !m[2] ? await ORDER_GET(req, { params: { id } })
      : m[2] === '/pay' ? await PAY(req, { params: { id } })
      : m[2] === '/courier-position' ? await COURIER_GET(req, { params: { id } })
      : await CONFIRM(req, { params: { id } })
  } else {
    throw new Error(`unexpected request ${c.method} ${c.url}`)
  }
  c.served = true
  c.status = res.status
  c.resolve(res)
}
const open = (pred: (c: Call) => boolean = () => true) => net.filter((c) => !c.served && pred(c))
async function serveAll(pred?: (c: Call) => boolean) { for (const c of open(pred)) await serve(c) }
/** Serve, let continuations land, re-render until stable — repeated until no request is left open. */
async function serveUntilQuiet() {
  for (let i = 0; i < 10; i++) {
    if (open().length === 0) return
    await serveAll()
    await runtime.settle()
  }
}

// ── world helpers ──────────────────────────────────────────────────────────────────────────────
function signIn(user: string | null) {
  w.session = user ? { status: 'authenticated', userId: user } : { status: 'unauthenticated', userId: undefined }
  w.cookie = user
}
const LEAVES = new Set<unknown>([stubs.Stripe, stubs.Wallet, stubs.QR, stubs.Link, stubs.Claim, stubs.Map])
const paint = (tree: unknown = runtime.tree): Painted => walk(tree, LEAVES)
const secretsMounted = (p: Painted) =>
  p.leaves.filter((l) => l.type === stubs.Stripe || l.type === stubs.Wallet).map((l) => l.props.clientSecret)
const findEl = (p: Painted, pred: (e: ElementLike) => boolean) => p.elements.find(pred)
function click(p: Painted, pred: (e: ElementLike) => boolean, what: string): unknown {
  const el = findEl(p, pred)
  if (!el) throw new Error(`no ${what} on screen`)
  return (el.props.onClick as () => unknown)()
}
const expectNoneOfA = (p: Painted, frame: string) => {
  for (const s of A_MARKERS) expect(p.text, `${frame}: « ${s} » painted`).not.toContain(s)
}

beforeEach(() => {
  runtime.unmount()
  net = []
  intents.clear()
  vi.clearAllMocks()
  ORDERS = {
    [ORDER_A]: orderRow(ORDER_A, A, 'A', 23.45),
    [ORDER_B]: orderRow(ORDER_B, B, 'B', 31.7),
  }
  db.order.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => (ORDERS[where.id] ? { ...ORDERS[where.id] } : null))
  db.order.update.mockImplementation(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => Object.assign(ORDERS[where.id], data))
  // R96 — the CAS: writes only when every scalar of the WHERE still matches the stored row.
  db.order.updateMany.mockImplementation(async ({ where, data }: { where: Record<string, unknown> & { id: string }; data: Record<string, unknown> }) => {
    const row = ORDERS[where.id]
    if (!row || Object.entries(where).some(([k, v]) => row[k] !== v)) return { count: 0 }
    Object.assign(row, data)
    return { count: 1 }
  })
  db.restaurant.findUnique.mockResolvedValue({ stripeAccountId: 'acct_r1', stripeAccountStatus: 'active', commissionRateDineIn: null, commissionRatePickup: null, commissionRateDelivery: null, commissionFreeUntil: null })
  claimsAnswer = () => ({ status: 200, body: { enabled: false } })
  w.session = { status: 'loading', userId: undefined }
  w.cookie = null
  w.orderId = ''
})

// ══════════════════════════════════ /eat/checkout/[orderId] ══════════════════════════════════════
const isPayCta = (e: ElementLike) => e.type === 'button' && e.props.id === 'pay-cta-desktop'

async function checkoutAtPayStageAsA(): Promise<() => void> {
  signIn(A); w.orderId = ORDER_A
  runtime.mount(CheckoutPage, {})
  await runtime.settle()
  await serveUntilQuiet()
  const review = paint()
  expect(review.text).toContain('RESTO-OF-A')
  expect(review.text).toContain('DISH-OF-A')
  void click(review, isPayCta, '« Payer »')
  await runtime.drain()
  await serveUntilQuiet()
  const pay = paint()
  expect(secretsMounted(pay)).toEqual([`cs_${ORDER_A}_secret`, `cs_${ORDER_A}_secret`])
  return pay.leaves.find((l) => l.type === stubs.Stripe)!.props.onPaid as () => void
}

describe('checkout — the REAL page bound to the REAL GET /api/orders/[id] and POST /pay', () => {
  it('C1 — A\'s Stripe Elements are mounted on A\'s PaymentIntent; the tab moves to B: the FIRST frame unmounts them and paints nothing of A; B\'s own request is refused by the server; A\'s late onPaid cannot mark anything paid', async () => {
    const staleOnPaid = await checkoutAtPayStageAsA()

    signIn(B) // NextAuth broadcast: status stays 'authenticated', the id moves
    const first = paint(runtime.render())
    expect(secretsMounted(first)).toEqual([])
    expectNoneOfA(first, 'first frame under B')
    expect(first.text).toContain('eat.checkout.loading')

    runtime.commit()
    expect(open().map((c) => [c.method, c.url, c.cookie])).toEqual([['GET', `/api/orders/${ORDER_A}`, B]])
    await serveUntilQuiet()
    expect(net.filter((c) => c.cookie === B).map((c) => c.status)).toEqual([403])
    const settled = paint()
    expect(settled.text).toContain('eat.checkout.errLoad')
    expect(secretsMounted(settled)).toEqual([])
    expectNoneOfA(settled, 'settled under B')
    expect(w.router.push).not.toHaveBeenCalled()

    // The onPaid closure A's Stripe form captured fires late (3-D Secure return, wallet sheet…).
    staleOnPaid()
    await runtime.settle()
    await serveUntilQuiet()
    expect(String((runtime.tree as ElementLike).props.className)).not.toContain('gb-checkout--confirmed')
    expect(paint().text).not.toContain('eat.confirmed.title')
    expect(net.some((c) => c.url.endsWith('/confirm'))).toBe(false)
  })

  it('C2 — A taps « Payer », the tab moves to B before /pay answers: A\'s secret is NEVER mounted, whichever answer lands first', async () => {
    for (const payFirst of [true, false]) {
      runtime.unmount(); net = []; intents.clear()
      signIn(A); w.orderId = ORDER_A
      runtime.mount(CheckoutPage, {})
      await runtime.settle()
      await serveUntilQuiet()
      void click(paint(), isPayCta, '« Payer »')
      await runtime.drain()
      const payCall = open((c) => c.url.endsWith('/pay'))
      expect(payCall.map((c) => c.cookie), 'the click was sent under A').toEqual([A])

      signIn(B)
      expect(secretsMounted(paint(runtime.render()))).toEqual([])
      runtime.commit()
      const getAsB = open((c) => c.method === 'GET')
      expect(getAsB.map((c) => c.cookie)).toEqual([B])

      const order = payFirst ? [payCall[0], getAsB[0]] : [getAsB[0], payCall[0]]
      for (const c of order) {
        await serve(c)
        await runtime.settle()
        const p = paint()
        expect(secretsMounted(p), `payFirst=${payFirst} after ${c.method} ${c.url}`).toEqual([])
        expectNoneOfA(p, `payFirst=${payFirst} after ${c.method} ${c.url}`)
      }
      // The server DID mint A's secret for A's cookie — the page simply never adopted it under B.
      expect(payCall[0].status).toBe(201)
    }
  })

  it('C3 — B opens A\'s checkout URL directly (deep link, F5, history): the server refuses, the page fails closed, nothing of A, no POST /pay, no redirect; B\'s own order still works', async () => {
    signIn(B); w.orderId = ORDER_A
    runtime.mount(CheckoutPage, {})
    await runtime.settle()
    await serveUntilQuiet()
    expect(net.map((c) => [c.method, c.status])).toEqual([['GET', 403]])
    const p = paint()
    expect(p.text).toContain('eat.checkout.errLoad')
    expectNoneOfA(p, 'B on A\'s URL')
    expect(findEl(p, isPayCta)).toBeUndefined()
    expect(w.router.push).not.toHaveBeenCalled()

    runtime.unmount(); w.orderId = ORDER_B
    runtime.mount(CheckoutPage, {})
    await runtime.settle()
    await serveUntilQuiet()
    expect(paint().text).toContain('RESTO-OF-B')
  })
})

describe('checkout + pickup — sign-out broadcast (A → signed out, then B signs in on the same mount)', () => {
  it('L1 — nothing of A on the signed-out frame (checkout at the PAY stage and pickup pass); checkout redirects once off the live session; no request is issued while signed out', async () => {
    await checkoutAtPayStageAsA()
    const before = net.length
    signIn(null) // NextAuth `signout` broadcast: status → 'unauthenticated'
    const out = paint(runtime.render())
    expect(secretsMounted(out)).toEqual([])
    expectNoneOfA(out, 'checkout, signed-out frame')
    runtime.commit()
    await runtime.settle()
    expect(w.router.push.mock.calls).toEqual([['/eat/auth']])
    expect(net.length).toBe(before)

    runtime.unmount(); net = []; vi.clearAllMocks()
    ORDERS[ORDER_A].status = 'ready'
    signIn(A); w.orderId = ORDER_A
    runtime.mount(PickupPassScreen, {})
    await runtime.settle()
    await serveUntilQuiet()
    expect(paint().text).toContain('RESTO-OF-A')
    signIn(null)
    const signedOut = paint(runtime.render())
    expectNoneOfA(signedOut, 'pickup, signed-out frame')
    expect(signedOut.text).toContain('eat.pickup.signInTitle')
    runtime.commit()
    await runtime.settle()
    expect(net.filter((c) => c.cookie === null)).toEqual([])
    // B signs in on the same mount: a FRESH read under B, refused by the server.
    signIn(B)
    expectNoneOfA(paint(runtime.render()), 'pickup, first frame under B')
    runtime.commit()
    await serveUntilQuiet()
    expect(net.filter((c) => c.cookie === B).map((c) => c.status)).toEqual([403])
    expectNoneOfA(paint(), 'pickup, settled under B')
  })
})

// ══════════════════════════════ /eat/order/[orderId]/pickup ══════════════════════════════════════
describe('pickup — the REAL page + REAL lib/eat-order-scope + REAL GET /api/orders/[id]', () => {
  it('P1 — A\'s pass (QR, items, total, restaurant) → the tab moves to B: the first frame is a skeleton, then the server\'s 403 reads « not found »; no redirect', async () => {
    ORDERS[ORDER_A].status = 'ready'
    signIn(A); w.orderId = ORDER_A
    runtime.mount(PickupPassScreen, {})
    await runtime.settle()
    await serveUntilQuiet()
    const pass = paint()
    expect(pass.text).toContain('RESTO-OF-A')
    expect(pass.text).toContain('DISH-OF-A')
    expect(pass.leaves.filter((l) => l.type === stubs.QR)).toHaveLength(1)

    signIn(B)
    const first = paint(runtime.render())
    expectNoneOfA(first, 'first frame under B')
    expect(first.leaves.filter((l) => l.type === stubs.QR)).toHaveLength(0)
    expect(first.text).not.toContain('eat.pickup.notFoundTitle') // pending, not « not found » yet

    runtime.commit()
    await serveUntilQuiet()
    expect(net.filter((c) => c.cookie === B).map((c) => c.status)).toEqual([403])
    const settled = paint()
    expect(settled.text).toContain('eat.pickup.notFoundTitle')
    expectNoneOfA(settled, 'settled under B')
    expect(settled.leaves.filter((l) => l.type === stubs.QR)).toHaveLength(0)
    expect(w.router.push).not.toHaveBeenCalled()
    expect(w.router.replace).not.toHaveBeenCalled()
  })

  it('P2 — a late answer for A (cookie still A when sent) lands AFTER the switch: never painted under B', async () => {
    ORDERS[ORDER_A].status = 'ready'
    signIn(A); w.orderId = ORDER_A
    runtime.mount(PickupPassScreen, {})
    await runtime.settle()
    expect(open().map((c) => c.cookie)).toEqual([A])
    signIn(B)
    runtime.render(); runtime.commit()
    // A's request (sent with A's cookie, served as A → 200 with A's order) answers FIRST.
    await serve(open((c) => c.cookie === A)[0])
    await runtime.settle()
    expectNoneOfA(paint(), 'after A\'s late 200')
    await serveUntilQuiet()
    expectNoneOfA(paint(), 'settled under B')
    expect(paint().text).toContain('eat.pickup.notFoundTitle')
  })
})

// ═══════════════════════════════ /eat/order/[orderId]/help ═══════════════════════════════════════
const A_ELIGIBILITY = {
  enabled: true, intakeOpen: true,
  eligibility: {
    canClaim: true, maxRefundableCents: 2345, ceilingVerified: true, windowHours: 48, existingClaim: null,
    scope: { lines: [{ index: 0, name: 'DISH-OF-A', maxQty: 1, unitCents: 2345, lineCents: 2345 }] },
  },
}
const isRefundOpt = (e: ElementLike) => e.type === 'button' && e.props.className === 'opt warn'
const isLine0 = (e: ElementLike) => e.type === 'button' && 'aria-pressed' in e.props && typeof e.props.onClick === 'function' && e.props.className === undefined
const isSubmit = (e: ElementLike) => e.type === 'button' && e.props.className === 'submit'

async function helpRefundFormAsA() {
  claimsAnswer = (owner) => (owner ? { status: 200, body: A_ELIGIBILITY } : { status: 200, body: { enabled: true, eligibility: { canClaim: false, reason: 'not_owner', maxRefundableCents: 0, windowHours: 48, existingClaim: null } } })
  ORDERS[ORDER_A].status = 'delivered'
  ORDERS[ORDER_A].paymentStatus = 'paid'
  signIn(A); w.orderId = ORDER_A
  runtime.mount(OrderHelpScreen, {})
  await runtime.settle()
  await serveUntilQuiet()
  expect(net.map((c) => [c.method, c.url.split('?')[0], c.cookie])).toEqual([
    ['GET', `/api/orders/${ORDER_A}`, A],
    ['GET', '/api/claims', A],
  ])
  void click(paint(), isRefundOpt, 'refund option')
  await runtime.settle()
  void click(paint(), isLine0, 'line 0')
  await runtime.settle()
  const form = paint()
  expect(form.text).toContain('DISH-OF-A')
  expect(form.text).toContain('23,45') // the SERVER's unit price for A's line
  return form
}

describe('help — the REAL page: order, claim scope, refund draft and the claim POST follow the pair', () => {
  it('H1 — A in the refund form (server unit prices, live submit) → the tab moves to B: the first frame shows none of it, and NO claims request is ever issued under B for A\'s order', async () => {
    await helpRefundFormAsA()
    signIn(B)
    const first = paint(runtime.render())
    expectNoneOfA(first, 'first frame under B')
    expect(findEl(first, (e) => isSubmit(e) && e.props.onClick !== undefined && e.props.disabled === false)).toBeUndefined()
    runtime.commit()
    await serveUntilQuiet()
    const settled = paint()
    expectNoneOfA(settled, 'settled under B')
    expect(net.filter((c) => c.cookie === B).map((c) => [c.method, c.url, c.status])).toEqual([['GET', `/api/orders/${ORDER_A}`, 403]])
  })

  it('H2 — A files a claim, the tab moves to B before the POST answers: the answer touches nothing of B\'s screen and triggers no follow-up request', async () => {
    await helpRefundFormAsA()
    void click(paint(), (e) => isSubmit(e) && typeof e.props.onClick === 'function' && e.props.disabled === false, 'live submit')
    await runtime.drain()
    const post = open((c) => c.method === 'POST')
    expect(post.map((c) => [c.url, c.cookie])).toEqual([['/api/claims', A]])

    signIn(B)
    runtime.render(); runtime.commit()
    await serve(post[0]) // A's claim is created for A (A's cookie) — 201
    await runtime.settle()
    expect(post[0].status).toBe(201)
    const afterPost = paint()
    expectNoneOfA(afterPost, 'after A\'s late 201')
    expect(afterPost.text).not.toContain('eat.help.claimFiledSub')
    await serveUntilQuiet()
    // Only B's own order read happened after the switch — no eligibility refetch for A's claim.
    expect(net.filter((c) => c.cookie === B).map((c) => [c.method, c.url.split('?')[0]])).toEqual([['GET', `/api/orders/${ORDER_A}`]])
    expect(net.filter((c) => c.url.startsWith('/api/claims')).length).toBe(2) // A's eligibility GET + A's POST
    expectNoneOfA(paint(), 'settled under B')
  })
})

// ═══════════════════════════════ /eat/order/[orderId]/rate ═══════════════════════════════════════
describe('rate — the REAL page + REAL lib/eat-order-scope + REAL GET /api/orders/[id]', () => {
  it('R1 — A\'s post-delivery recap (restaurant, ref, total, checkout tip) → the tab moves to B: the first frame shows none of it, the server refuses B, « not found », no redirect', async () => {
    ORDERS[ORDER_A].status = 'delivered'
    ORDERS[ORDER_A].tipCents = 150
    signIn(A); w.orderId = ORDER_A
    runtime.mount(RateScreen, {})
    await runtime.settle()
    await serveUntilQuiet()
    const mine = paint()
    expect(mine.text).toContain('RESTO-OF-A')
    expect(mine.text).toContain('1,50') // the tip A paid at checkout (read-only recap)

    signIn(B)
    const first = paint(runtime.render())
    expectNoneOfA(first, 'first frame under B')
    expect(first.text).not.toContain('1,50')

    runtime.commit()
    await serveUntilQuiet()
    expect(net.filter((c) => c.cookie === B).map((c) => c.status)).toEqual([403])
    const settled = paint()
    expect(settled.text).toContain('eat.postDelivery.notFoundTitle')
    expectNoneOfA(settled, 'settled under B')
    expect(settled.text).not.toContain('1,50')
    expect(w.router.push).not.toHaveBeenCalled()
  })
})

// ═══════════════════════════════ /eat/track/[orderId] (PR #21) ══════════════════════════════════
describe('track — the REAL page (merged PR #21) against the REAL order + courier-position routes', () => {
  it('T1 — A\'s tracking (recap + claim section) → the tab moves to B: nothing of A on the first frame, B\'s fresh read is refused by the server, no redirect, A\'s poll is torn down', async () => {
    signIn(A); w.orderId = ORDER_A
    runtime.mount(TrackPage, {})
    await runtime.settle()
    await serveUntilQuiet()
    const mine = paint()
    expect(mine.text).toContain('RESTO-OF-A')
    expect(mine.leaves.some((l) => l.type === stubs.Claim)).toBe(true)

    signIn(B)
    const first = paint(runtime.render())
    expectNoneOfA(first, 'first frame under B')
    expect(first.leaves.some((l) => l.type === stubs.Claim || l.type === stubs.Map)).toBe(false)

    runtime.commit()
    expect(open().map((c) => [c.url, c.cookie])).toEqual([
      [`/api/orders/${ORDER_A}`, B],
      [`/api/orders/${ORDER_A}/courier-position`, B],
    ])
    await serveUntilQuiet()
    expect(net.filter((c) => c.cookie === B).map((c) => c.status)).toEqual([403, 404])
    const settled = paint()
    expect(settled.text).toContain('eat.track.notFound')
    expectNoneOfA(settled, 'settled under B')
    expect(w.router.push).not.toHaveBeenCalled()
    runtime.unmount() // tears the 15 s poll interval down
  })
})
