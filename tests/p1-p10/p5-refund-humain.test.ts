import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// ═════════════════════════════════════════════════════════════════════════════
// P5 — REMBOURSER EN TANT QU'HUMAIN (Sprint 0 — characterization photograph).
//
// Every test asserts the CURRENT behaviour of the code — nothing is fixed here.
// Title prefixes encode the verdict: [PASS-ACTUEL] / [FAIL-ATTENDU: …] /
// [NON-TESTABLE: …].
//
// What the code actually says (read 2026-07-27):
//   • SURFACE app/[locale]/finance/page.tsx — the refund modal is a 'use client'
//     preview: the Confirm button is HARDCODED `disabled aria-disabled` (l.269),
//     there is no network handler, and the page reads NO env flag at all. So the
//     modal is inert with default flags AND with REFUNDS_ENABLED=true — the audit
//     verdict ("refund humain impossible via la surface même flag ON") is
//     confirmed by code reading. Browser-level truth → it.todo below.
//   • RAIL POST /api/orders/[id]/refund → lib/refunds.ts (PLURAL) — the lib
//     itself never reads REFUNDS_ENABLED (header of lib/refunds.ts, C-2 gate
//     report, 2026-07-03). ⚠️ UPDATED BY P0-03 puis P0-26 (vague 1, Q3) : the
//     ROUTE is now ADMIN-GRUBANO-ONLY (requireRefundAdmin, P0-03) AND governed
//     by the SAME regime as /api/admin/refunds/run (P0-26) : rate-limit →
//     REFUNDS_ENABLED kill-switch (default OFF → 403, zero Stripe) → admin gate.
//   → ÉTAT FINAL : flag OFF ⇒ personne ne rembourse (403 explicite) ; flag ON ⇒
//     seul un ADMIN rembourse ; la modale /finance reste inerte dans tous les cas.
//
// Complementary coverage — NOT duplicated here: tests/order-refund.test.ts owns
// the route guards (401/403 admin-gate + audit/404/409 unpaid/400 amount) and
// the pass-through mechanics to a MOCKED lib/refunds. This file instead runs the
// REAL lib/refunds (Stripe client mocked underneath) to characterize the actual
// flag (non-)gating end-to-end on the rail.
// ═════════════════════════════════════════════════════════════════════════════

const { db } = vi.hoisted(() => ({
  db: {
    order:      { findUnique: vi.fn(), update: vi.fn() },
    operator:   { findUnique: vi.fn() },
    operatorRole: { findMany: vi.fn() },
    restaurant: { findUnique: vi.fn() },
    // PHASE 2 (D-A): the route now drives the REAL royalty-aware engine (lib/refund), which
    // records a Refund row and reads the franchise royalty / dispute aggregates.
    refund:           { findFirst: vi.fn(), findUnique: vi.fn(), create: vi.fn(), update: vi.fn(), aggregate: vi.fn() },
    dispute:          { aggregate: vi.fn() },
    franchiseRoyalty: { findUnique: vi.fn(), update: vi.fn() },
    payout:           { findUnique: vi.fn() },
  },
}))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('@/lib/ledger', () => ({ recordRefundLedgerEntry: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/admin-alerts', () => ({ sendAdminMoneyReviewAlert: vi.fn(async () => ({ status: 'sent' })) }))

// P0-03: the route is admin-gated by session (owner scope removed).
const { sessionMock } = vi.hoisted(() => ({ sessionMock: vi.fn() }))
vi.mock('next-auth', () => ({ getServerSession: sessionMock }))
vi.mock('@/lib/auth', () => ({ authOptions: {} }))
const { auditMock } = vi.hoisted(() => ({ auditMock: vi.fn() }))
vi.mock('@/lib/admin-audit', () => ({ recordAdminAudit: auditMock }))

const { emailMock } = vi.hoisted(() => ({ emailMock: vi.fn() }))
vi.mock('@/lib/transactional-emails', () => ({ sendRefundConfirmation: emailMock }))

// The Stripe CLIENT is mocked (no key, no network) but lib/refunds itself runs
// REAL — that is the point: the flag characterization must traverse the real rail.
const { stripe } = vi.hoisted(() => ({
  stripe: {
    paymentIntents: { retrieve: vi.fn() },
    refunds:        { create: vi.fn() },
  },
}))
vi.mock('@/lib/stripe', () => ({ getStripe: () => stripe }))

import { POST } from '@/app/api/orders/[id]/refund/route'
// The gate itself — lives in the SINGULAR engine, NOT on the owner rail.
import { isRefundsEnabled } from '@/lib/refund'

const call = (body?: Record<string, unknown>) =>
  POST(
    new Request('https://app.grubano.com/api/orders/o1/refund', {
      method:  'POST',
      body:    body ? JSON.stringify(body) : undefined,
      headers: { 'content-type': 'application/json' },
    }),
    { params: { id: 'o1' } },
  )

beforeEach(() => {
  vi.clearAllMocks()
  // P0-03: the rail is characterized under the ADMIN session Q3 requires.
  sessionMock.mockResolvedValue({ user: { id: 'adm1', email: 'admin@grubano.com' } })
  auditMock.mockResolvedValue(undefined)
  db.order.findUnique.mockResolvedValue({
    id: 'o1', restaurantId: 'rest1', consumerId: 'cust1',
    paymentStatus: 'paid', stripePaymentIntentId: 'pi_p5',
  })
  // R94 — the admin gate re-reads the operator from the DB by SESSION ID (JWT role/roles never trusted);
  // any other id is the route's customer-email lookup.
  const GATE_ROWS: Record<string, { role: string; email: string; roles: string[] }> = {
    adm1: { role: 'admin',      email: 'admin@grubano.com', roles: [] },
    adm2: { role: 'restaurant', email: 'a2@grubano.com',    roles: ['admin'] },   // secondary admin (OperatorRole)
    op1:  { role: 'restaurant', email: 'resto@x.com',       roles: [] },
  }
  db.operator.findUnique.mockImplementation(async ({ where }: { where: { id?: string } }) =>
    where?.id && GATE_ROWS[where.id]
      ? { id: where.id, role: GATE_ROWS[where.id].role, name: 'N', email: GATE_ROWS[where.id].email, status: 'active' }
      : { email: 'client@example.com', name: 'Client' })
  db.operatorRole.findMany.mockImplementation(async ({ where }: { where: { operatorId: string } }) =>
    (GATE_ROWS[where.operatorId]?.roles ?? []).map(role => ({ role })))
  db.restaurant.findUnique.mockResolvedValue({ name: 'Resto P5' })
  // Platform-flow charge (no transfer_data) → plain refund, routed: false.
  stripe.paymentIntents.retrieve.mockResolvedValue({
    id: 'pi_p5', status: 'succeeded', transfer_data: null,
    latest_charge: { id: 'ch_p5', amount: 2500, amount_refunded: 0, currency: 'eur', metadata: {} },
  })
  // PHASE 2 §8 — the engine reads the Stripe refund STATUS: `succeeded` = money moved.
  stripe.refunds.create.mockResolvedValue({ id: 're_p5', status: 'succeeded', amount: 2500, currency: 'eur', created: 1_700_000_000 })
  // PHASE 2 (D-A) — the REAL engine's DB touches: no failed lock, no interrupted refund,
  // not franchised, Refund row created 'pending' then finalized.
  db.refund.findFirst.mockResolvedValue(null)
  db.refund.findUnique.mockResolvedValue(null)
  db.refund.create.mockImplementation(({ data }: { data: Record<string, unknown> }) => Promise.resolve({ id: 'rf_p5', stripeRefundId: null, ...data }))
  db.refund.update.mockResolvedValue({})
  db.refund.aggregate.mockResolvedValue({ _sum: { royaltyRefundCents: 0, royaltyClawbackCents: 0 } })
  db.dispute.aggregate.mockResolvedValue({ _sum: { royaltyRefundedCents: 0, royaltyClawbackCents: 0 } })
  db.franchiseRoyalty.findUnique.mockResolvedValue(null)
  db.payout.findUnique.mockResolvedValue(null)
  emailMock.mockResolvedValue(undefined)
})

afterEach(() => vi.unstubAllEnvs())

// ─────────────────────────────────────────────────────────────────────────────
// (a)+(b) The SURFACE — /finance refund modal. Client component ('use client',
// local useState only): browser/E2E truth, out of reach of this node harness.
// ─────────────────────────────────────────────────────────────────────────────
describe("P5 — Surface /finance : rembourser en tant qu'humain via l'UI", () => {
  it.todo(
    "[NON-TESTABLE: composant client 'use client' — vérité navigateur/E2E, hors harnais node] " +
    '(a) flags par défaut : la modale remboursement de /finance s\'ouvre mais le bouton ' +
    'Confirmer est hardcodé disabled (app/[locale]/finance/page.tsx:269) — aucun handler, ' +
    'aucun appel réseau : refund humain impossible via la surface',
  )
  it.todo(
    "[NON-TESTABLE: idem — la page ne lit AUCUN flag d'env, le disabled est statique] " +
    '(b) REFUNDS_ENABLED=true : la modale reste identiquement inerte — le flag ne conditionne ' +
    'rien dans le composant → verdict audit CONFIRMÉ par lecture du code : refund humain ' +
    'impossible via la SURFACE même flag ON',
  )
})

// ─────────────────────────────────────────────────────────────────────────────
// The RAIL — POST /api/orders/[id]/refund through the REAL lib/refunds.
// Historique : le rail était flag-indépendant (photographié en Sprint 0), puis
// admin-gaté (P0-03). P0-26 aligne le rail sur le régime de refunds/run : le
// kill-switch REFUNDS_ENABLED a DÉSORMAIS prise — nouvelle photographie ci-dessous.
// ─────────────────────────────────────────────────────────────────────────────
describe('P5 — Rail POST /api/orders/[id]/refund : rail ADMIN (P0-03) + kill-switch (P0-26)', () => {
  it('[PASS-ACTUEL P0-03] un RESTAURATEUR ne peut plus déclencher le rail — 403 + aucun appel Stripe + tentative auditée', async () => {
    vi.stubEnv('REFUNDS_ENABLED', 'true')
    // T-48: the flag alone no longer authorizes anything — a refund window is an EXPIRING
    // lease the application re-checks itself. 'ON' therefore means flag + a valid deadline.
    vi.stubEnv('REFUNDS_WINDOW_UNTIL', new Date(Date.now() + 10 * 60 * 1000).toISOString()) // le flag ouvert isole la garde de RÔLE
    sessionMock.mockResolvedValue({ user: { id: 'op1', email: 'resto@x.com' } })
    const res = await call()
    expect(res.status).toBe(403)
    expect(stripe.refunds.create).not.toHaveBeenCalled()
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'refund.denied' }))
  })

  it("[PASS-ACTUEL P0-26] flag OFF (défaut) : 403 « Remboursements indisponibles » — le kill-switch a désormais prise sur le rail, AUCUN Stripe, même admin", async () => {
    // Deterministic OFF even if the ambient CI env sets the flag ('' !== 'true').
    vi.stubEnv('REFUNDS_ENABLED', '')
    const res = await call()
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ error: 'Remboursements indisponibles', gated: true })
    expect(stripe.refunds.create).not.toHaveBeenCalled()
    expect(stripe.paymentIntents.retrieve).not.toHaveBeenCalled()
  })

  it('[PASS-ACTUEL · PHASE 2 D-A] flag ON + admin : le rail rembourse réellement via le MOTEUR royalty-aware — 200 + refund Stripe créé (curseur cumul `refund:<orderId>:<déjà remboursé>`)', async () => {
    vi.stubEnv('REFUNDS_ENABLED', 'true')
    // T-48: the flag alone no longer authorizes anything — a refund window is an EXPIRING
    // lease the application re-checks itself. 'ON' therefore means flag + a valid deadline.
    vi.stubEnv('REFUNDS_WINDOW_UNTIL', new Date(Date.now() + 10 * 60 * 1000).toISOString())
    const res = await call() // empty body = full refund of the remainder
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      refundId: 're_p5', refundedCents: 2500, remainingCents: 0, routed: false,
    })
    expect(stripe.refunds.create).toHaveBeenCalledTimes(1)
    // Phase 2 : la clé est le curseur cumul du moteur (anti-double cross-rail), plus la clé
    // état-dépendante de l'ancien rail A ; le refund est tagué avec la ligne Refund + la commande.
    expect(stripe.refunds.create).toHaveBeenCalledWith(
      { payment_intent: 'pi_p5', amount: 2500, metadata: { grubano_refund_row: 'rf_p5', orderId: 'o1' } },
      { idempotencyKey: 'refund:o1:0' },
    )
    // Une ligne Refund est écrite (audit + curseur) puis finalisée 'succeeded' (statut Stripe vérifié).
    expect(db.refund.create).toHaveBeenCalledTimes(1)
    expect(db.refund.update.mock.calls.some((c) => c[0]?.data?.status === 'succeeded')).toBe(true)
  })

  it('[PASS-ACTUEL] le rail ne mute jamais paymentStatus (le ledger webhook est la vérité)', async () => {
    vi.stubEnv('REFUNDS_ENABLED', 'true')
    // T-48: the flag alone no longer authorizes anything — a refund window is an EXPIRING
    // lease the application re-checks itself. 'ON' therefore means flag + a valid deadline.
    vi.stubEnv('REFUNDS_WINDOW_UNTIL', new Date(Date.now() + 10 * 60 * 1000).toISOString())
    await call()
    expect(db.order.update).not.toHaveBeenCalled()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// The CONTRAST — the REFUNDS_ENABLED gate DOES exist, but in lib/refund.ts
// (SINGULAR engine: admin/claims/dispute/webhook rails), NOT on the owner rail
// characterized above. Photographing the gate function pins where the
// kill-switch actually bites.
// ─────────────────────────────────────────────────────────────────────────────
describe('P5 — Contraste : le gate REFUNDS_ENABLED vit dans lib/refund (moteur), pas sur le rail owner', () => {
  it('[PASS-ACTUEL] isRefundsEnabled() : défaut OFF — flag absent/vide → false', () => {
    vi.stubEnv('REFUNDS_ENABLED', '')
    expect(isRefundsEnabled()).toBe(false)
  })

  it("[PASS-ACTUEL] isRefundsEnabled() : seul le string exact 'true' active — 'TRUE' et '1' → false", () => {
    vi.stubEnv('REFUNDS_ENABLED', 'true')
    // T-48: the flag alone no longer authorizes anything — a refund window is an EXPIRING
    // lease the application re-checks itself. 'ON' therefore means flag + a valid deadline.
    vi.stubEnv('REFUNDS_WINDOW_UNTIL', new Date(Date.now() + 10 * 60 * 1000).toISOString())
    expect(isRefundsEnabled()).toBe(true)

    vi.stubEnv('REFUNDS_ENABLED', 'TRUE')
    expect(isRefundsEnabled()).toBe(false)

    vi.stubEnv('REFUNDS_ENABLED', '1')
    expect(isRefundsEnabled()).toBe(false)
  })
})
