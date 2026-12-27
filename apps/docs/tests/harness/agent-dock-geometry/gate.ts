/** U02 collapsed dock — pure geometry gate (test-only, no DOM).
 *
 * The Chrome harness measures; this module judges (same split as
 * tests/harness/agent-rocket-placement/gate.ts). It is deliberately free of
 * browser imports so the gate's own protection can be exercised with
 * simulated measurements that MUST fail — a gate that cannot fail a bad
 * sample protects nothing.
 *
 * Spec (DESIGN §4.2, counts include the AI assistant):
 *  - totals ≤5 ('even'): the rail's available height is divided EQUALLY by
 *    the current total tab count; the tabs tile the rail as non-overlapping
 *    rectangles (§4.1).
 *  - totals ≥6 ('scroll'): every tab keeps the height it had at 5 — exactly
 *    1/5 of the rail. The AI assistant is pinned at the top 1/5; only the
 *    external agent tabs scroll, in the lower 4/5 region, each 1/5 of the
 *    rail. With no assistant (the preserved agents-only contract) the scroll
 *    region is the whole rail and each tab is 1/5 of it. Order never changes.
 *
 * Fractions only — the design leaves actual pixel values to §9, so the gate
 * compares measured pixels against rail-derived fractions (with a tolerance
 * for subpixel layout), never against invented constants.
 *
 * Motion (DESIGN §5.1) is judged by evaluateDockMotion: in the normal media
 * context the tab-selection and content-switch transitions must be real
 * (computed + actually created by the browser); under prefers-reduced-motion
 * nothing may move. Durations/courses stay tunable — no fixed time is judged.
 * evaluateDockCrossing judges the live 5↔6 count crossing (focus + DOM
 * identity survive, §4.2).
 */

/** subpixel layout / rect rounding tolerance */
export const RAIL_TOLERANCE_PX = 1

export interface DockRect {
  left: number
  right: number
  top: number
  bottom: number
}

export interface DockTabSample {
  id: string
  kind: 'assistant' | 'agent'
  rect: DockRect
}

export interface DockGeometrySample {
  /** total tab count, the assistant included */
  total: number
  /** 'even' for totals ≤5, 'scroll' for totals ≥6 (DESIGN §4.2) */
  mode: 'even' | 'scroll'
  rail: DockRect
  /** tab rects in DOM order: assistant first, agents in first-access order */
  tabs: readonly DockTabSample[]
  /** the agent scroll region box ('scroll' mode) */
  agentRegion: DockRect | null
}

export interface GateVerdict {
  ok: boolean
  violations: string[]
}

const height = (r: DockRect): number => r.bottom - r.top
const near = (a: number, b: number, tol: number): boolean => Math.abs(a - b) <= tol
const overlaps = (a: DockRect, b: DockRect): boolean =>
  a.left < b.right - 0.01 && b.left < a.right - 0.01 && a.top < b.bottom - 0.01 && b.top < a.bottom - 0.01

/** Judge one measured (or simulated) geometry sample. Every violation code
 *  must be reachable — the protection tests pin that. */
export function evaluateDockGeometry(
  sample: DockGeometrySample,
  tolerance: number = RAIL_TOLERANCE_PX,
): GateVerdict {
  const violations: string[] = []
  const railH = height(sample.rail)

  if (sample.tabs.length !== sample.total) violations.push('count-mismatch')

  // the assistant is always the first tab when present (§4.1)
  sample.tabs.forEach((tab, i) => {
    if (tab.kind === 'assistant' && i !== 0) violations.push('assistant-not-first')
  })

  // DOM order must read top-to-bottom (first-access order, §4.1/§4.2)
  for (let i = 1; i < sample.tabs.length; i += 1) {
    if (sample.tabs[i]!.rect.top < sample.tabs[i - 1]!.rect.top - tolerance) {
      violations.push('geometric-order')
      break
    }
  }

  // every tab spans the rail's width (rectangular, non-overlapping, §4.1)
  for (const tab of sample.tabs) {
    if (
      tab.rect.left < sample.rail.left - tolerance ||
      tab.rect.right > sample.rail.right + tolerance
    ) {
      violations.push('outside-rail')
      break
    }
  }
  for (let i = 0; i < sample.tabs.length; i += 1) {
    for (let j = i + 1; j < sample.tabs.length; j += 1) {
      if (overlaps(sample.tabs[i]!.rect, sample.tabs[j]!.rect)) {
        violations.push('overlap')
        i = sample.tabs.length
        break
      }
    }
  }

  if (sample.mode === 'even') {
    // equal division of the rail's available height by the total (§4.2)
    const share = railH / sample.total
    for (const tab of sample.tabs) {
      if (!near(height(tab.rect), share, tolerance)) {
        violations.push('height-not-equal-share')
        break
      }
    }
    // the tabs tile the rail exactly: first at the top, contiguous, last at
    // the bottom
    const first = sample.tabs[0]
    const last = sample.tabs[sample.tabs.length - 1]
    if (first && !near(first.rect.top, sample.rail.top, tolerance)) violations.push('even-tiles')
    if (last && !near(last.rect.bottom, sample.rail.bottom, tolerance)) violations.push('even-tiles')
    for (let i = 1; i < sample.tabs.length; i += 1) {
      if (!near(sample.tabs[i]!.rect.top, sample.tabs[i - 1]!.rect.bottom, tolerance)) {
        violations.push('even-tiles')
        break
      }
    }
    if (sample.agentRegion) violations.push('even-must-not-scroll')
    return { ok: violations.length === 0, violations: [...new Set(violations)] }
  }

  // ---- scroll mode (totals ≥6) ------------------------------------------
  // every tab keeps the 5-tab height: exactly 1/5 of the rail
  for (const tab of sample.tabs) {
    if (!near(height(tab.rect), railH / 5, tolerance)) {
      violations.push('height-not-fifth')
      break
    }
  }
  const assistant = sample.tabs.find((t) => t.kind === 'assistant') ?? null
  if (assistant && !near(assistant.rect.top, sample.rail.top, tolerance)) {
    violations.push('assistant-not-pinned')
  }
  if (!sample.agentRegion) {
    violations.push('agent-region-missing')
  } else {
    // the agent scroll region is the lower 4/5 (assistant present) or the
    // whole rail (agents-only contract: nothing is pinned)
    const expectedRegionH = assistant ? (railH * 4) / 5 : railH
    if (!near(height(sample.agentRegion), expectedRegionH, tolerance)) {
      violations.push('agent-region-size')
    }
    const expectedTop = assistant ? assistant.rect.bottom : sample.rail.top
    if (!near(sample.agentRegion.top, expectedTop, tolerance)) violations.push('agent-region-top')
    // agent tabs tile the region from its top, in order
    const agents = sample.tabs.filter((t) => t.kind === 'agent')
    const firstAgent = agents[0]
    if (firstAgent && !near(firstAgent.rect.top, sample.agentRegion.top, tolerance)) {
      violations.push('agents-not-region-tiled')
    }
    for (let i = 1; i < agents.length; i += 1) {
      if (!near(agents[i]!.rect.top, agents[i - 1]!.rect.bottom, tolerance)) {
        violations.push('agents-not-region-tiled')
        break
      }
    }
  }
  return { ok: violations.length === 0, violations: [...new Set(violations)] }
}

export interface DockScrollSample {
  /** the assistant's rect before and after scrolling the agent region */
  assistant: { before: DockRect; after: DockRect } | null
  /** the first agent tab's rect before and after */
  firstAgent: { before: DockRect; after: DockRect }
  region: { scrollTop: number; scrollHeight: number; clientHeight: number }
  orderBefore: readonly string[]
  orderAfter: readonly string[]
}

/** Judge the scroll/pinned behavior: the agent region scrolls the agent tabs
 *  and ONLY the agent tabs — the assistant never moves (§4.2/§5.1). */
export function evaluateDockScroll(
  sample: DockScrollSample,
  tolerance: number = RAIL_TOLERANCE_PX,
): GateVerdict {
  const violations: string[] = []
  if (sample.assistant) {
    const { before, after } = sample.assistant
    if (
      !near(before.top, after.top, tolerance) ||
      !near(before.bottom, after.bottom, tolerance) ||
      !near(before.left, after.left, tolerance) ||
      !near(before.right, after.right, tolerance)
    ) {
      violations.push('assistant-moved')
    }
  }
  // the agents must actually move (scroll happened)
  if (sample.firstAgent.after.top >= sample.firstAgent.before.top - tolerance) {
    violations.push('agents-did-not-scroll')
  }
  // …which requires a genuinely scrollable region
  if (sample.region.scrollHeight <= sample.region.clientHeight + tolerance) {
    violations.push('region-not-scrollable')
  }
  if (sample.region.scrollTop <= 0) violations.push('region-not-scrolled')
  // first-access order survives the scroll
  if (sample.orderBefore.join('\u0000') !== sample.orderAfter.join('\u0000')) {
    violations.push('order-changed')
  }
  return { ok: violations.length === 0, violations }
}

export interface DockMotionElementSample {
  tag: string
  /** what the element does in the dock: a collapsed tab, the pane's content
   *  wrapper (the animated body), or anything else scanned for safety */
  role: 'tab' | 'pane-body' | 'other'
  /** getComputedStyle().transitionProperty */
  transitionProperty: string
  /** getComputedStyle().transitionDuration */
  transitionDuration: string
  /** getComputedStyle().animationName */
  animationName: string
  /** getComputedStyle().animationDuration */
  animationDuration: string
}

/** one motion actually created by the browser (element.getAnimations()) after
 *  a LIVE selection switch — computed styles alone can claim a transition that
 *  never runs; this is the visual proof. */
export interface DockMotionActiveSample {
  role: 'tab' | 'pane-body' | 'other'
  kind: 'transition' | 'animation'
  /** CSSTransition.transitionProperty / CSSAnimation.animationName */
  name: string
  /** effect timing duration in milliseconds */
  durationMs: number
}

export interface DockMotionSample {
  /** the media context this sample was measured in. 'normal' — the §5.1
   *  visual transitions must be present and running. 'reduced' — the system's
   *  prefers-reduced-motion is on and NOTHING may move. */
  media: 'normal' | 'reduced'
  elements: readonly DockMotionElementSample[]
  active: readonly DockMotionActiveSample[]
}

const hasNonZeroDuration = (durations: string): boolean =>
  durations
    .split(',')
    .map((s) => s.trim())
    .some((s) => s !== '' && s !== '0s' && s !== '0ms')

const transitionCovers = (el: DockMotionElementSample, prop: string): boolean =>
  el.transitionProperty
    .split(',')
    .map((s) => s.trim())
    .some((p) => p === prop || p === 'all')

/**
 * Judge motion (DESIGN §5.1; this replaced the old "ship zero motion" gate):
 *  - 'normal' — the tab selection highlight transitions smoothly
 *    (background-color) and the pane content appears with a short fade (a
 *    small movement is allowed). BOTH must exist as computed styles AND
 *    actually be created by the browser on a live selection switch.
 *    Durations/courses stay tunable (§9) — the gate judges presence and real
 *    motion, never a fixed time.
 *  - 'reduced' — with prefers-reduced-motion on: no nonzero transition
 *    duration, no running animation — nothing moves.
 * Every violation code must be reachable — the protection tests pin that.
 */
export function evaluateDockMotion(sample: DockMotionSample): GateVerdict {
  const violations: string[] = []
  if (sample.elements.length === 0) return { ok: false, violations: ['motion-sample-empty'] }

  if (sample.media === 'reduced') {
    for (const el of sample.elements) {
      if (hasNonZeroDuration(el.transitionDuration)) {
        violations.push('reduced-motion-not-respected')
        break
      }
      if (el.animationName !== 'none' && hasNonZeroDuration(el.animationDuration)) {
        violations.push('reduced-motion-not-respected')
        break
      }
    }
    if (sample.active.some((a) => a.durationMs > 0)) {
      violations.push('reduced-motion-not-respected')
    }
    return { ok: violations.length === 0, violations: [...new Set(violations)] }
  }

  // ---- normal: the §5.1 visual transitions must be real ------------------
  // tab click: the selection highlight changes smoothly (background-color)
  const tabTransition = sample.elements.some(
    (el) =>
      el.role === 'tab' &&
      transitionCovers(el, 'background-color') &&
      hasNonZeroDuration(el.transitionDuration),
  )
  if (!tabTransition) violations.push('selection-transition-missing')
  const tabRunning = sample.active.some(
    (a) =>
      a.role === 'tab' && a.kind === 'transition' && a.durationMs > 0 && a.name.includes('background'),
  )
  if (!tabRunning) violations.push('selection-transition-inert')
  // content switch: the selected subject's content appears (short fade)
  const contentAnim = sample.elements.some(
    (el) =>
      el.role === 'pane-body' && el.animationName !== 'none' && hasNonZeroDuration(el.animationDuration),
  )
  if (!contentAnim) violations.push('content-transition-missing')
  const contentRunning = sample.active.some(
    (a) => a.role === 'pane-body' && a.kind === 'animation' && a.durationMs > 0,
  )
  if (!contentRunning) violations.push('content-transition-inert')
  return { ok: violations.length === 0, violations: [...new Set(violations)] }
}

export interface DockCrossingStep {
  /** total tab count at this step (assistant included) */
  total: number
  mode: 'even' | 'scroll'
  /** tab ids in DOM order at this step */
  order: readonly string[]
  /** tab ids in DOM order at the previous step (null for the first step) */
  previousOrder: readonly string[] | null
  /** every tab id that survived this step maps to the SAME DOM node (===) as
   *  before — the crossing must not remount the rail */
  identityPreserved: boolean
  /** which tab holds document.activeElement at this step */
  focus: string | null
  /** the focused tab is still document.activeElement and the same node */
  focusPreserved: boolean
  /** the single pane section node survived */
  panePreserved: boolean
  /** the pane's content body node survived (the selection never changed) */
  paneBodyPreserved: boolean
}

export interface DockCrossingSample {
  /** the tab holding real keyboard focus before the crossing starts */
  focusBefore: string | null
  /** the live 5 → 6 → 5 crossing, one entry per settled step */
  steps: readonly DockCrossingStep[]
}

/**
 * Judge the live 5↔6 crossing (DESIGN §4.2): totals 5 → 6 → 5 flip the rail
 *  between 'even' and 'scroll' WITHOUT dropping keyboard focus or remounting
 *  DOM — the tab nodes, the single pane node and the pane body survive, and
 *  the tab order (first-access order) never changes. Counts and modes are
 *  pinned to the spec boundary (5: even, 6: scroll); everything else is
 *  identity/focus.
 */
export function evaluateDockCrossing(sample: DockCrossingSample): GateVerdict {
  const violations: string[] = []
  if (sample.focusBefore === null) violations.push('focus-not-established')
  if (sample.steps.length !== 3) {
    violations.push('step-count')
    return { ok: false, violations }
  }
  const expectedTotals = [5, 6, 5]
  const expectedModes: ('even' | 'scroll')[] = ['even', 'scroll', 'even']
  sample.steps.forEach((step, i) => {
    if (step.total !== expectedTotals[i] || step.order.length !== step.total) {
      violations.push('count-mismatch')
    }
    if (step.mode !== expectedModes[i]) {
      violations.push(expectedModes[i] === 'even' ? 'mode-not-even' : 'mode-not-scroll')
    }
    if (!step.identityPreserved) violations.push('identity-lost')
    if (!step.focusPreserved || step.focus !== sample.focusBefore) violations.push('focus-lost')
    if (!step.panePreserved) violations.push('pane-lost')
    if (!step.paneBodyPreserved) violations.push('pane-body-lost')
    // surviving tabs keep their relative order across the step
    if (step.previousOrder) {
      const surviving = step.previousOrder.filter((id) => step.order.includes(id))
      const now = step.order.filter((id) => step.previousOrder!.includes(id))
      if (surviving.join('\u0000') !== now.join('\u0000')) violations.push('order-changed')
    }
  })
  return { ok: violations.length === 0, violations: [...new Set(violations)] }
}
