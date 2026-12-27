/**
 * U02R — CANONICAL right-slot rocket placement gate (test-only, pure).
 *
 * Replaces the obsolete U02 SPEC P1 left-slot gate (the rocket-left-of-assistant
 * proposal is superseded by the 2026-11-23 placement direction and DESIGN
 * §3.1/§7: `AI 도우미 | 로켓 | AI 도구 목록 ▾` — the rocket sits IMMEDIATELY
 * RIGHT of the existing AI assistant button, before the consolidated AI tool
 * list). The pixel harness measures; this module judges. It is deliberately
 * free of DOM and browser imports so the gate's own protection can be
 * exercised with simulated measurements that MUST fail (a shifted control, an
 * overlapping footprint, a wrong anchor or order, an understated width, a slot
 * that does not fit) — a gate that cannot fail a bad sample protects nothing.
 *
 * The canonical slot is the PRODUCTION slot: the harness measures the real
 * Ribbon's own wired rocket (no test-only proposal exists any more), and the
 * gate demands it genuinely fits between its neighbors — the spec forbids
 * shipping a bad slot.
 */
export const MIN_CLEARANCE_PX = 2

export interface GateRect {
  left: number
  right: number
  top: number
  bottom: number
}

export interface GateAnchor {
  /** the rocket lives in the existing assistant's OWNING ribbon group (not 'the first group') */
  slotHostIsAssistantOwningGroup: boolean
  /** the existing assistant is the lead button of that owning group */
  assistantIsLeadButtonOfOwningGroup: boolean
  /** the anchored element is semantically the existing AI assistant (product i18n tooltip) */
  assistantSemanticMatch: boolean
}

export interface GateSample {
  anchor: GateAnchor
  /**
   * DESIGN §3.1 order in the row: assistant, then the rocket immediately right
   * of it, then the AI tool list — exactly `AI 도우미 | 로켓 | AI 도구 목록 ▾`.
   */
  orderCanonical: boolean
  /** the assistant button sits exactly where it did before the first access */
  assistantUnmoved: boolean
  /** continuing controls of the assistant's row that moved (never the restructured AI features) */
  shiftedControls: ReadonlyArray<{ control: string }>
  /** controls covered by the rocket footprint (incl. badge overhang) */
  overlapTargets: ReadonlyArray<string>
  rocketFootprint: GateRect
  assistant: GateRect
  /** the AI tool list trigger, right of the rocket */
  toolList: GateRect
  /** footprint fits between the assistant and the tool list with clearance on both sides */
  fitsBetweenNeighbors: boolean
}

export interface GateVerdict {
  ok: boolean
  violations: string[]
}

/** Judge one measured (or simulated) sample. Every violation code must be
 * reachable — the protection tests in agent-rocket-placement.test.ts pin that. */
export function evaluateLayoutGate(sample: GateSample): GateVerdict {
  const violations: string[] = []
  if (!sample.anchor.slotHostIsAssistantOwningGroup) violations.push('anchor-owning-group')
  if (!sample.anchor.assistantIsLeadButtonOfOwningGroup) violations.push('anchor-lead-button')
  if (!sample.anchor.assistantSemanticMatch) violations.push('anchor-semantic')
  if (!sample.orderCanonical) violations.push('order')
  if (!sample.assistantUnmoved) violations.push('assistant-moved')
  if (sample.shiftedControls.length > 0) violations.push('shift')
  if (sample.overlapTargets.length > 0) violations.push('overlap')
  // canonical right slot: the footprint sits RIGHT of the assistant…
  if (sample.rocketFootprint.left - MIN_CLEARANCE_PX < sample.assistant.right) {
    violations.push('clearance-assistant')
  }
  // …and LEFT of the AI tool list (DESIGN §3.1 order)
  if (sample.rocketFootprint.right + MIN_CLEARANCE_PX > sample.toolList.left) {
    violations.push('clearance-tool-list')
  }
  // the wired production slot must genuinely fit — "do not ship a bad slot"
  if (!sample.fitsBetweenNeighbors) violations.push('unfit-slot')
  return { ok: violations.length === 0, violations }
}

/** Honest width reporting: the numbers a report prints must reconcile with
 * each other so the report cannot silently understate what has to fit. */
export interface WidthReport {
  /** genuinely available gap between the assistant and the tool list */
  lane: number
  /** clearance from the assistant's right edge to the footprint's left edge */
  clearanceLeft: number
  /** clearance from the footprint's right edge to the tool list's left edge */
  clearanceRight: number
  /** rocket BUTTON box width (own padding included, badge excluded) */
  rocketButton: number
  /** rocket glyph width */
  icon: number
  /** badge overhang beyond the button box (px) */
  badgeOverhang: { left: number; right: number; top: number }
  /** full footprint that must fit: button ∪ badge */
  footprint: number
  /** footprint − lane: how much the available gap is short (≤ 0 = fits) */
  deficit: number
  /** how far the footprint clips past the ribbon band's right edge (0 = inside) */
  clipsRightOfBodyPx: number
}

export function widthMismatches(w: WidthReport): string[] {
  const bad: string[] = []
  const eq = (a: number, b: number) => Math.abs(a - b) < 0.01
  // the gap decomposes: clearance + footprint + clearance = the whole lane
  if (!eq(w.lane, w.clearanceLeft + w.footprint + w.clearanceRight)) bad.push('lane-not-decomposed')
  if (!eq(w.deficit, w.footprint - w.lane)) bad.push('deficit-mismatch')
  if (w.footprint < w.rocketButton) bad.push('footprint-understated')
  if (w.footprint < w.icon) bad.push('footprint-below-glyph')
  // an overhanging badge widens what must fit — the footprint may not ignore it
  if ((w.badgeOverhang.left > 0 || w.badgeOverhang.right > 0) && w.footprint <= w.rocketButton) {
    bad.push('badge-overhang-ignored')
  }
  // exact identity: footprint = button ∪ badge = button + positive overhangs
  const union =
    w.rocketButton + Math.max(0, w.badgeOverhang.left) + Math.max(0, w.badgeOverhang.right)
  if (!eq(w.footprint, union)) bad.push('footprint-mismatch')
  // clipping past the band edge is exactly "does not fit"
  if (w.clipsRightOfBodyPx > 0 && w.footprint <= w.lane) bad.push('clip-without-deficit')
  return bad
}
