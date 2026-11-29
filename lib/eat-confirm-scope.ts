/** Deterministic confirmation attempt gate. A key is scoped to the live authenticated checkout. */
export function confirmationAttemptKey(stage: string, scopeStamp: string | null, orderId: string | null | undefined): string | null {
  if (stage !== 'paid' || !scopeStamp || !orderId) return null
  return JSON.stringify([scopeStamp, orderId])
}
export function shouldTriggerConfirmation(attemptedKeys: ReadonlySet<string>, currentKey: string | null): boolean {
  return currentKey !== null && !attemptedKeys.has(currentKey)
}

/** Retry only while the same account/order is still the active checkout. */
export function canContinueConfirmation(liveScope: string | null, capturedScope: string | null): boolean {
  return capturedScope !== null && liveScope === capturedScope
}
