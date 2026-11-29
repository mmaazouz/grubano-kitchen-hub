/** Bounded, dependency-injected confirmation poll. Never performs network I/O by itself. */
export type ConfirmationPollResult = {
  ok: boolean
  status: number
  paymentStatus?: string | null
}
export type ConfirmationPollOptions = {
  send: () => Promise<ConfirmationPollResult>
  isCurrent: () => boolean
  sleep: (ms: number) => Promise<void>
  maxAttempts?: number
}

export async function runConfirmationPoll({
  send, isCurrent, sleep, maxAttempts = 5,
}: ConfirmationPollOptions): Promise<boolean> {
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 5) {
    throw new RangeError('invalid confirmation poll attempts')
  }
  for (let attempt = 0; attempt < maxAttempts && isCurrent(); attempt++) {
    try {
      const result = await send()
      if (!isCurrent()) return false
      if (result.ok && result.paymentStatus === 'paid') return true
      // Invalid credentials, forbidden/foreign orders and gone routes do NOT retry.
      if (!result.ok && [400, 401, 403, 404, 410].includes(result.status)) return false
      // Any other transient error (notably 5xx and 429), or pending webhook, may retry.
    } catch { /* network/response failures are best-effort and retryable */ }
    if (attempt + 1 < maxAttempts && isCurrent()) await sleep(2000)
  }
  return false
}
