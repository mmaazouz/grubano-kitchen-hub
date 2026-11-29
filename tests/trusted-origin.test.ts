import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { trustedOrigin } from '@/lib/trusted-origin'

describe('trustedOrigin: explicit server configuration only', () => {
  it.each([
    ['https://grubano.com', 'https://grubano.com'],
    ['https://grubano.com/', 'https://grubano.com'],
    ['https://app.grubano.com', 'https://app.grubano.com'],
    ['HTTPS://APP.GRUBANO.COM/', 'https://app.grubano.com'],
  ])('canonicalizes %s to %s', (configured, expected) => {
    expect(trustedOrigin({ NEXTAUTH_URL: configured })).toBe(expected)
  })

  it.each([
    undefined, '', ' ', 'https://evil.example', 'http://grubano.com',
    'http://localhost:3000', 'https://localhost:3000', '//grubano.com',
    'grubano.com', 'https:grubano.com', 'https:///grubano.com',
    'https://www.grubano.com', 'https://business.grubano.com',
    'https://test.grubano.com', 'https://app.grubano.com.evil.example',
    'https://evilgrubano.com', 'https://grubano.com.',
    'https://user:password@grubano.com', 'https://@grubano.com',
    'https://grubano.com@evil.example', 'https://evil.example@grubano.com',
    'https://grubano.com:443', 'https://grubano.com:8443',
    'https://grubano.com/path', 'https://grubano.com//',
    'https://grubano.com/../', 'https://grubano.com/?',
    'https://grubano.com?next=https://evil.example', 'https://grubano.com#',
    'https://grubano.com/#fragment', 'https://grubano.com,evil.example',
    'https://grubano.com, https://evil.example',
    'https://grubano.com\\evil.example', 'https:\\grubano.com',
    'https://grubano.com\\@evil.example', 'https://%67rubano.com',
    'https://grubano.com%2f.evil.example', ' https://grubano.com',
    'https://grubano.com ', 'https://grubano.com\n',
    'https://gru\tbano.com', 'https://grubano.com\r\nHost: evil.example',
    'https://grubano.com\u0000', 'https://grubano.com\u007f',
  ])('fails closed for absent/invalid NEXTAUTH_URL: %j', (configured) => {
    expect(() => trustedOrigin({ NEXTAUTH_URL: configured })).toThrow(
      'NEXTAUTH_URL must be an explicit trusted Grubano HTTPS origin',
    )
  })

  it('does not use alternate env variables when NEXTAUTH_URL is absent or invalid', () => {
    const alternatives = {
      APP_URL: 'https://app.grubano.com', SITE_URL: 'https://grubano.com',
      NEXT_PUBLIC_APP_URL: 'https://app.grubano.com', NODE_ENV: 'production',
    }
    expect(() => trustedOrigin(alternatives)).toThrow()
    expect(() => trustedOrigin({ ...alternatives, NEXTAUTH_URL: 'https://evil.example' })).toThrow()
  })

  it('keeps production and staging explicit even when both use NODE_ENV=production', () => {
    expect(trustedOrigin({ NEXTAUTH_URL: 'https://grubano.com', NODE_ENV: 'production' })).toBe('https://grubano.com')
    expect(trustedOrigin({ NEXTAUTH_URL: 'https://app.grubano.com', NODE_ENV: 'production' })).toBe('https://app.grubano.com')
  })
})

describe('origin wiring: all 11 Stripe routes and email token link', () => {
  const routes = [
    'affiliate/connect', 'affiliate/withdraw', 'creator/connect',
    'franchise/connect', 'logistics/connect', 'supplier/connect',
    'prestataire/connect', 'marketplace/orders/[id]/pay',
    'prestataire-invoices/[missionId]/pay', 'prestataire-invoices/[missionId]/deposit',
    'prestataire-forfait/[offeringId]/order', 'account/email-change/request',
  ]
  it.each(routes)('%s uses only the header-free origin helper', (route) => {
    const source = readFileSync(resolve(process.cwd(), `app/api/${route}/route.ts`), 'utf8')
    expect(source).toContain("import { trustedOrigin } from '@/lib/trusted-origin'")
    expect(source).toContain('trustedOrigin()')
    expect(source).not.toMatch(/baseUrl\(|appBaseUrl\(|req\.(?:headers|url|nextUrl)/)
    expect(source).not.toMatch(/x-forwarded-|headers\(|process\.env\.(?:NEXTAUTH_URL|APP_URL)/i)
  })
})
