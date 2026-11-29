import { NextRequest, NextResponse } from 'next/server'
import { promises as dns } from 'dns'
import nodemailer from 'nodemailer'
import { isMailTransportConfigured, mailUnavailableResponse } from '@/lib/mail-transport-config'
import { z } from 'zod'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { createVerificationToken } from '@/lib/partner-verification'
import { sendAdminNewPartnerEmail } from '@/lib/transactional-emails'
import { resolveClientIp as clientIp } from '@/lib/rate-limit'
import { normalizeIpKey, partnerRegisterLimiter } from '@/lib/partner-register-rate-limit'

// Live network (DNS MX lookup + SMTP) + DB writes — must always run on demand on
// the Node.js runtime (dns / nodemailer are unavailable on the edge runtime).
export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

// ── POST /api/partners/register ───────────────────────────────────────────────
// Secure SELF-SERVE partner (restaurateur) registration. Hardened against the
// privilege-escalation, enumeration and bot abuse called out in the Agent 12
// audit. The role is forced to 'restaurant' SERVER-SIDE — it is NEVER read from
// the body. The partner path is distinguished by HOST (business.grubano.com),
// not by any falsifiable body field.
//
// Flow:
//   1. Host gate   → endpoint only answers on business.grubano.com (404 elsewhere).
//   2. Rate limit  → max 5 submissions / IP / hour (in-memory sliding window).
//   3. Anti-bot    → honeypot field + minimum fill time (light, no dependency).
//   4. Validate    → Zod: name, email (format + MX), RGPD consent. PASSWORDLESS:
//                    no password is collected — the partner signs in by magic-link.
//   5. Anti-enum   → uniform generic response whether or not the email exists.
//   6. Create      → Operator status='pending', role='restaurant', consentAt set,
//                    password=null (passwordless — sign-in is magic-link only);
//                    SHA-256-hashed verification token (24h) stored on the row.
//                    NO Restaurant row is created here (data minimisation — the
//                    address/city are collected later at onboarding, and that
//                    Restaurant must start isActive=false until admin approval).
//   7. Email        → SMTP verification link → GET /api/partners/verify-email.
//
// A 'pending' partner cannot log in (lib/auth.ts) and has no live restaurant, so
// it can never publish or appear on /eat.

const PARTNER_HOST = 'business.grubano.com'

// ── Host gate ─────────────────────────────────────────────────────────────────
// The host is taken from the (proxy-set) Host / X-Forwarded-Host header — it
// cannot be spoofed via the request body, which is the property we need. In
// dev/staging, PARTNER_REGISTER_ALLOW_HOST opens extra hosts (comma-separated,
// or '*' to allow any) so the flow is testable WITHOUT the production subdomain.
// This is an env-only escape hatch — never a body field.
//
// R33 — the o2switch front end does NOT rewrite forwarding headers (Mission 5,
// V-5), so this value is client-controlled. It must be a well-formed authority
// (hostname or [IPv6], optional numeric port ≤ 65535) — nothing else. Without
// this, "business.grubano.com:@evil.example" passed the gate (text before the
// first ':' is the partner host) AND was copied verbatim into the e-mailed
// verification link, whose real host is then evil.example (userinfo syntax).
// The link is now built from this parsed authority, never from the raw header.
const AUTHORITY_RE =
  /^((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*|\[[0-9a-f:.]+\])(?::(\d{1,5}))?$/

function requestAuthority(req: NextRequest): { hostname: string; authority: string } | null {
  const raw = (req.headers.get('x-forwarded-host') ?? req.headers.get('host') ?? '').trim().toLowerCase()
  const m = AUTHORITY_RE.exec(raw)
  if (!m) return null
  if (m[2] !== undefined && Number(m[2]) > 65535) return null
  return { hostname: m[1], authority: m[2] !== undefined ? `${m[1]}:${m[2]}` : m[1] }
}

function hostAllowed(req: NextRequest): boolean {
  const parsed = requestAuthority(req)
  if (!parsed) return false
  const host = parsed.hostname
  if (host === PARTNER_HOST) return true

  const list = allowList()
  return list.includes('*') || list.includes(host)
}

function allowList(): string[] {
  const allow = process.env.PARTNER_REGISTER_ALLOW_HOST
  return allow ? allow.split(',').map(s => s.trim().toLowerCase()).filter(Boolean) : []
}

// R33-B — plain-http verification links are allowed ONLY for local development:
// a loopback hostname (localhost, *.localhost, 127.0.0.0/8, [::1]) that is named
// EXPLICITLY in PARTNER_REGISTER_ALLOW_HOST (the '*' wildcard does not count).
// Every other host — business.grubano.com first — always gets https, whatever
// X-Forwarded-Proto says (that header is client-controlled here, V-5).
function isLoopbackHostname(host: string): boolean {
  return host === 'localhost' || host.endsWith('.localhost') ||
    host === '[::1]' || /^127(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/.test(host)
}
function plainHttpAllowed(host: string): boolean {
  return host !== PARTNER_HOST && isLoopbackHostname(host) && allowList().includes(host)
}

// ── Per-IP rate limit (in-memory sliding window) ──────────────────────────────
// Process-local — fine on the long-running Passenger Node process. Not a
// distributed limiter; it's the "light anti-bot, no heavy dependency" the spec
// asks for. Same policy as before (5 / client / hour); R33 moved it into
// lib/partner-register-rate-limit: hard cap on tracked keys, amortised O(1)
// expiry, IPv6 bucketed per /64, oversized values truncated. The client address
// itself still comes from the shared resolver — trust strategy unchanged.
function rateLimited(ip: string): boolean {
  return partnerRegisterLimiter.hit(normalizeIpKey(ip))
}

// ── Email domain MX check (typo / throwaway guard) ────────────────────────────
async function domainAcceptsMail(email: string): Promise<boolean> {
  const domain = email.split('@')[1]
  if (!domain) return false
  try {
    const mx = await dns.resolveMx(domain)
    if (Array.isArray(mx) && mx.length > 0) return true
  } catch {
    /* fall through to implicit-MX (A/AAAA) check */
  }
  // RFC 5321 implicit MX: a domain with only an A/AAAA record can still receive mail.
  try {
    const a = await dns.resolve(domain)
    return Array.isArray(a) && a.length > 0
  } catch {
    return false
  }
}

// ── Validation ────────────────────────────────────────────────────────────────
const partnerSchema = z.object({
  name:     z.string().min(2, 'Nom trop court').max(80, 'Nom trop long'),
  email:    z.string().email('Email invalide'),
  // PASSWORDLESS: no password field. Sign-in is by magic-link (/auth/magic). A
  // `password` sent by an old client is ignored (zod strips unknown keys).
  // RGPD: explicit, mandatory consent — timestamped in DB (consentAt).
  consent:  z.boolean().refine(v => v === true, { message: 'Consentement requis' }),
  // Anti-bot (light) — both optional, checked only when present:
  //   website        → honeypot; a real form leaves it empty.
  //   formStartedAt  → epoch ms the form was rendered; a human takes ≥ 2s.
  website:       z.string().optional(),
  formStartedAt: z.number().int().optional(),
})

const MIN_FILL_MS = 2000

// Uniform response — identical whether the email is new or already registered,
// or whether a bot tripped the honeypot/timing trap. This is the anti-enumeration
// guarantee: the response never reveals whether an account exists.
function genericOk() {
  return NextResponse.json({
    ok: true,
    message:
      "Si ces informations sont valides, un e-mail de vérification vient d'être " +
      'envoyé. Vérifiez votre boîte de réception (pensez à regarder les spams), ' +
      'activez votre compte, puis connectez-vous par lien magique.',
  })
}

// ── R31: unique-violation on Operator.email (concurrent signup race) ──────────
// Prisma P2002 reports the violated constraint in meta.target: on MySQL it is the
// index NAME — 'Operator_email_key' (Prisma ≥3 default, no @map in the schema) or
// the legacy Prisma 2 'Operator.email_unique' if the table predates it; other
// connectors give the field list (['email']). Anything else — another constraint,
// missing metadata, a non-Prisma error — is NOT recognised, so it is never
// silently swallowed (falls through to the generic 500 path, as before).
const OPERATOR_EMAIL_UNIQUE_TARGETS = new Set(['Operator_email_key', 'Operator.email_unique', 'email'])
function isOperatorEmailUniqueViolation(err: unknown): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') return false
  const target = (err.meta as { target?: unknown } | undefined)?.target
  if (typeof target === 'string') return OPERATOR_EMAIL_UNIQUE_TARGETS.has(target)
  if (Array.isArray(target)) return target.length === 1 && target[0] === 'email'
  return false
}

// ── SMTP (same transport config as the rest of the app) ───────────────────────
const transporter = nodemailer.createTransport({
  host:   process.env.SMTP_HOST || 'mail.grubano.com',
  port:   587,
  secure: false,
  auth: {
    user: process.env.SMTP_USER || 'contact@grubano.com',
    pass: process.env.SMTP_PASS,
  },
})

const PARTNER_VERIFY_SUBJECT = 'Confirmez votre e-mail — espace partenaire Grubano'

// R36 — the HOST of the e-mailed link is a trust decision, separate from the
// gate. The '*' wildcard only opens the endpoint (dev / staging testing); it
// NEVER lets a client-supplied Host / X-Forwarded-Host (V-5: not rewritten by
// the front end) choose where the token is sent. Order:
//   1. PARTNER_APP_URL only if it is a canonical, trusted origin (HTTPS,
//      or explicitly allowed HTTP loopback for local development);
//   2. the request authority, ONLY if its hostname is business.grubano.com or is
//      named EXPLICITLY in PARTNER_REGISTER_ALLOW_HOST (R33 / R33-B unchanged:
//      port kept, https unless explicit loopback + http);
//   3. a first-party Grubano portal reached through '*' only: https, bare
//      hostname (the client-supplied port is dropped);
//   4. otherwise the canonical https://business.grubano.com — never a third party.
const FIRST_PARTY_LINK_HOSTS = new Set([PARTNER_HOST, 'app.grubano.com', 'grubano.com'])
const CANONICAL_BASE = `https://${PARTNER_HOST}`

let warnedBadAppUrl = false
function configuredAppUrl(): string | null {
  const raw = process.env.PARTNER_APP_URL
  if (!raw) return null
  try {
    const u = new URL(raw)
    // Config is privileged, but a mistaken, hostile or copied value must not
    // redirect a verification token off the intended first-party/explicit host.
    const allowHost = FIRST_PARTY_LINK_HOSTS.has(u.hostname) || allowList().includes(u.hostname)
    const allowProtocol = u.protocol === 'https:' ||
      (u.protocol === 'http:' && plainHttpAllowed(u.hostname))
    const bareOrigin = raw === u.origin || raw === `${u.origin}/`
    if (allowHost && allowProtocol && bareOrigin && !u.username && !u.password &&
        !u.search && !u.hash && u.pathname === '/') {
      return u.origin
    }
  } catch { /* fail closed on malformed config */ }
  if (!warnedBadAppUrl) {
    warnedBadAppUrl = true
    console.warn('[POST /api/partners/register] PARTNER_APP_URL invalid or untrusted — ignored')
  }
  return null
}

function appBaseUrl(req: NextRequest): string {
  const configured = configuredAppUrl()
  if (configured) return configured
  const parsed = requestAuthority(req)
  if (!parsed) return CANONICAL_BASE
  const host = parsed.hostname
  if (host === PARTNER_HOST || allowList().includes(host)) {
    // R33: authority already validated by the gate — never the raw header.
    // R33-B: https unless explicit loopback dev host AND the request says http.
    const protoToken = /^\s*([a-z]+)/i.exec(req.headers.get('x-forwarded-proto') ?? '')?.[1]?.toLowerCase()
    const proto = protoToken === 'http' && plainHttpAllowed(host) ? 'http' : 'https'
    return `${proto}://${parsed.authority}`
  }
  if (FIRST_PARTY_LINK_HOSTS.has(host)) return `https://${host}`
  return CANONICAL_BASE
}

async function sendVerificationEmail(req: NextRequest, to: string, name: string, token: string) {
  const link = `${appBaseUrl(req)}/api/partners/verify-email?token=${encodeURIComponent(token)}`
  const safeHref = link.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
  const html = `
    <div style="font-family:Inter,Arial,sans-serif;max-width:480px;margin:0 auto;color:#1a1a2e">
      <h2 style="color:#F97316">Bienvenue sur Grubano, ${name.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')}</h2>
      <p>Pour activer votre espace partenaire, confirmez votre adresse e-mail :</p>
      <p style="text-align:center;margin:28px 0">
        <a href="${safeHref}" style="background:#F97316;color:#fff;text-decoration:none;
           padding:14px 28px;border-radius:12px;font-weight:600;display:inline-block">
           Vérifier mon email
        </a>
      </p>
      <p style="font-size:13px;color:#6b7280">Ce lien expire dans 24 heures. Si vous n'êtes
         pas à l'origine de cette demande, ignorez simplement cet e-mail.</p>
    </div>`

  await transporter.sendMail({
    from:    '"Grubano" <contact@grubano.com>',
    to,
    subject: PARTNER_VERIFY_SUBJECT,
    html,
  })
}

export async function POST(req: NextRequest) {
  // 1. Host gate — 404 on any host that isn't the partner subdomain. Returning
  //    404 (not 403) avoids advertising the endpoint's existence elsewhere.
  if (!hostAllowed(req)) {
    return NextResponse.json({ error: 'Introuvable' }, { status: 404 })
  }

  // 2. Rate limit per IP.
  if (rateLimited(clientIp(req))) {
    return NextResponse.json(
      { error: 'Trop de tentatives. Réessayez dans une heure.' },
      { status: 429 },
    )
  }

  // Email truthfulness hotfix (2026-09-06): a pending partner account can ONLY be activated
  // through the verification e-mail. Without an SMTP secret nothing can be sent → refuse
  // honestly (503) BEFORE creating an un-activatable account or claiming « e-mail envoyé ».
  // Global config fact, checked before any lookup → no enumeration signal.
  if (!isMailTransportConfigured()) return mailUnavailableResponse()

  try {
    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Données invalides' }, { status: 400 })
    }

    // 3. Anti-bot — honeypot + minimum fill time. A tripped trap returns the SAME
    //    generic success so a bot can't tell it was caught.
    if (typeof (body as { website?: unknown }).website === 'string' &&
        (body as { website: string }).website.trim() !== '') {
      return genericOk()
    }
    const startedAt = (body as { formStartedAt?: unknown }).formStartedAt
    if (typeof startedAt === 'number' && Date.now() - startedAt < MIN_FILL_MS) {
      return genericOk()
    }

    // 4. Validation (specific 400s here are about the input format, NOT account
    //    existence, so they don't leak anything an enumerator could use).
    const parsed = partnerSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.errors[0]?.message ?? 'Données invalides' },
        { status: 400 },
      )
    }

    const name  = parsed.data.name.trim()
    const email = parsed.data.email.trim().toLowerCase()

    if (!(await domainAcceptsMail(email))) {
      return NextResponse.json(
        { error: "Le domaine de cet email ne reçoit pas d'email." },
        { status: 400 },
      )
    }

    // 5. Anti-enumeration — if the email already exists, do nothing and return the
    //    generic response. We never confirm or deny the account's existence.
    const existing = await prisma.operator.findUnique({
      where:  { email },
      select: { id: true },
    })
    if (existing) {
      return genericOk()
    }

    // 6. Create the pending partner account + hashed verification token.
    //    PASSWORDLESS: password stays null (Operator.password is nullable). The
    //    account signs in ONLY by magic-link (/auth/magic, role-agnostic + status-
    //    gated) — there is no password to set or check. No schema change.
    //    R31 — concurrent same-email signups: two requests can both pass the
    //    findUnique pre-check above before either create lands. The DB
    //    @unique(email) is the real arbiter; the loser gets P2002 here and is
    //    answered EXACTLY like the "already exists" branch (same generic 200, no
    //    token, no email, no admin alert) — the winner runs the single email flow.
    //    Only a P2002 on Operator.email is absorbed; anything else still 500s.
    let operator: { id: string }
    try {
      operator = await prisma.operator.create({
        data: {
          name,
          email,
          password: null,         // passwordless — magic-link sign-in only
          role:     'restaurant', // forced server-side — never client-controlled
          status:   'pending',    // email not verified yet → login refused
          consentAt: new Date(),  // RGPD: explicit consent, timestamped
        },
        select: { id: true },
      })
    } catch (createErr) {
      if (isOperatorEmailUniqueViolation(createErr)) return genericOk()
      throw createErr
    }

    const { token, hash, expiry } = createVerificationToken(operator.id)
    await prisma.operator.update({
      where: { id: operator.id },
      data:  { verifyTokenHash: hash, verifyTokenExpiry: expiry },
    })

    // 7. Send the verification email. A delivery failure is logged but must not
    //    500 (that would leak the account's creation) — the partner can retry via
    //    a future resend. We record the attempt in EmailLog for the audit trail.
    let emailStatus = 'sent'
    try {
      await sendVerificationEmail(req, email, name, token)
    } catch (mailErr) {
      emailStatus = 'failed'
      console.error('[POST /api/partners/register] verification email failed', mailErr)
    }
    try {
      await prisma.emailLog.create({
        data: {
          recipient: email,
          subject:   PARTNER_VERIFY_SUBJECT,
          trigger:   'partner_verify',
          status:    emailStatus,
        },
      })
    } catch {
      /* audit log is best-effort */
    }

    // Email B5a (Agent 145) — alert the admin a NEW restaurant dossier awaits validation (reached
    // ONLY after a fresh pending account was created; the existing-email branch returned earlier).
    // BEST-EFFORT (never blocks the response); idempotent (admin_partner_pending, restaurant:<id>);
    // recipient = ALERT_EMAIL, skipped cleanly if unset. NO money / NO webhook. This is SEPARATE
    // from the partner_verify email sent to the partner above (which is untouched).
    try {
      await sendAdminNewPartnerEmail({
        role:        'restaurant',
        partnerName: name,
        dedupeScope: `restaurant:${operator.id}`,
      })
    } catch (e) {
      console.error('[EMAIL MISS] [partners/register] admin alert failed (non-fatal):',
        operator.id, e instanceof Error ? e.message : e)
    }

    return genericOk()
  } catch (err) {
    console.error('[POST /api/partners/register]', err)
    return NextResponse.json({ error: 'Erreur serveur' }, { status: 500 })
  }
}
