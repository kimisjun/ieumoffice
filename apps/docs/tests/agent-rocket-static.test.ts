// U01 rocket icon is static in every state (DESIGN §2.1/§2.2):
//  - active  -> a visible FIXED accent glyph (propulsion flame) + current count
//  - history -> the plain rocket, no count, no accent glyph
//  - never accessed -> nothing renders
// The rocket body and flame are static images: no frame-repeat animation, and
// this holds in NORMAL motion mode — not only under prefers-reduced-motion.
// The regression therefore inspects the stylesheet with reduced-motion blocks
// removed: if an animation ever returns (even hidden behind a no-preference
// media query or a reduced-motion-only cancel), it fails here.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeEach, describe, expect, it } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { AgentDockEntry } from '../src/renderer/components/AgentDockEntry'

const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '../src/renderer/styles.css'),
  'utf8',
)

/** remove every @media (prefers-reduced-motion …) { … } block (brace matched) */
function withoutReducedMotionBlocks(stylesheet: string): string {
  let out = stylesheet
  for (;;) {
    const at = out.search(/@media\s*\(\s*prefers-reduced-motion[^)]*\)\s*\{/)
    if (at < 0) return out
    let depth = 0
    let i = out.indexOf('{', at)
    const start = i
    for (; i < out.length; i += 1) {
      if (out[i] === '{') depth += 1
      else if (out[i] === '}') {
        depth -= 1
        if (depth === 0) break
      }
    }
    out = out.slice(0, at) + out.slice(i + 1)
    void start
  }
}

/** every top-level-ish rule whose selector mentions the rocket, as [selector, body] */
function rocketRules(stylesheet: string): Array<[string, string]> {
  const rules: Array<[string, string]> = []
  const re = /([^{}]*agent-rocket[^{}]*)\{([^}]*)\}/g
  let m: RegExpExecArray | null
  while ((m = re.exec(stylesheet)) !== null) rules.push([m[1], m[2]])
  return rules
}

function mount(element: React.ReactElement): {
  container: HTMLElement
  cleanup: () => void
} {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root: Root = createRoot(container)
  act(() => root.render(element))
  return {
    container,
    cleanup: () => {
      act(() => root.unmount())
      container.remove()
    },
  }
}

describe('rocket icon is static in both states (U01, DESIGN §2.1)', () => {
  beforeEach(() => {
    document.body.replaceChildren()
  })

  it('active state: fixed accent glyph + current count badge, nothing animated in the DOM', () => {
    const { container, cleanup } = mount(
      createElement(AgentDockEntry, {
        hasAgentAccess: true,
        activeAgentCount: 3,
      }),
    )
    const fire = container.querySelector('.agent-rocket-fire')
    expect(fire).not.toBeNull()
    // the glyph is a plain static SVG path on the fixed accent — no SMIL, no
    // inline animation styling, no animation-timing hooks
    expect(fire?.querySelector('animate, animateTransform, animateMotion')).toBeNull()
    expect(fire?.getAttribute('style') ?? '').not.toMatch(/animation|transform|transition/)
    expect(fire?.getAttribute('stroke')).toBe('var(--agent-rocket-flame)')
    // the flame accent itself is a fixed literal color (outside the theme ramp)
    expect(css).toMatch(/--agent-rocket-flame:\s*#[0-9a-fA-F]{3,8}\s*;/)
    const badge = container.querySelector('.agent-rocket-badge')
    expect(badge?.textContent).toBe('3')
    cleanup()
  })

  it('history state: plain icon with no count and no accent glyph', () => {
    const { container, cleanup } = mount(
      createElement(AgentDockEntry, {
        hasAgentAccess: true,
        activeAgentCount: 0,
      }),
    )
    expect(container.querySelector('.agent-rocket-icon')).not.toBeNull()
    expect(container.querySelector('.agent-rocket-fire')).toBeNull()
    expect(container.querySelector('.agent-rocket-badge')).toBeNull()
    cleanup()
  })

  it('never accessed: the icon is absent (prior toolbar unchanged)', () => {
    const { container, cleanup } = mount(createElement(AgentDockEntry, {}))
    expect(container.querySelector('[data-agent-dock-entry]')).toBeNull()
    cleanup()
  })

  it('normal-motion mode never animates the rocket icon or its accent (not just reduced motion)', () => {
    // the default, fully-animated mode: reduced-motion blocks are gone, so any
    // animation here would run for ordinary users
    const normal = withoutReducedMotionBlocks(css)
    const animated = rocketRules(normal).filter(([, body]) =>
      /\banimation\s*:|\banimation-name\s*:/.test(body),
    )
    expect(animated).toEqual([])
    // no rocket keyframes exist at all (legacy jet pulse removed for good)
    expect(normal).not.toMatch(/@keyframes\s+[\w-]*rocket[\w-]*|@keyframes\s+agent-rocket-jet/)
    expect(css).not.toMatch(/agent-rocket-jet/)
    // and no rocket rule anywhere (either motion mode) may carry an animation
    expect(rocketRules(css).filter(([, body]) => /\banimation\s*:/.test(body))).toEqual([])
  })

  it('normal-motion computed styles: the actual icon subtree carries no animation or transition', () => {
    // real cascade, not just stylesheet regexes: mount the icon (active state,
    // flame path included) against the NORMAL-mode stylesheet and read the
    // computed animation/transition styles of the icon subtree itself. The
    // Chrome AX test proves the same in a real engine
    // (tests/agent-dock-entry-ax.test.ts); this keeps the regression local.
    const styleEl = document.createElement('style')
    styleEl.textContent = withoutReducedMotionBlocks(css)
    document.head.appendChild(styleEl)
    const { container, cleanup } = mount(
      createElement(AgentDockEntry, { hasAgentAccess: true, activeAgentCount: 3 }),
    )
    const icon = container.querySelector('.agent-rocket-icon')
    expect(icon).not.toBeNull()
    // cascade liveness guard: if the engine ever stopped resolving the
    // stylesheet into computed styles, the checks below would pass
    // vacuously — this must fail first
    expect(getComputedStyle(icon!).width).toBe('21px')
    const subtree = [icon!, ...Array.from(icon!.querySelectorAll('*'))]
    expect(subtree.length).toBeGreaterThan(2) // svg + body paths + flame
    for (const el of subtree) {
      const cs = getComputedStyle(el)
      const what = `${el.tagName.toLowerCase()}.${el.getAttribute('class') ?? ''}`
      expect(['', 'none'], `${what} animationName`).toContain(cs.animationName)
      expect(['', '0s'], `${what} animationDuration`).toContain(cs.animationDuration)
      expect(['', 'all', 'none'], `${what} transitionProperty`).toContain(cs.transitionProperty)
      expect(['', '0s'], `${what} transitionDuration`).toContain(cs.transitionDuration)
      expect(['', '0s'], `${what} transitionDelay`).toContain(cs.transitionDelay)
    }
    cleanup()
    styleEl.remove()
  })

  it('no redundant icon-only animation override is left under reduced motion', () => {
    // once the icon is unconditionally static there is nothing to cancel:
    // reduced-motion blocks must not mention the rocket at all
    const reducedBlocks = css.match(
      /@media\s*\(\s*prefers-reduced-motion[^)]*\)\s*\{[\s\S]*?\n\}/g,
    ) ?? []
    for (const block of reducedBlocks) {
      expect(block).not.toMatch(/agent-rocket/)
    }
  })

  it('dock motion is untouched: the content-switch fade still runs in normal mode', () => {
    const normal = withoutReducedMotionBlocks(css)
    expect(normal).toMatch(/\.agent-dock-pane-body\s*\{[^}]*animation:\s*agent-dock-pane-in/)
    expect(normal).toMatch(/@keyframes\s+agent-dock-pane-in/)
  })
})
