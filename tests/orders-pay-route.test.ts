import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

// ── WP-MONEY-04 (2/2) · POST /api/orders/[id]/pay — charge amount + fee ────────
// composition + ConnectRouting (destination vs platform) + byte-identity-when-OFF.
// Real pure math runs (commission / promotions); Stripe + prisma + the royalty/tip
// writers are mocked. eurosToCents is kept REAL so the amount/fee assertions bite.
// PROBE: tipCents is read ONLY behind isTipsEnabled() (route line 129) — so with
// TIPS OFF the charge/fee are byte-identical even if the column holds a value.

const { db, stripe, getToken, franchise, ledger } = vi.hoisted(() => ({
  db: {
    order:      { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    restaurant: { findUnique: vi.fn() },
  },
  stripe: {
    createTicketPayment: vi.fn(),
    retrieveIntent: vi.fn(),
    cancelIntent: vi.fn(),
    getPublishableKey: vi.fn(() => 'pk_test'),
    eurosToCents: (e: number) => Math.round(e * 100), // REAL — the maths depends on it
  },
  getToken: vi.fn(),
  franchise: { computeFranchiseRoyalty: vi.fn(), recordFranchiseRoyalty: vi.fn() },
  ledger: { recordCourierTipLedgerEntry: vi.fn() },
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('@/lib/stripe', () => stripe)
vi.mock('next-auth/jwt', () => ({ getToken }))
vi.mock('@/lib/franchise-royalty', () => franchise)
vi.mock('@/lib/ledger', () => ledger)
// KEEP REAL: @/lib/commission, @/lib/promotions, @/lib/tips (env-driven)

import { POST } from '@/app/api/orders/[id]/pay/route'

const pay = (id = 'o1') => POST(new NextRequest(`http://x/api/orders/${id}/pay`, { method: 'POST' }), { params: { id } })

// EUR floats on the Order (schema), cents everywhere in the fee math.
const ORDER = {
  id: 'o1', consumerId: 'c1', restaurantId: 'r1', status: 'received',
  subtotal: 100, deliveryFee: 5, total: 105, fulfillmentType: 'delivery',
  stripePaymentIntentId: null, paymentStatus: 'pending', pointOfSaleId: null,
  paymentMethod: 'card', // P0-29: the route now reads + guards the payment mode
  loyaltyCreditCents: 0, smallOrderFeeCents: 0, tipCents: 0,
}
const ROUTED = { stripeAccountId: 'acct_x', stripeAccountStatus: 'active', commissionRateDineIn: null, commissionRatePickup: null, commissionRateDelivery: null, commissionFreeUntil: null }
const PLATFORM = { stripeAccountId: null, stripeAccountStatus: null, commissionRateDineIn: null, commissionRatePickup: null, commissionRateDelivery: null, commissionFreeUntil: null }
const opts = () => stripe.createTicketPayment.mock.calls[0][0] as any

beforeEach(() => {
  vi.clearAllMocks()
  getToken.mockResolvedValue({ sub: 'c1' })
  db.order.findUnique.mockResolvedValue(ORDER)
  db.restaurant.findUnique.mockResolvedValue(ROUTED)
  db.order.update.mockResolvedValue({})
  db.order.updateMany.mockResolvedValue({ count: 1 }) // R96: CAS write in /pay
  franchise.computeFranchiseRoyalty.mockResolvedValue({ royaltyCents: 0, franchisorOperatorId: null, pointOfSaleId: null, rate: 0 })
  ledger.recordCourierTipLedgerEntry.mockResolvedValue({ ok: true })
  stripe.createTicketPayment.mockImplementation(async (o: any) => ({
    id: 'pi_new', client_secret: 'cs_123',
    amount: o.amountCents,
    application_fee_amount: o.connect?.applicationFeeCents ?? 0,
    transfer_data: o.connect ? { destination: o.connect.destination } : undefined,
  }))
})
afterEach(() => { delete process.env.TIPS_ENABLED; delete process.env.FRANCHISE_ROYALTY_ENABLED; delete process.env.COMMISSION_BASE })

describe('guards — no Stripe call on any rejected path', () => {
  it('401 no token', async () => { getToken.mockResolvedValue(null); expect((await pay()).status).toBe(401); expect(stripe.createTicketPayment).not.toHaveBeenCalled() })
  it('404 order missing', async () => { db.order.findUnique.mockResolvedValue(null); expect((await pay()).status).toBe(404) })
  it('403 not the owner', async () => { getToken.mockResolvedValue({ sub: 'other' }); expect((await pay()).status).toBe(403); expect(stripe.createTicketPayment).not.toHaveBeenCalled() })
  it('409 already paid', async () => { db.order.findUnique.mockResolvedValue({ ...ORDER, paymentStatus: 'paid' }); expect((await pay()).status).toBe(409) })
  it('400 cancelled', async () => { db.order.findUnique.mockResolvedValue({ ...ORDER, status: 'cancelled' }); expect((await pay()).status).toBe(400) })
  // LOT 6 — une commande expirée (lazy expiry) n'est PLUS payable : la source de
  // la file 'reconcile_manual' est fermée AVANT tout appel Stripe.
  it("409 order_expired — une commande 'expired' n'est plus payable, aucun appel Stripe", async () => {
    db.order.findUnique.mockResolvedValue({ ...ORDER, status: 'expired' })
    const res = await pay()
    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe('order_expired')
    expect(stripe.createTicketPayment).not.toHaveBeenCalled()
  })
  it('400 amount below Stripe minimum', async () => { db.order.findUnique.mockResolvedValue({ ...ORDER, total: 0.3 }); expect((await pay()).status).toBe(400) })
  // P0-29 (vague 2 — Q2/Q8): the card rail refuses any NON-CARD order — closes the
  // legacy double-collection door (cash rows created before P0-02 were card-payable).
  it("⭐ P0-29: 409 payment_method_mismatch on a legacy 'cash' order — no Stripe, no write, attempt traced", async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    db.order.findUnique.mockResolvedValue({ ...ORDER, paymentMethod: 'cash' })
    const res = await pay()
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ code: 'payment_method_mismatch' })
    expect(stripe.createTicketPayment).not.toHaveBeenCalled()
    expect(db.order.update).not.toHaveBeenCalled(); expect(db.order.updateMany).not.toHaveBeenCalled()
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('[P0-29]'))
    warnSpy.mockRestore()
  })
})

describe('ROUTED (Connect active) — destination charge + fee on the food base', () => {
  it('delivery, no flags: amount, fee=12% of subtotal, connect + metadata + idempotencyKey', async () => {
    const res = await pay()
    expect(res.status).toBe(201)
    const o = opts()
    expect(o.amountCents).toBe(10500)                                  // eurosToCents(105)
    expect(o.connect).toEqual({ destination: 'acct_x', applicationFeeCents: 1200 }) // round(10000*0.12)
    expect(o.extraMetadata.orderId).toBe('o1')
    expect(o.extraMetadata.grubano_channel).toBe('delivery')
    expect(o.extraMetadata).not.toHaveProperty('courier_tip_cents')
    expect(o.extraMetadata).not.toHaveProperty('franchise_royalty_cents')
    expect(o.idempotencyKey).toBe('orderpay-o1-10500-1200-first')
    // resto net = amount − fee = 9300 (subtotal+delivery − commission)
    expect(o.amountCents - o.connect.applicationFeeCents).toBe(9300)
  })
})

describe('D5 — CONNECT-READY GATE : sans Connect actif, /pay REFUSE avant tout appel Stripe', () => {
  // Le harnais global ouvre ALLOW_PLATFORM_FALLBACK (vitest.config env) — ici
  // on prouve le comportement PAR DÉFAUT (var absente = refus).
  beforeEach(() => { delete process.env.ALLOW_PLATFORM_FALLBACK })
  afterEach(() => { process.env.ALLOW_PLATFORM_FALLBACK = 'true' })
  it('409 restaurant_not_payable quand stripeAccountStatus nest pas active — aucun PI créé', async () => {
    db.restaurant.findUnique.mockResolvedValue(PLATFORM)
    const res = await pay()
    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe('restaurant_not_payable')
    expect(stripe.createTicketPayment).not.toHaveBeenCalled()
  })
  it('409 aussi quand stripeAccountId est null même avec status active', async () => {
    db.restaurant.findUnique.mockResolvedValue({ ...ROUTED, stripeAccountId: null })
    const res = await pay()
    expect(res.status).toBe(409)
    expect(stripe.createTicketPayment).not.toHaveBeenCalled()
  })
  it("la clé d'ouverture doit être STRICTEMENT 'true' — '1' reste bloquant", async () => {
    process.env.ALLOW_PLATFORM_FALLBACK = '1'
    db.restaurant.findUnique.mockResolvedValue(PLATFORM)
    const res = await pay()
    expect(res.status).toBe(409)
    delete process.env.ALLOW_PLATFORM_FALLBACK
  })
})

describe('PLATFORM fallback (Connect not active) — QA uniquement via ALLOW_PLATFORM_FALLBACK', () => {
  beforeEach(() => { process.env.ALLOW_PLATFORM_FALLBACK = 'true' })
  afterEach(() => { delete process.env.ALLOW_PLATFORM_FALLBACK })
  it('no transfer_data / no application_fee when stripeAccountStatus !== active', async () => {
    db.restaurant.findUnique.mockResolvedValue(PLATFORM)
    const res = await pay()
    expect(res.status).toBe(201)
    const o = opts()
    expect(o.connect).toBeUndefined()
    expect(o.amountCents).toBe(10500)
  })
  it('also platform when stripeAccountId is null but status somehow active', async () => {
    db.restaurant.findUnique.mockResolvedValue({ ...ROUTED, stripeAccountId: null })
    await pay()
    expect(opts().connect).toBeUndefined()
  })
})

describe('byte-identity when OFF — the money-safety gate', () => {
  it('TIPS OFF: even if order.tipCents column = 500, the charge/fee are byte-identical (tip gated)', async () => {
    db.order.findUnique.mockResolvedValue({ ...ORDER, tipCents: 500 }) // column has a value…
    await pay()                                                        // …but TIPS_ENABLED is unset
    const o = opts()
    expect(o.amountCents).toBe(10500)
    expect(o.connect.applicationFeeCents).toBe(1200)     // identical to the no-tip baseline
    expect(o.extraMetadata).not.toHaveProperty('courier_tip_cents')
    expect(ledger.recordCourierTipLedgerEntry).not.toHaveBeenCalled()
  })
  it('FRANCHISE_ROYALTY OFF: no royalty in the fee, no franchise metadata, no accrual', async () => {
    await pay()
    expect(opts().connect.applicationFeeCents).toBe(1200)
    expect(franchise.recordFranchiseRoyalty).not.toHaveBeenCalled()
  })
})

describe('TIPS ON — tip held in the application_fee, cancels for the resto', () => {
  it('tip added to fee (not resto net) + metadata + ledger accrual', async () => {
    process.env.TIPS_ENABLED = 'true'
    db.order.findUnique.mockResolvedValue({ ...ORDER, total: 108, tipCents: 300 }) // 105 + 3€ tip
    const res = await pay()
    expect(res.status).toBe(201)
    const o = opts()
    expect(o.amountCents).toBe(10800)
    expect(o.connect.applicationFeeCents).toBe(1500)           // 1200 commission + 300 tip
    expect(o.extraMetadata.courier_tip_cents).toBe('300')
    expect(ledger.recordCourierTipLedgerEntry).toHaveBeenCalledTimes(1)
    // resto net unchanged vs no-tip: 10800 − 1500 = 9300
    expect(o.amountCents - o.connect.applicationFeeCents).toBe(9300)
  })
})

describe('loyalty credit — absorbed by Grubano fee, resto net PLEIN', () => {
  it('credit floors the app fee (grossFee − credit), resto net identical', async () => {
    // total already has the 2€ credit deducted → 103; column reports 200c credit
    db.order.findUnique.mockResolvedValue({ ...ORDER, total: 103, loyaltyCreditCents: 200 })
    await pay()
    const o = opts()
    expect(o.amountCents).toBe(10300)
    expect(o.connect.applicationFeeCents).toBe(1000)       // 1200 − 200 credit
    expect(o.amountCents - o.connect.applicationFeeCents).toBe(9300) // resto still touches plein
  })
})

describe('idempotent reuse', () => {
  it('existing PI already succeeded → 409, no new charge', async () => {
    db.order.findUnique.mockResolvedValue({ ...ORDER, stripePaymentIntentId: 'pi_old' })
    stripe.retrieveIntent.mockResolvedValue({ id: 'pi_old', status: 'succeeded' })
    expect((await pay()).status).toBe(409)
    expect(stripe.createTicketPayment).not.toHaveBeenCalled()
  })
})

// ── R96 — paid → pending race on the B2C /pay write (optimistic concurrency) ────────────────
// The re-read after a lost CAS is the ONLY read selecting exactly { paymentStatus, stripePaymentIntentId }.
const reReadReturns = (row: { paymentStatus: string; stripePaymentIntentId: string | null }) =>
  db.order.findUnique.mockImplementation(async (a: { select?: Record<string, boolean> }) => {
    const keys = Object.keys(a?.select ?? {}).sort().join(',')
    return keys === 'paymentStatus,stripePaymentIntentId' ? row : ORDER
  })
describe('R96 — /pay never rewrites a row that changed since it was read', () => {
  it('CAS where binds the READ paymentStatus + PI', async () => {
    expect((await pay()).status).toBe(201)
    expect(db.order.updateMany.mock.calls[0][0]).toEqual({
      where: { id: 'o1', paymentStatus: 'pending', stripePaymentIntentId: null },
      data:  { stripePaymentIntentId: 'pi_new', paymentStatus: 'pending' },
    })
    expect(db.order.update).not.toHaveBeenCalled()
  })
  it('webhook marked the order PAID meanwhile → 409 payment_state_changed, NO client secret, no royalty/tip accrual', async () => {
    process.env.FRANCHISE_ROYALTY_ENABLED = 'true'
    db.order.updateMany.mockResolvedValueOnce({ count: 0 })
    reReadReturns({ paymentStatus: 'paid', stripePaymentIntentId: 'pi_old' })
    const res = await pay()
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.code).toBe('payment_state_changed')
    expect(JSON.stringify(body)).not.toContain('cs_123')
    expect(franchise.recordFranchiseRoyalty).not.toHaveBeenCalled()
    expect(ledger.recordCourierTipLedgerEntry).not.toHaveBeenCalled()
  })
  it('concurrent twin stored the SAME PI (same idempotency key) → 201 as normal', async () => {
    db.order.updateMany.mockResolvedValueOnce({ count: 0 })
    reReadReturns({ paymentStatus: 'pending', stripePaymentIntentId: 'pi_new' })
    const res = await pay()
    expect(res.status).toBe(201)
    expect((await res.json()).clientSecret).toBe('cs_123')
  })
  it('legacy row with NULL paymentStatus: CAS binds IS NULL (not "pending")', async () => {
    db.order.findUnique.mockResolvedValue({ ...ORDER, paymentStatus: null })
    expect((await pay()).status).toBe(201)
    expect(db.order.updateMany.mock.calls[0][0].where).toEqual({ id: 'o1', paymentStatus: null, stripePaymentIntentId: null })
  })
  it('a concurrent request stored ANOTHER PI → 409, our orphan PI is cancelled (best-effort), never the stored one', async () => {
    db.order.updateMany.mockResolvedValueOnce({ count: 0 })
    reReadReturns({ paymentStatus: 'pending', stripePaymentIntentId: 'pi_twin' })
    stripe.cancelIntent.mockResolvedValueOnce({})
    const res = await pay()
    expect(res.status).toBe(409)
    expect(stripe.cancelIntent).toHaveBeenCalledTimes(1)
    expect(stripe.cancelIntent).toHaveBeenCalledWith('pi_new')
  })
  it('cancel failure on the orphan never changes the honest 409', async () => {
    db.order.updateMany.mockResolvedValueOnce({ count: 0 })
    reReadReturns({ paymentStatus: 'paid', stripePaymentIntentId: 'pi_old' })
    stripe.cancelIntent.mockRejectedValueOnce(new Error('stripe down'))
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await pay()).status).toBe(409)
    errSpy.mockRestore()
  })
  it('row already points at OUR PI but is paid → 409 and NO cancel of a paid intent', async () => {
    db.order.updateMany.mockResolvedValueOnce({ count: 0 })
    reReadReturns({ paymentStatus: 'paid', stripePaymentIntentId: 'pi_new' })
    expect((await pay()).status).toBe(409)
    expect(stripe.cancelIntent).not.toHaveBeenCalled()
  })
})
