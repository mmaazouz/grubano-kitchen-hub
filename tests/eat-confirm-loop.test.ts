import { describe, it, expect, vi } from 'vitest'
import { runConfirmationPoll, type ConfirmationPollResult } from '../lib/eat-confirm-loop'

function setup(responses: Array<ConfirmationPollResult | Error>, isCurrent: () => boolean = () => true) {
  const sent: number[] = []
  const sleeps: number[] = []
  const send = vi.fn(async () => {
    sent.push(sent.length + 1)
    const item = responses.shift() ?? { ok: true, status: 200, paymentStatus: 'pending' }
    if (item instanceof Error) throw item
    return item
  })
  return {send, sent, sleeps, isCurrent, sleep: async (ms: number) => {sleeps.push(ms)}}
}
const paid = {ok:true,status:200,paymentStatus:'paid'}
const pending = {ok:true,status:200,paymentStatus:'pending'}

describe('confirmation retry loop with no real HTTP or email', () => {
  it('succeeds in one paid confirmation', async () => {
    const ctx=setup([paid])
    expect(await runConfirmationPoll(ctx)).toBe(true)
    expect(ctx.sent).toHaveLength(1)
    expect(ctx.sleeps).toHaveLength(0)
  })
  it('retries transient HTTP 500 then accepts paid', async () => {
    const ctx=setup([{ok:false,status:500},paid])
    expect(await runConfirmationPoll(ctx)).toBe(true)
    expect(ctx.sent).toHaveLength(2)
    expect(ctx.sleeps).toEqual([2000])
  })
  it('retries pending webhook twice before paid', async () => {
    const ctx=setup([pending,pending,paid])
    expect(await runConfirmationPoll(ctx)).toBe(true)
    expect(ctx.sent).toHaveLength(3)
    expect(ctx.sleeps).toEqual([2000,2000])
  })
  it('retries a thrown network error then paid', async () => {
    const ctx=setup([new Error('synthetic disconnect'),paid])
    expect(await runConfirmationPoll(ctx)).toBe(true)
    expect(ctx.sent).toHaveLength(2)
  })
  it.each([400,401,403,404,410])('does not retry terminal HTTP %i', async status => {
    const ctx=setup([{ok:false,status},paid])
    expect(await runConfirmationPoll(ctx)).toBe(false)
    expect(ctx.sent).toHaveLength(1)
  })
  it('retries a temporary 429 with bounded count', async () => {
    const ctx=setup([{ok:false,status:429},paid])
    expect(await runConfirmationPoll(ctx)).toBe(true)
    expect(ctx.sent).toHaveLength(2)
  })
  it('never exceeds five attempts for a pending webhook', async () => {
    const ctx=setup([pending,pending,pending,pending,pending,paid])
    expect(await runConfirmationPoll(ctx)).toBe(false)
    expect(ctx.sent).toHaveLength(5)
    expect(ctx.sleeps).toHaveLength(4)
  })
  it('does not send at all if the account scope is already stale', async () => {
    const ctx=setup([paid],()=>false)
    expect(await runConfirmationPoll(ctx)).toBe(false)
    expect(ctx.sent).toHaveLength(0)
  })
  it('does not send again after scope switches during sleep', async () => {
    let active=true
    const ctx=setup([pending,paid],()=>active)
    ctx.sleep=async (ms:number) => {ctx.sleeps.push(ms);active=false}
    expect(await runConfirmationPoll(ctx)).toBe(false)
    expect(ctx.sent).toHaveLength(1)
  })
  it('does not acknowledge paid result from a now-stale scope', async () => {
    let active=true
    const ctx=setup([paid],()=>active)
    ctx.send=vi.fn(async () => {active=false;return paid})
    expect(await runConfirmationPoll(ctx)).toBe(false)
    expect(ctx.send).toHaveBeenCalledTimes(1)
  })
  it('fails closed on a nonpositive or excessive attempt budget', async () => {
    const ctx=setup([paid])
    await expect(runConfirmationPoll({...ctx,maxAttempts:0})).rejects.toThrow('invalid')
    await expect(runConfirmationPoll({...ctx,maxAttempts:6})).rejects.toThrow('invalid')
    expect(ctx.sent).toHaveLength(0)
  })
})
