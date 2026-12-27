/**
 * U02 left dock — collapsed agent tabs + one read-only selected pane
 * (candidate/u02-docx-agent-dock, independent slice).
 *
 * A production presentation component for the external-agent dock area of the
 * DOCX renderer. It deliberately does NOT touch the existing native AI dock
 * (App's ai-dock / AiPanel) and is not wired anywhere yet — placement and
 * wiring are separate, deliberate decisions (see tests/agent-dock-tabs.test.ts
 * "stays unwired in App").
 *
 * Contract (explicit props only — no live wiring, no state assumptions):
 *  - closed state (desktop spec §2 / §6-5): the collapsed tab rail STAYS
 *    VISIBLE — the tablist lives outside the hidden panel area, so tabs remain
 *    operable while collapsed. Activating an agent tab (mouse or keyboard)
 *    while collapsed asks `onSelectAgent` ONCE and `onExpand` ONCE — the
 *    activation opens its panel; while open, an activation is selection-only.
 *    A controlled close that hides the focused panel hands focus to the
 *    expand/collapse toggle (never dropped to <body>); a close never steals
 *    focus from the visible rail. All standalone — this component is NOT wired
 *    to the App (a later placement/wiring decision).
 *  - `agents` — who has accessed this document; named data from the caller,
 *    rendered in the caller's first-seen order (never reordered here).
 *    Empty without an assistant renders nothing (prior UI unchanged).
 *  - `assistant` (DESIGN §4.1) — the AI assistant tab, always rendered FIRST,
 *    with the agent tabs following in supplied first-access order. Absent →
 *    the original agents-only contract is unchanged. Its pane content is the
 *    CALLER's slot (the existing AI assistant chat — a later wiring decision);
 *    nothing about it is invented here. The total tab count (assistant incl.)
 *    drives the §4.2 rail heights: totals ≤5 divide the rail's available
 *    height equally; 6+ pin the assistant at the top 1/5 and scroll ONLY the
 *    agent tabs in the lower 4/5 at 1/5 each (verified in
 *    tests/agent-dock-geometry.test.ts against real Chrome; the CSS holds the
 *    fractions — no invented pixel defaults, DESIGN §9).
 *  - §5.1 transitions live in styles.css on tunable knobs
 *    (--agent-dock-motion-* defaulting to the product --transition-fast
 *    token): the tab selection highlight transitions and a selection change
 *    swaps the pane's content body in place (keyed by subject) to re-trigger
 *    the short content fade — the pane node itself never remounts. Under
 *    prefers-reduced-motion the knobs zero out and nothing moves. This
 *    measures/claims the component's own dock area only; the dock's
 *    fold/unfold width transition is a separate, full-app decision.
 *  - `selectedAgentId` — whose read-only pane shows. Selection is the
 *    caller's prop: a tab click or arrow key ASKS via `onSelectAgent` and
 *    never self-selects. Exactly one pane at most; none without a matching
 *    agent.
 *  - `open` / `onExpand` / `onCollapse` — disclosure of the dock content is
 *    the caller's, exactly like the app left dock's open/close ownership
 *    (App's useAiDock `open`, AiPanel's onExpand/onCollapse). The separately
 *    named expand/collapse control carries aria-expanded and only ASKS; this
 *    component never flips its own state. NOTE: open/close is supported as
 *    controlled props of this standalone component only — it is not wired to
 *    the app's left dock (a later placement/wiring decision).
 *  - `labels` — localized names (the caller passes t()); defaults keep the
 *    tabs accessible without i18n and fold the active count into the tab's
 *    accessible name (inside an aria-labelled control the badge text alone is
 *    not announced).
 *
 * APG tabs pattern: role="tablist" (vertical) of role="tab" tabs with a
 * complete tab ↔ tabpanel relationship (stable per-instance ids,
 * aria-controls / aria-labelledby), a roving tab stop (one tab stop, following
 * the caller's selection) and arrow-key navigation with wrap-around plus
 * Home/End (automatic activation: a key press asks `onSelectAgent`, the
 * rendered selection still follows props only). The single read-only tabpanel
 * is labelled by its selected tab and focusable (it holds no focusable
 * content, per APG).
 *
 * No fake events at runtime: the component renders only what its props say
 * and the only callbacks are the user's own clicks and key presses — no
 * timers, no synthesized agent activity, no render state to drift (the only
 * refs are focus bookkeeping for the controlled-close hand-off, which never
 * render).
 */
import {
  useEffect,
  useId,
  useRef,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react'

export interface AgentDockAgent {
  /** stable id (agent identity from the caller) */
  id: string
  /** localized display name */
  name: string
  /** agents accessing this document right now (read + work); drives the tab badge
   *  and, via the default labels, the tab's accessible name */
  activeCount?: number
  /** read-only status line for the selected pane, already localized */
  statusText?: string
}

/** the always-first AI assistant tab (DESIGN §4.1). Absent → the agents-only
 *  contract is unchanged; present → the assistant is tab #1 and the agent
 *  tabs follow in the caller's supplied first-access order. */
export interface AgentDockAssistant {
  /** stable id for selection; defaults to the reserved 'assistant' id */
  id?: string
  /** localized display name, e.g. 'AI 도우미' */
  name: string
  /** the assistant pane's content, supplied by the caller (the existing AI
   *  assistant chat/features slot — a later wiring decision). Absent → the
   *  pane shows the name only; this component invents no assistant content. */
  content?: ReactNode
  /**
   * Wiring mode: the assistant's sidebar body is a panel the CALLER owns
   * outside this component (the app's existing AI chat, mounted there once so
   * its live draft and scroll survive every subject switch). Selecting the
   * assistant renders NO body of this component's own and points the tab↔panel
   * relationship at `bodyId` instead. Absent → the original `content` slot
   * contract is unchanged.
   */
  external?: boolean
  /** DOM id of that external panel — the assistant tab's aria-controls target */
  bodyId?: string
}

const DEFAULT_ASSISTANT_ID = 'assistant'

export interface AgentDockTabsLabels {
  /** accessible name of the collapsed tab rail */
  tabList: string
  /** accessible name of one collapsed tab (carry `activeCount` — the badge text
   *  alone is not announced inside an aria-labelled control) */
  tab: (agent: { name: string; activeCount: number }) => string
  /** accessible name of the read-only active count row, e.g. "current agents accessing this document: N" */
  activeCount: (count: number) => string
  /** accessible name of the expand/collapse control (separately named from the
   *  tabs, APG), e.g. open ? "에이전트 도크 닫기" : "에이전트 도크 열기" */
  dockToggle: (open: boolean) => string
}

export interface AgentDockTabsProps {
  /** the AI assistant tab, always rendered first (DESIGN §4.1); omitting it
   *  keeps the original agents-only contract exactly as it was */
  assistant?: AgentDockAssistant
  /** agents that have accessed this document, in the caller's first-seen order
   *  (rendered as given — this component never sorts or reorders);
   *  empty with no assistant → renders nothing */
  agents: readonly AgentDockAgent[]
  /** the agent whose read-only pane shows; absent/unknown → no pane */
  selectedAgentId?: string | null
  /** caller-owned selection change (real user action only: a tab click or an
   *  arrow-key selection request; never called otherwise) */
  onSelectAgent?: (id: string) => void
  /** controlled disclosure of the dock content (rail + pane); the caller owns
   *  open/close like the app left dock (App's useAiDock `open`). Standalone
   *  default: open. */
  open?: boolean
  /** the user asked to expand the collapsed dock (like AiPanel's onExpand);
   *  never called otherwise */
  onExpand?: () => void
  /** the user asked to collapse the expanded dock (like AiPanel's onCollapse);
   *  never called otherwise */
  onCollapse?: () => void
  /** localized names; defaults keep the component accessible without i18n */
  labels?: Partial<AgentDockTabsLabels>
}

const DEFAULT_LABELS: AgentDockTabsLabels = {
  tabList: 'Agent dock tabs',
  tab: (agent) =>
    agent.activeCount > 0 ? `${agent.name} tab, ${agent.activeCount} active` : `${agent.name} tab`,
  activeCount: (count) => `${count} agents accessing this document`,
  dockToggle: (open) => (open ? 'Collapse the agent dock' : 'Open the agent dock'),
}

export function AgentDockTabs({
  assistant,
  agents,
  selectedAgentId = null,
  onSelectAgent,
  open = true,
  onExpand,
  onCollapse,
  labels,
}: AgentDockTabsProps): React.ReactElement | null {
  // per-instance id root: stable across re-renders, unique across instances,
  // so the aria-controls / aria-labelledby wiring can never dangle or collide
  const uid = useId()
  const contentId = `${uid}-content`
  const panelId = `${uid}-panel`
  const tabId = (agentId: string) => `${uid}-tab-${agentId}`
  const toggleRef = useRef<HTMLButtonElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  // focus that sat in the panel area when a controlled close hides it — real
  // browsers drop it to <body> before effects run, so remember it on the way in
  const focusWasInPanel = useRef(false)

  // controlled close hiding the focused panel → hand focus to the toggle
  useEffect(() => {
    if (open) return
    const focusHidden =
      focusWasInPanel.current || (contentRef.current?.contains(document.activeElement) ?? false)
    focusWasInPanel.current = false
    if (focusHidden) toggleRef.current?.focus()
  }, [open])
  if (agents.length === 0 && !assistant) return null
  const names: AgentDockTabsLabels = { ...DEFAULT_LABELS, ...labels }
  // one flat subject list = DOM order: the assistant first (DESIGN §4.1), the
  // agents in the caller's supplied first-access order
  type Subject = AgentDockAgent & { kind: 'assistant' | 'agent'; content?: ReactNode }
  const subjects: Subject[] = [
    ...(assistant
      ? [
          {
            kind: 'assistant' as const,
            id: assistant.id ?? DEFAULT_ASSISTANT_ID,
            name: assistant.name,
            content: assistant.content,
          },
        ]
      : []),
    ...agents.map((a) => ({ ...a, kind: 'agent' as const })),
  ]
  const total = subjects.length
  const selected = subjects.find((a) => a.id === selectedAgentId) ?? null
  // roving tab stop: exactly one tab is tabbable — the selected one, or the
  // first when nothing is selected (the assistant when present)
  const rovingId = selected ? selected.id : subjects[0]!.id

  const onTabClick = (agent: AgentDockAgent) => (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault()
    requestActivate(agent)
  }

  // one activation = one selection ask; while collapsed it also asks expansion
  // once (desktop spec §2 / §6-5: activating an agent tab opens its panel)
  const requestActivate = (agent: AgentDockAgent): void => {
    onSelectAgent?.(agent.id)
    if (!open) onExpand?.()
  }

  // leaving the panel area clears the hand-off flag — unless the panel is being
  // hidden right now (the blur caused by the close itself must not clear it)
  const onContentBlur = (event: FocusEvent<HTMLDivElement>): void => {
    if (contentRef.current?.hidden) return
    const next = event.relatedTarget as Node | null
    if (!next || !contentRef.current?.contains(next)) focusWasInPanel.current = false
  }

  const onToggleClick = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault()
    if (open) onCollapse?.()
    else onExpand?.()
  }

  // one collapsed tab: rectangular, non-overlapping (DESIGN §4.1). The height
  // split of the rail is pure CSS (see styles.css) keyed on data-rail-mode.
  const renderTab = (subject: Subject): React.ReactElement => {
    const activeCount = subject.activeCount ?? 0
    // the selected tab points at the pane that shows it: this component's own
    // pane, or the caller's external assistant panel in wiring mode
    const externalBody =
      assistant?.external === true && typeof assistant.bodyId === 'string' ? assistant.bodyId : null
    const controlsId = selected
      ? selected.kind === 'assistant' && externalBody !== null
        ? externalBody
        : panelId
      : undefined
    return (
      <button
        key={subject.id}
        type="button"
        role="tab"
        id={tabId(subject.id)}
        className="agent-dock-tab"
        data-agent-tab={subject.id}
        data-agent-tab-kind={subject.kind}
        aria-selected={subject.id === selectedAgentId ? 'true' : 'false'}
        aria-controls={controlsId}
        tabIndex={subject.id === rovingId ? 0 : -1}
        aria-label={names.tab({ name: subject.name, activeCount })}
        title={names.tab({ name: subject.name, activeCount })}
        onClick={onTabClick(subject)}
      >
        <span className="agent-dock-tab-name">{subject.name}</span>
        {activeCount > 0 && (
          <span
            className="agent-dock-tab-badge"
            role="img"
            aria-label={names.activeCount(activeCount)}
          >
            {activeCount}
          </span>
        )}
      </button>
    )
  }

  // APG vertical tablist: Up/Down (and Left/Right) move between tabs with
  // wrap-around, Home/End jump to the first/last. Automatic activation — the
  // press MOVES FOCUS and asks the caller once; the rendered selection still
  // follows props only (never self-selects).
  const onRailKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target =
      event.target instanceof HTMLElement ? event.target.closest('[data-agent-tab]') : null
    const currentId = target?.getAttribute('data-agent-tab')
    if (!currentId) return
    const index = subjects.findIndex((a) => a.id === currentId)
    if (index < 0) return
    if (event.key === 'Enter' || event.key === ' ') {
      // explicit activation of the focused tab; preventDefault suppresses the
      // button's native click activation so the ask never doubles
      event.preventDefault()
      requestActivate(subjects[index]!)
      return
    }
    let next: number
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowRight':
        next = (index + 1) % subjects.length
        break
      case 'ArrowUp':
      case 'ArrowLeft':
        next = (index - 1 + subjects.length) % subjects.length
        break
      case 'Home':
        next = 0
        break
      case 'End':
        next = subjects.length - 1
        break
      default:
        return
    }
    event.preventDefault()
    // DOM order is the subject order (assistant first), so node [next] is subjects[next]
    const tab = event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-agent-tab]')[next]
    tab?.focus()
    requestActivate(subjects[next]!)
  }

  return (
    <div className="agent-dock-tabs" data-agent-dock-tabs="" data-agent-open={open ? 'true' : 'false'}>
      <button
        ref={toggleRef}
        type="button"
        className="agent-dock-toggle"
        data-agent-dock-toggle=""
        aria-expanded={open}
        aria-controls={contentId}
        aria-label={names.dockToggle(open)}
        title={names.dockToggle(open)}
        onClick={onToggleClick}
      >
        {names.dockToggle(open)}
      </button>
      {/* the collapsed rail stays visible and operable (desktop spec §2/§6-5):
          the tablist lives outside the hidden panel area */}
      <div
        className="agent-dock-tabs-rail"
        role="tablist"
        aria-orientation="vertical"
        aria-label={names.tabList}
        data-total={total}
        data-rail-mode={total > 5 ? 'scroll' : 'even'}
        data-assistant={assistant ? 'true' : 'false'}
        onKeyDown={onRailKeyDown}
      >
        {/* §4.1: the AI assistant tab is always first; the agent tabs follow
            in the caller's supplied first-access order */}
        {assistant && renderTab(subjects[0]!)}
        {/* the agent tabs live in their own region so that, at 6+ totals,
            ONLY they scroll while the assistant stays pinned (§4.2). Always
            mounted: crossing the 5→6 boundary must not remount tabs (stable
            DOM — keyboard focus and ids survive a live count change). */}
        <div className="agent-dock-tabs-scroll" data-agent-scroll="" role="presentation">
          {subjects.slice(assistant ? 1 : 0).map(renderTab)}
        </div>
      </div>
      {/* always mounted: collapsing the dock must not drop its content */}
      <div
        className="agent-dock-content"
        id={contentId}
        data-agent-dock-content=""
        hidden={!open}
        ref={contentRef}
        onFocus={() => {
          focusWasInPanel.current = true
        }}
        onBlur={onContentBlur}
      >
        {selected && !(selected.kind === 'assistant' && assistant?.external === true) && (
          <section
            className="agent-dock-pane"
            id={panelId}
            role="tabpanel"
            aria-labelledby={tabId(selected.id)}
            tabIndex={0}
            data-agent-pane=""
            data-readonly="true"
          >
            {/* the content body is keyed by subject: a selection change swaps
                it IN PLACE and re-triggers the §5.1 content fade, while the
                pane section above never remounts (one panel, content change
                only — verified in tests/agent-dock-geometry.test.ts) */}
            <div className="agent-dock-pane-body" data-agent-pane-body="" key={selected.id}>
              <div className="agent-dock-pane-title">{selected.name}</div>
              {selected.kind === 'agent' ? (
                <>
                  <p className="agent-dock-pane-row">
                    {names.activeCount(selected.activeCount ?? 0)}
                  </p>
                  {selected.statusText && (
                    <p className="agent-dock-pane-row">{selected.statusText}</p>
                  )}
                </>
              ) : (
                // the assistant pane: the caller's own slot (the existing AI
                // assistant chat — a later wiring decision). Without a slot the
                // pane is the name alone: nothing is invented here.
                selected.content
              )}
            </div>
          </section>
        )}
      </div>
    </div>
  )
}
