import { describe, expect, it } from 'vitest'
import { confirmationAttemptKey, shouldTriggerConfirmation, canContinueConfirmation } from '../lib/eat-confirm-scope'

describe('Checkout confirmation re-arm on identity/order change (R76)', () => {
  const a = confirmationAttemptKey('paid', 'session-A', 'order-1')
  const b = confirmationAttemptKey('paid', 'session-B', 'order-2')
  it('does not confirm in loading/error or without a scoped identity', () => {
    expect(confirmationAttemptKey('loading', 'session-A', 'order-1')).toBeNull()
    expect(confirmationAttemptKey('error', 'session-A', 'order-1')).toBeNull()
    expect(confirmationAttemptKey('already-paid', 'session-A', 'order-1')).toBeNull()
    expect(confirmationAttemptKey('paid', null, 'order-1')).toBeNull()
    expect(confirmationAttemptKey('paid', 'session-A', '')).toBeNull()
  })
  it('confirms a paid order once for the active scope', () => {
    expect(a).toBeTruthy()
    expect(shouldTriggerConfirmation(new Set(), a)).toBe(true)
    expect(shouldTriggerConfirmation(new Set([a!]), a)).toBe(false)
  })
  it('re-arms when account A switches to account B in the same mount', () => {
    expect(a).not.toEqual(b)
    expect(shouldTriggerConfirmation(new Set([a!]), b)).toBe(true)
    expect(shouldTriggerConfirmation(new Set([b!]), b)).toBe(false)
  })
  it('re-arms when only the order changes within a session', () => {
    const second = confirmationAttemptKey('paid', 'session-A', 'order-2')
    expect(shouldTriggerConfirmation(new Set([a!]), second)).toBe(true)
  })
  it('fails closed after scope loss, preserving prior identity', () => {
    expect(shouldTriggerConfirmation(new Set([a!]), null)).toBe(false)
    expect(confirmationAttemptKey('paid', null, 'order-2')).toBeNull()
  })
})

describe('in-flight request suppression (R76 adversarial review)', () => {
  it('never starts a duplicate request while the same key remains in flight across cleanup', () => {
    const key = confirmationAttemptKey('paid', 'session-A', 'order-1')!
    const inflight = new Set<string>()
    expect(shouldTriggerConfirmation(inflight, key)).toBe(true)
    inflight.add(key) // start request
    // An effect replay must not clear this marker while the request is in flight
    // until the in-flight network request has actually settled.
    expect(shouldTriggerConfirmation(inflight, key)).toBe(false)
    inflight.delete(key) // failed request settled
    expect(shouldTriggerConfirmation(inflight, key)).toBe(true)
  })
  it('does not dedupe a different order or different identity', () => {
    const seen = new Set([confirmationAttemptKey('paid', 'session-A', 'order-1')!])
    expect(shouldTriggerConfirmation(seen, confirmationAttemptKey('paid', 'session-B', 'order-1'))).toBe(true)
    expect(shouldTriggerConfirmation(seen, confirmationAttemptKey('paid', 'session-A', 'order-2'))).toBe(true)
  })
})

describe('webhook retries follow live account/order, not StrictMode cleanup', () => {
  it('same checkout scope stays active across a replay', () => {
    const stamp='scope-A-order-1'
    expect(canContinueConfirmation(stamp,stamp)).toBe(true)
  })
  it('switch A to B rejects a retry from A', () => {
    expect(canContinueConfirmation('scope-B-order-2','scope-A-order-1')).toBe(false)
  })
  it('no session means no confirm retry', () => {
    expect(canContinueConfirmation(null,'scope-A-order-1')).toBe(false)
    expect(canContinueConfirmation(null,null)).toBe(false)
  })
})
