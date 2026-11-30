import { describe, it, expect, beforeEach, vi } from 'vitest'

// R96 — route-level mapping: a checkout starter that finds the target PAID meanwhile throws
// CheckoutAlreadyPaidError → the route answers an honest 409 'already_paid' and NO pay URL.
const { db, caller, start } = vi.hoisted(() => ({
  db: { supplyOrder: { findUnique: vi.fn() } },
  caller: vi.fn(),
  start: vi.fn(),
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('@/lib/operator-session', () => ({ callerOperator: caller }))
vi.mock('@/lib/supplier-connect', () => ({ isSupplierConnectEnabled: () => true }))
vi.mock('@/lib/trusted-origin', () => ({ trustedOrigin: () => 'https://app.test' }))
vi.mock('@/lib/supply-payment', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/supply-payment')>()
  return { ...real, startSupplyOrderCheckout: start }
})

import { POST } from '@/app/api/marketplace/orders/[id]/pay/route'
import { CheckoutAlreadyPaidError } from '@/lib/supply-payment'

const ORDER = {
  id: 'o1', operatorId: 'op1', status: 'confirmed', paymentStatus: 'pending', totalCents: 25000,
  supplierProfile: { status: 'active', stripeAccountId: 'acct_s', payoutStatus: 'active' },
}
const call = () => POST(new Request('https://app.test/api/marketplace/orders/o1/pay', { method: 'POST' }), { params: { id: 'o1' } })

beforeEach(() => {
  vi.clearAllMocks()
  caller.mockResolvedValue({ id: 'op1', role: 'restaurant' })
  db.supplyOrder.findUnique.mockResolvedValue(ORDER)
})

describe('R96 — marketplace pay: CheckoutAlreadyPaidError → 409, no URL', () => {
  it('paid during the (re)start → 409 already_paid, no url in the body', async () => {
    start.mockRejectedValueOnce(new CheckoutAlreadyPaidError('supply_order'))
    const res = await call()
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'Déjà réglé.', code: 'already_paid' })
  })
  it('control: normal start → 200 with url', async () => {
    start.mockResolvedValueOnce({ url: 'https://checkout.stripe.test/cs', sessionId: 'cs', chargedCents: 23750 })
    const res = await call()
    expect(res.status).toBe(200)
    expect((await res.json()).url).toContain('checkout')
  })
  it('any other error stays a 500 (not disguised as already paid)', async () => {
    start.mockRejectedValueOnce(new Error('stripe down'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await call()).status).toBe(500)
  })
})
