/**
 * Chrome accessibility-tree harness for the U01 rocket entry (AgentDockEntry).
 *
 * The point of this harness is what a screen reader actually HEARS: the AX
 * tree Chrome computes for the rocket BUTTON (Accessibility.getFullAXTree via
 * CDP), not DOM attributes sitting on child elements. A badge `aria-label`
 * that never lands on the button's AX node proves nothing — this harness lets
 * the test read the real button AX node name/description at each state.
 *
 * States are driven from the test through `window.__setState` so one mount
 * walks the exact regression sequence: never accessed (absence) →
 * active 2 → history 0 → active 1.
 *
 * `window.__iconMotion` reports the computed animation/transition styles of
 * the actual icon subtree (svg + every descendant) in NORMAL motion mode so
 * the static-icon regression can be proven in a real engine, not only by
 * stylesheet regexes. Nothing here adds motion or touches the art.
 */
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { AgentDockEntry } from '../../../src/renderer/components/AgentDockEntry'

/** the localized labels the AX proof requires (labels prop contract) */
const LABELS = {
  openDock: '에이전트 도크 열기',
  activeBadge: (count: number) => `현재 문서 접근 에이전트 ${count}명`,
}

interface DockState {
  hasAgentAccess: boolean
  activeAgentCount: number
}

declare global {
  interface Window {
    __axReady: boolean
    __setState: (state: DockState) => Promise<void>
    __iconMotion: () => string
    __reducedMotion: () => boolean
  }
}

function main(): void {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root: Root = createRoot(host)

  function render(state: DockState): void {
    root.render(
      createElement(AgentDockEntry, {
        hasAgentAccess: state.hasAgentAccess,
        activeAgentCount: state.activeAgentCount,
        onOpenAgentDock: () => {},
        labels: { openDock: LABELS.openDock, activeBadge: LABELS.activeBadge },
      }),
    )
  }

  /** re-render to a state, resolve after React commits (timers, not rAF:
   * rAF does not fire under some headless modes) */
  window.__setState = (state) =>
    new Promise<void>((resolve) => {
      render(state)
      setTimeout(resolve, 50)
    })

  /** computed animation/transition styles of the REAL icon subtree */
  window.__iconMotion = () => {
    const icon = document.querySelector('.agent-rocket-icon')
    if (!icon) return JSON.stringify({ error: 'icon not rendered' })
    const els = [icon, ...Array.from(icon.querySelectorAll('*'))]
    return JSON.stringify(
      els.map((el) => {
        const cs = getComputedStyle(el)
        return {
          tag: el.tagName.toLowerCase(),
          cls: el.getAttribute('class'),
          animationName: cs.animationName,
          animationDuration: cs.animationDuration,
          transitionProperty: cs.transitionProperty,
          transitionDuration: cs.transitionDuration,
          transitionDelay: cs.transitionDelay,
        }
      }),
    )
  }

  /** honesty guard: the motion check must run in NORMAL motion mode */
  window.__reducedMotion = () =>
    window.matchMedia('(prefers-reduced-motion: reduce)').matches

  window.__axReady = false
  render({ hasAgentAccess: false, activeAgentCount: 0 })
  setTimeout(() => {
    window.__axReady = true
  }, 50)
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', main)
} else {
  main()
}
