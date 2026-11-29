// Type declarations for operator-qa-render-health.mjs — mirrors its JSDoc exactly, so the
// tests type-check against the API the module actually exposes (no inference from a
// destructured parameter, no `any`). Keep in lockstep with the .mjs.

/** The banner the robot prints instead of a diffPercent on an invalid capture. */
export const RENDER_INVALID_MESSAGE: string

export interface DomProbeResult {
  unloadedStylesheets: string[]
  erroredFonts: string[]
}

/** DOM ground-truth probe; self-contained, runs in the page. */
export function domProbe(): DomProbeResult

export interface RenderFailure {
  type: string
  url: string
  status: number | null
  errorText?: string
}

export interface RenderHealthInput {
  /** Origin of the shot target for http(s) pages; null for file:// refs. */
  pageOrigin: string | null
  failures: RenderFailure[]
  /** null when the DOM probe itself failed. */
  probe: DomProbeResult | null
  /** false when goto returned no response. Defaults to true. */
  navSettled?: boolean
}

export interface RenderHealthError {
  type: string
  url?: string
  family?: string
  status?: number | null
  errorText?: string
  origin: 'network' | 'dom'
}

export interface RenderHealthVerdict {
  health: 'ok' | 'degraded' | 'invalid' | 'unknown'
  errors: RenderHealthError[]
  message: string | null
}

export function classifyRenderHealth(input: RenderHealthInput): RenderHealthVerdict
