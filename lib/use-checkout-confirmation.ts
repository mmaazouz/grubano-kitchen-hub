import { useEffect, useRef } from 'react'
import { confirmationAttemptKey, shouldTriggerConfirmation, canContinueConfirmation } from './eat-confirm-scope'
import { runConfirmationPoll, type ConfirmationPollResult } from './eat-confirm-loop'

type Options = {
  stage: string
  checkoutStamp: string | null
  orderId: string | null | undefined
  post?: (id: string) => Promise<ConfirmationPollResult>
  sleep?: (ms: number) => Promise<void>
}

/** Confirm a paid checkout once per active account+order scope.
 * The injected transport is strictly for offline testing; production uses same-origin POST.
 */
export function useCheckoutConfirmation({ stage, checkoutStamp, orderId, post, sleep }: Options) {
  const attempted = useRef<Set<string>>(new Set())
  const activeScope = useRef(checkoutStamp)
  useEffect(() => { activeScope.current = checkoutStamp }, [checkoutStamp])
  useEffect(() => {
    const key = confirmationAttemptKey(stage, checkoutStamp, orderId)
    if (!shouldTriggerConfirmation(attempted.current, key) || !key || !orderId) return
    attempted.current.add(key)
    ;(async () => {
      let acknowledged = false
      try {
        acknowledged = await runConfirmationPoll({
          isCurrent: () => canContinueConfirmation(activeScope.current, checkoutStamp),
          send: async () => {
            if (post) return post(orderId)
            const response = await fetch(`/api/orders/${orderId}/confirm`, { method: 'POST' })
            if (!response.ok) return { ok: false, status: response.status }
            const json = await response.json() as { paymentStatus: string | null }
            return { ok: true, status: response.status, paymentStatus: json.paymentStatus }
          },
          sleep: sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
        })
      } finally {
        if (!acknowledged) attempted.current.delete(key)
      }
    })()
    // Do not cancel on StrictMode effect replay: the bounded, idempotent poll
    // is keyed and shared until it settles. An account change invalidates it.
  }, [stage, checkoutStamp, orderId])
}
