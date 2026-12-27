// U01 external-agent rocket entry (Lane B tracer slice, candidate/u02-docx-agent-dock).
// Contract: named optional inputs only — no live agent data is invented here.
//  - no agent access on the document -> nothing renders (prior UI unchanged)
//  - first access (read included) -> a separate accessible rocket appears
//  - count badge + flames only while agents are currently accessing (active),
//    kept separate from the history/log state that keeps the rocket around
//  - the live count is spoken from the BUTTON's own accessible name (Chrome
//    AX computes it from the button node — never from an attribute on a
//    child); the visible badge is decorative (aria-hidden) so the count is
//    never announced twice. At history the button speaks the action name
//    only; before the first access nothing renders at all.
//  - clicking the rocket opens the existing AI dock through the caller's
//    `onOpenAgentDock` (App's useAiDock contract), no intermediate menu
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { AgentDockEntry } from '../src/renderer/components/AgentDockEntry'
import { useAiDock } from '../src/renderer/ai/use-ai-dock'

function mount(element: React.ReactElement): {
  container: HTMLElement
  root: Root
  cleanup: () => void
} {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => root.render(element))
  return {
    container,
    root,
    cleanup: () => {
      act(() => root.unmount())
      container.remove()
    },
  }
}

function rocket(container: HTMLElement): HTMLButtonElement {
  const el = container.querySelector<HTMLButtonElement>('[data-agent-dock-entry]')
  if (!el) throw new Error('rocket entry not rendered')
  return el
}

describe('AgentDockEntry (U01 rocket entry)', () => {
  beforeEach(() => {
    document.body.replaceChildren()
  })

  it('renders nothing before the first agent access — prior UI unchanged', () => {
    const absent = mount(createElement(AgentDockEntry, {}))
    expect(absent.container.querySelector('[data-agent-dock-entry]')).toBeNull()
    absent.cleanup()

    const explicit = mount(createElement(AgentDockEntry, { hasAgentAccess: false }))
    expect(explicit.container.querySelector('[data-agent-dock-entry]')).toBeNull()
    explicit.cleanup()
  })

  it('shows a separate accessible rocket after the first access (read)', () => {
    const { container, cleanup } = mount(
      createElement(AgentDockEntry, {
        hasAgentAccess: true,
        activeAgentCount: 0,
        labels: { openDock: '에이전트 도크 열기' },
      }),
    )
    const btn = rocket(container)
    expect(btn.getAttribute('aria-label')).toBe('에이전트 도크 열기')
    expect(btn.getAttribute('title')).toBe('에이전트 도크 열기')
    // history-only state: the action name only — no count anywhere
    expect(btn.getAttribute('aria-label')).not.toMatch(/\d/)
    expect(btn.getAttribute('data-agent-active')).toBe('false')
    expect(container.querySelector('.agent-rocket-fire')).toBeNull()
    expect(container.querySelector('.agent-rocket-badge')).toBeNull()
    cleanup()
  })

  it('shows the count badge and flames only while agents are active', () => {
    const { container, cleanup } = mount(
      createElement(AgentDockEntry, {
        hasAgentAccess: true,
        activeAgentCount: 2,
        labels: {
          openDock: '에이전트 도크 열기',
          activeBadge: (count) => `현재 문서 접근 에이전트 ${count}명`,
        },
      }),
    )
    const btn = rocket(container)
    expect(btn.getAttribute('data-agent-active')).toBe('true')
    expect(container.querySelector('.agent-rocket-fire')).not.toBeNull()

    // the count is spoken ON the button (its own AX name/description, which
    // is what Chrome's accessibility tree exposes) — never only on a child
    expect(btn.getAttribute('aria-label')).toBe(
      '에이전트 도크 열기, 현재 문서 접근 에이전트 2명',
    )
    expect(btn.getAttribute('title')).toBe('에이전트 도크 열기, 현재 문서 접근 에이전트 2명')

    const badge = container.querySelector('.agent-rocket-badge')
    expect(badge).not.toBeNull()
    expect(badge?.textContent).toBe('2')
    // the visible badge is decorative now that the count lives in the button
    // name — so a screen reader can never announce the count twice
    expect(badge?.getAttribute('aria-hidden')).toBe('true')
    expect(badge?.getAttribute('aria-label')).toBeNull()
    expect(badge?.getAttribute('role')).toBeNull()
    cleanup()
  })

  it('the button name tracks the live count through active → history → active', () => {
    // the exact regression sequence the Chrome AX test proves in a real
    // browser (tests/agent-dock-entry-ax.test.ts), pinned here at DOM level
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const render = (count: number): void => {
      act(() => {
        root.render(
          createElement(AgentDockEntry, {
            hasAgentAccess: true,
            activeAgentCount: count,
            labels: {
              openDock: '에이전트 도크 열기',
              activeBadge: (n) => `현재 문서 접근 에이전트 ${n}명`,
            },
          }),
        )
      })
    }
    render(2)
    expect(rocket(container).getAttribute('aria-label')).toBe(
      '에이전트 도크 열기, 현재 문서 접근 에이전트 2명',
    )
    render(0)
    expect(rocket(container).getAttribute('aria-label')).toBe('에이전트 도크 열기')
    render(1)
    expect(rocket(container).getAttribute('aria-label')).toBe(
      '에이전트 도크 열기, 현재 문서 접근 에이전트 1명',
    )
    act(() => root.unmount())
    container.remove()
  })

  it('keeps the rocket as a log entry point once access ends (count 0)', () => {
    const { container, cleanup } = mount(
      createElement(AgentDockEntry, {
        hasAgentAccess: true,
        activeAgentCount: 0,
      }),
    )
    // the rocket (history) stays; count/flame state is separate and off
    expect(rocket(container)).toBeTruthy()
    expect(rocket(container).getAttribute('data-agent-active')).toBe('false')
    expect(container.querySelector('.agent-rocket-badge')).toBeNull()
    expect(container.querySelector('.agent-rocket-fire')).toBeNull()
    cleanup()
  })

  it('opens the existing AI dock directly on click (dock contract link)', () => {
    const onOpenAgentDock = vi.fn()
    const { container, cleanup } = mount(
      createElement(AgentDockEntry, {
        hasAgentAccess: true,
        activeAgentCount: 1,
        onOpenAgentDock,
      }),
    )
    act(() => {
      rocket(container).click()
    })
    expect(onOpenAgentDock).toHaveBeenCalledTimes(1)
    cleanup()
  })

  it('links to the real dock contract (useAiDock): a click opens the left dock', () => {
    // exactly App's wiring: local open state through useAiDock (34px collapsed
    // rail, user-resizable panel), and the rocket asks it to open — open
    // semantics, never a toggle that would shut the dock on a second click
    function RocketWithDock() {
      const [open, setOpen] = useState(false)
      const aiDock = useAiDock(open, setOpen)
      return createElement(
        'div',
        { 'data-dock-open': aiDock.open ? 'true' : 'false' },
        createElement(AgentDockEntry, {
          hasAgentAccess: true,
          activeAgentCount: 0,
          onOpenAgentDock: () => {
            if (!aiDock.open) aiDock.onExpand()
          },
        }),
      )
    }
    const { container, cleanup } = mount(createElement(RocketWithDock))
    const dockState = () =>
      container.querySelector('[data-dock-open]')?.getAttribute('data-dock-open')
    expect(dockState()).toBe('false')
    act(() => {
      rocket(container).click()
    })
    expect(dockState()).toBe('true')
    act(() => {
      rocket(container).click()
    })
    // second click keeps the dock open (spec: rocket opens the dock directly)
    expect(dockState()).toBe('true')
    cleanup()
  })

  it('falls back to accessible default labels without i18n wiring', () => {
    const { container, cleanup } = mount(
      createElement(AgentDockEntry, { hasAgentAccess: true, activeAgentCount: 1 }),
    )
    const btn = rocket(container)
    // the default composed name still carries the count on the button
    expect(btn.getAttribute('aria-label')).toBe(
      'Open the agent dock, 1 agents accessing this document',
    )
    const badge = container.querySelector('.agent-rocket-badge')
    expect(badge?.getAttribute('aria-hidden')).toBe('true')
    cleanup()
  })
})
