import { NextResponse } from 'next/server'
import type { NextRequest } from 'next/server'
import { getToken } from 'next-auth/jwt'
import { prisma } from '@/lib/prisma'
import { rateLimit } from '@/lib/rate-limit'
import { centsPerPoint, pointsToCents } from '@/lib/loyalty'
import { loyaltyCustomerWhereForOperator } from '@/lib/customer-scope'
import { resolveAccountById } from '@/lib/session-account'

const TIER_THRESHOLDS = [
  { tier: 'bronze',  min: 0,   next: 'Silver',  nextPts: 100 },
  { tier: 'silver',  min: 100, next: 'Gold',    nextPts: 200 },
  { tier: 'gold',    min: 200, next: 'Platine', nextPts: 400 },
  { tier: 'platine', min: 400, next: null,       nextPts: null },
]

// Chantier fidélité L2 — the points now buy a GRUBANO-financed € CREDIT, not a
// named reward. The misleading « Boisson / Dessert / Plat / Repas » catalogue is
// replaced by a euro-credit scale computed from the REAL conversion rate
// (lib/loyalty.pointsToCents — never a hardcoded rate). Milestones mirror the
// tier points so the scale reads naturally. (Verified: no client read the old
// `available_rewards` field — safe to drop, choice noted.)
const CREDIT_MILESTONE_POINTS = [100, 200, 400]
function creditScale() {
  return CREDIT_MILESTONE_POINTS.map((points) => ({
    points,
    euros: pointsToCents(points) / 100,
  }))
}

// ── GET /api/loyalty/wallet[?email=] ──────────────────────────────────────────
// Two modes:
//   • ?email=  → explicit lookup (operator/admin views — unchanged contract);
//   • no param → the CONNECTED consumer's own wallet (session email). This is the
//     mode /eat/account and the /eat/cart loyalty toggle use — previously the
//     route 400'd without ?email, so the consumer balance silently read 0.
// The response now also exposes a camelCase `pointsBalance` alias + the loyalty
// conversion rate so the consumer app can render the balance and the
// points→euros scale (the exact spendable credit is still resolved server-side
// at checkout, chantier fidélité L1).

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url)
    const explicitEmail = searchParams.get('email')

    // WP-SEC-03 — throttle the ?email= enumeration path (per-IP, before any auth/DB).
    if (explicitEmail) {
      const limited = rateLimit(req, 'wallet_email', { limitDefault: 20, windowDefault: 60 })
      if (limited) return limited
    }

    const token = await getToken({ req })

    // R98 — the JWT e-mail and role are frozen at sign-in: after an e-mail change the old
    // address may belong to ANOTHER account, and a revoked/suspended role keeps its JWT.
    // Identity = the stable id (token.sub) re-read from the DB; e-mail, primary role and
    // status come from that row only. Fail-closed: 401 unknown id, 403 status, 503 DB error.
    if (!explicitEmail && !token) {
      // Unchanged contract for an anonymous consumer-mode call (no data, no DB read).
      return NextResponse.json({ error: 'email requis' }, { status: 400 })
    }
    if (!token) {
      return NextResponse.json({ error: 'Authentification requise' }, { status: 401 })
    }
    const caller = await resolveAccountById(token.sub)
    if (!caller.ok) {
      const error = caller.status === 401 ? 'Authentification requise'
        : caller.status === 503 ? 'Service momentanément indisponible' : 'Accès refusé'
      return NextResponse.json({ error }, { status: caller.status })
    }
    const account = caller.account

    // A restaurateur consulting an explicit ?email= is scoped to HIS OWN customers
    // (SEC — cross-tenant). Admin keeps the platform-wide view; a consumer only ever
    // reads their own wallet via the session fallback.
    let email: string | null
    let scopeToOperatorId: string | null = null   // non-null ⇒ scope to this operator's tenant
    if (explicitEmail) {
      // WP-SEC-01 — an explicit ?email= lookup is an OPERATOR/ADMIN action (the
      // /loyalty screen consulting a client wallet). A consumer may ONLY read their
      // OWN wallet, via the session fallback below.
      // R98 — the PRIMARY role read from the DB (same rule the JWT `role` carried — no
      // widening to secondary OperatorRole rows). Admin additionally requires 'active'
      // (same rule as lib/admin-guard checkAdmin).
      const isAdmin = account.role === 'admin' && account.status === 'active'
      const isRestaurant = account.role === 'restaurant'
      if (!isAdmin && !isRestaurant) {
        return NextResponse.json({ error: 'Accès refusé' }, { status: 403 })
      }
      email = explicitEmail
      // WP-SEC-02 — a restaurant caller is fenced to customers who ordered chez lui,
      // by its DB id; admin (no operator tenant) keeps the unscoped view.
      if (isRestaurant) scopeToOperatorId = account.id
    } else {
      // No explicit email → the authenticated consumer's own wallet, keyed by the
      // CURRENT DB e-mail (never the JWT e-mail — R98).
      email = account.email
    }

    if (!email) {
      return NextResponse.json({ error: 'email requis' }, { status: 400 })
    }

    let customer
    if (scopeToOperatorId) {
      // Tenant-scoped: the customer must have ordered at one of the caller's own
      // brands/restaurants (same fence as the /customers screen), and only the
      // caller's OWN brand orders are returned (no competitor brand names leak).
      const scopedWhere = await loyaltyCustomerWhereForOperator(scopeToOperatorId)
      customer = await prisma.loyaltyCustomer.findFirst({
        where:   { AND: [{ email }, scopedWhere] },
        include: {
          orders: {
            where:   { brand: { operatorId: scopeToOperatorId } },
            orderBy: { validatedAt: 'desc' },
            take:    10,
            include: { brand: { select: { name: true } } },
          },
        },
      })
    } else {
      // Consumer's own wallet OR admin platform-wide lookup — unscoped by design.
      customer = await prisma.loyaltyCustomer.findUnique({
        where:   { email },
        include: {
          orders: {
            orderBy: { validatedAt: 'desc' },
            take:    10,
            include: { brand: { select: { name: true } } },
          },
        },
      })
    }

    if (!customer) {
      // Same 404 whether the customer doesn't exist or isn't the caller's — no oracle.
      return NextResponse.json({ error: 'Client introuvable' }, { status: 404 })
    }

    const tierInfo = TIER_THRESHOLDS.find(t => t.tier === customer.tier) ?? TIER_THRESHOLDS[0]

    // D3 (Phase 1) — the VISIBLE spendable balance floors at 0. The Phase 1 refund
    // clawback never pushes pointsBalance below 0 (it spills into recoveryOffsetPoints
    // instead), so this is defence-in-depth for any legacy negative row: the customer
    // is never shown a negative loyalty balance.
    const visibleBalance = Math.max(0, customer.pointsBalance)

    // THE RESPONSE NAMES THE IDENTITY THE SERVER AUTHENTICATED — ownerId is `token.sub`,
    // the Operator id the cookie authenticated AS, NEVER the queried customer's id (which,
    // on the operator ?email= path, would be the OTHER person's id). A consumer-mode read
    // (no ?email=) and an operator-mode read (?email=) therefore both carry the caller's
    // own id, which is exactly what EatShell needs to refuse a response the browser
    // attached a newer cookie to while React still believes the previous account. Additive
    // — existing callers destructure `pointsBalance`/`points_balance` and ignore the rest.
    // (R98: equal to account.id — resolveAccountById only succeeds when the DB row's id IS token.sub.)
    const ownerId: string | null = typeof token?.sub === 'string' ? token.sub : null

    return NextResponse.json({
      ownerId,
      points_balance:  visibleBalance,
      // camelCase alias — /eat/account and the cart loyalty toggle read this.
      pointsBalance:   visibleBalance,
      // Loyalty conversion scale (cents per point) for the consumer UI (L1).
      centsPerPoint:   centsPerPoint(),
      // ── L2 — the € CREDIT view (replaces the named-reward catalogue) ─────────
      // The balance converted to euros (server rate, never client) + a readable
      // points→€ scale. « Tu as 240 pts = 12 € de crédit ».
      balanceCents:    pointsToCents(visibleBalance),
      balanceEuros:    pointsToCents(visibleBalance) / 100,
      creditScale:     creditScale(),
      tier:            customer.tier,
      next_tier:       tierInfo.next,
      next_tier_pts:   tierInfo.nextPts !== null
        ? tierInfo.nextPts - customer.pointsBalance
        : 0,
      recent_orders:    customer.orders.map(o => ({
        id:          o.id,
        brand:       o.brand.name,
        amount:      o.amount,
        pointsEarned:o.pointsEarned,
        date:        o.validatedAt,
      })),
      referral_code: customer.referralCode.slice(0, 8).toUpperCase(),
    })
  } catch {
    return NextResponse.json({ error: 'Erreur serveur' }, { status: 500 })
  }
}
