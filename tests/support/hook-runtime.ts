// ── A MINIMAL, DETERMINISTIC REACT HOOK RUNTIME FOR EXECUTING REAL 'use client' PAGES ───────────────
//
// The account-switch suites for /eat/checkout and /eat/order/[orderId]/{pickup,rate,help} prove the
// page discipline with a MODEL of the page (a hand-written state machine) plus source pins. A model only
// proves the model agrees with its author. This runtime lets a test import the REAL page module and
// execute ITS render function, ITS effects, ITS click handlers and ITS async continuations, with the
// hooks of `react` swapped for the ones below through `vi.mock('react', ...)`.
//
// What it reproduces of React (and nothing more):
//   • hook slots by call order, stable state setters, functional updates, Object.is bail-out;
//   • useMemo / useCallback with dependency comparison (Object.is per item);
//   • useEffect / useLayoutEffect: an effect is SCHEDULED by a render when its deps changed and RUN only
//     by `commit()` — so a test can inspect the FIRST frame a new session produces BEFORE any effect ran,
//     which is exactly the window the render-time gates exist for. On commit, every cleanup of a
//     re-running effect runs first, then every effect body (React's ordering);
//   • `settle()` drains macrotasks/microtasks and re-renders + commits while state is dirty.
// What it deliberately does NOT do: no DOM, no reconciliation, no hooks inside children. Inner function
// components a page defines WITHOUT hooks (e.g. a CTA helper) are expanded by `walk()` when it inspects
// the returned element tree; mocked leaf components (Stripe Elements, QR code, Link) are reported as
// themselves with their props, so a test can read e.g. which clientSecret a mounted Stripe form got.
//
// Leaf module: imports nothing, so a `vi.mock('react', ...)` factory can import it.

type EffectFn = () => void | (() => void)
type StateSlot = { kind: 'state'; value: unknown; set: (u: unknown) => void }
type RefSlot = { kind: 'ref'; ref: { current: unknown } }
type MemoSlot = { kind: 'memo'; deps: readonly unknown[] | undefined; value: unknown }
type EffectSlot = { kind: 'effect'; deps: readonly unknown[] | undefined; cleanup?: () => void }
type Slot = StateSlot | RefSlot | MemoSlot | EffectSlot

const depsEqual = (a: readonly unknown[] | undefined, b: readonly unknown[] | undefined) =>
  !!a && !!b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]))

export interface HookRuntime {
  hooks: {
    useState: <T>(init: T | (() => T)) => [T, (u: T | ((p: T) => T)) => void]
    useRef: <T>(init: T) => { current: T }
    useMemo: <T>(fn: () => T, deps?: readonly unknown[]) => T
    useCallback: <T>(fn: T, deps?: readonly unknown[]) => T
    useEffect: (fn: EffectFn, deps?: readonly unknown[]) => void
    useLayoutEffect: (fn: EffectFn, deps?: readonly unknown[]) => void
  }
  /** Mount a component (fresh slots). Returns the first frame; effects are NOT run yet. */
  mount: <P>(component: (p: P) => unknown, props: P) => unknown
  /** Re-render the mounted component with the CURRENT world (session, params...). No effect runs. */
  render: () => unknown
  /** Run the effects the LAST render scheduled (cleanups first, then bodies). */
  commit: () => void
  /** render() + commit(), then drain the task queues and re-render/commit while state is dirty. */
  settle: () => Promise<unknown>
  /** Drain the task queues WITHOUT rendering (lets in-flight continuations land in state). */
  drain: () => Promise<void>
  /** The last rendered tree. */
  readonly tree: unknown
  unmount: () => void
}

export function createHookRuntime(): HookRuntime {
  let slots: Slot[] = []
  let idx = 0
  let pending: Array<{ i: number; fn: EffectFn; deps?: readonly unknown[] }> = []
  let dirty = false
  let component: ((p: unknown) => unknown) | null = null
  let props: unknown = undefined
  let tree: unknown = null

  function slotAt<S extends Slot>(i: number, kind: S['kind']): S | undefined {
    const s = slots[i]
    if (s && s.kind !== kind) throw new Error(`hook order changed at slot ${i}: ${s.kind} -> ${kind}`)
    return s as S | undefined
  }

  const hooks: HookRuntime['hooks'] = {
    useState<T>(init: T | (() => T)) {
      const i = idx++
      let s = slotAt<StateSlot>(i, 'state')
      if (!s) {
        const slot: StateSlot = {
          kind: 'state',
          value: typeof init === 'function' ? (init as () => T)() : init,
          set: (u: unknown) => {
            const next = typeof u === 'function' ? (u as (p: unknown) => unknown)(slot.value) : u
            if (!Object.is(next, slot.value)) { slot.value = next; dirty = true }
          },
        }
        slots[i] = slot
        s = slot
      }
      return [s.value as T, s.set as (u: T | ((p: T) => T)) => void]
    },
    useRef<T>(init: T) {
      const i = idx++
      let s = slotAt<RefSlot>(i, 'ref')
      if (!s) { s = { kind: 'ref', ref: { current: init } }; slots[i] = s }
      return s.ref as { current: T }
    },
    useMemo<T>(fn: () => T, deps?: readonly unknown[]) {
      const i = idx++
      const s = slotAt<MemoSlot>(i, 'memo')
      if (s && depsEqual(s.deps, deps)) return s.value as T
      const value = fn()
      slots[i] = { kind: 'memo', deps, value }
      return value
    },
    useCallback<T>(fn: T, deps?: readonly unknown[]) {
      return hooks.useMemo(() => fn, deps)
    },
    useEffect(fn: EffectFn, deps?: readonly unknown[]) {
      const i = idx++
      const s = slotAt<EffectSlot>(i, 'effect')
      if (!s || !deps || !depsEqual(s.deps, deps)) pending.push({ i, fn, deps })
    },
    useLayoutEffect(fn: EffectFn, deps?: readonly unknown[]) {
      hooks.useEffect(fn, deps)
    },
  }

  const render = () => {
    if (!component) throw new Error('nothing mounted')
    idx = 0
    pending = []
    tree = component(props)
    return tree
  }
  const commit = () => {
    const list = pending
    pending = []
    for (const p of list) (slots[p.i] as EffectSlot | undefined)?.cleanup?.()
    for (const p of list) {
      const c = p.fn()
      slots[p.i] = { kind: 'effect', deps: p.deps, cleanup: typeof c === 'function' ? c : undefined }
    }
  }
  const drain = async () => { for (let k = 0; k < 8; k++) await new Promise<void>((r) => setImmediate(r)) }
  const settle = async () => {
    render(); commit()
    for (let round = 0; round < 100; round++) {
      await drain()
      if (!dirty) return tree
      dirty = false
      render(); commit()
    }
    throw new Error('runtime did not settle (render loop?)')
  }

  return {
    hooks,
    mount<P>(c: (p: P) => unknown, p: P) {
      for (const s of slots) if (s?.kind === 'effect') s.cleanup?.()
      slots = []; dirty = false; pending = []
      component = c as (p: unknown) => unknown
      props = p
      return render()
    },
    render,
    commit,
    settle,
    drain,
    get tree() { return tree },
    unmount() {
      for (const s of slots) if (s?.kind === 'effect') s.cleanup?.()
      slots = []; component = null; tree = null; pending = []; dirty = false
    },
  }
}

/** The one runtime a test file's `vi.mock('react')` factory and the test itself share. */
export const runtime = createHookRuntime()

// ── Tree inspection ─────────────────────────────────────────────────────────────────────────────
export interface ElementLike { type: unknown; props: Record<string, unknown> & { children?: unknown } }
const isElement = (n: unknown): n is ElementLike =>
  !!n && typeof n === 'object' && 'type' in (n as object) && 'props' in (n as object)

export interface Painted {
  /** Every text node, plus the data-carrying string attributes (href, value, title, aria-*). */
  texts: string[]
  /** Every element whose type is in `leaves` (reported, not expanded). */
  leaves: ElementLike[]
  /** Every element visited. */
  elements: ElementLike[]
  /** texts joined — convenient for `toContain` / `not.toContain`. */
  text: string
}

/**
 * Walk a rendered tree. `leaves` = component types to REPORT with their props (mocked Stripe Elements,
 * QR code, links). Any other function type is a hook-free helper the page defined; it is expanded by
 * calling it with its props.
 */
export function walk(node: unknown, leaves: ReadonlySet<unknown> = new Set()): Painted {
  const out = { texts: [] as string[], leaves: [] as ElementLike[], elements: [] as ElementLike[] }
  const visit = (n: unknown): void => {
    if (n === null || n === undefined || typeof n === 'boolean') return
    if (Array.isArray(n)) { n.forEach(visit); return }
    if (typeof n === 'string' || typeof n === 'number') { out.texts.push(String(n)); return }
    if (!isElement(n)) return
    out.elements.push(n)
    if (leaves.has(n.type)) { out.leaves.push(n); visit(n.props.children); return }
    if (typeof n.type === 'function') { visit((n.type as (p: unknown) => unknown)(n.props)); return }
    for (const [k, v] of Object.entries(n.props)) {
      if (k === 'children') continue
      if (typeof v === 'string' && (k === 'href' || k === 'value' || k === 'title' || k.startsWith('aria-'))) out.texts.push(v)
    }
    visit(n.props.children)
  }
  visit(node)
  return { ...out, text: out.texts.join(' | ') }
}
