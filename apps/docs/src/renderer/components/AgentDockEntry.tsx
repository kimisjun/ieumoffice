/**
 * U01 external-agent rocket entry (candidate/u02-docx-agent-dock, Lane B tracer).
 *
 * One rocket icon for every external agent (Hermes, Claude Code, …), separate
 * from the existing AI assistant — the existing AI UI is never replaced or
 * merged (spec 1). Named optional inputs only; the live agent state comes from
 * the shared dock state (Lane A) later, so nothing here invents event data:
 *
 *  - `hasAgentAccess` — this document saw its first agent access (read counts).
 *    Absent/false renders nothing, so prior UI is unchanged for everyone else.
 *  - `activeAgentCount` — agents accessing right now (read + work). The count
 *    badge and the flight flames key on this alone; the rocket itself keys on
 *    `hasAgentAccess`, so a disconnected document keeps its log entry point
 *    with the flames and badge off (spec 1, "로켓 상태 표현"). The live count
 *    is spoken from the button's own accessible name/description (Chrome AX);
 *    the visible badge is its decorative echo (aria-hidden).
 *  - `onOpenAgentDock` — opens the existing left AI dock (App's useAiDock
 *    contract) directly, no intermediate menu (spec 1, "클릭 동작").
 */
import type { MouseEvent } from 'react'

export interface AgentDockEntryLabels {
  /** action name of the rocket button — the only thing spoken at history
   * (access ended); also the base of the active-state name below */
  openDock: string
  /** count phrase merged into the button's accessible name while agents are
   * active, e.g. "current agents accessing this document: N" — the count must
   * reach the BUTTON's own AX name/description, because a toolbar button is
   * announced from its own accessibility node (Chrome AX) */
  activeBadge: (count: number) => string
}

export interface AgentDockEntryProps {
  /** the document has seen at least one agent access (read included) */
  hasAgentAccess?: boolean
  /** agents accessing this document right now (read + work) */
  activeAgentCount?: number
  /** open the existing AI dock directly */
  onOpenAgentDock?: () => void
  /** localized names (Ribbon passes t()); defaults keep the button accessible without i18n */
  labels?: Partial<AgentDockEntryLabels>
}

const DEFAULT_LABELS: AgentDockEntryLabels = {
  openDock: 'Open the agent dock',
  activeBadge: (count) => `${count} agents accessing this document`,
}

export function AgentDockEntry({
  hasAgentAccess = false,
  activeAgentCount = 0,
  onOpenAgentDock,
  labels,
}: AgentDockEntryProps): React.ReactElement | null {
  if (!hasAgentAccess) return null
  const names: AgentDockEntryLabels = { ...DEFAULT_LABELS, ...labels }
  const active = activeAgentCount > 0
  // The button's own accessible name (and tooltip) is what Chrome's AX tree
  // exposes to screen readers: the action alone at history, the action plus
  // the CURRENT count while agents are active. The visible count badge is a
  // visual duplicate of this name, so it is decorative (aria-hidden) and can
  // never announce the count twice.
  const accessibleName = active
    ? `${names.openDock}, ${names.activeBadge(activeAgentCount)}`
    : names.openDock
  const onClick = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault()
    onOpenAgentDock?.()
  }
  return (
    <button
      type="button"
      data-agent-dock-entry=""
      className="agent-rocket"
      data-agent-active={active ? 'true' : 'false'}
      aria-label={accessibleName}
      title={accessibleName}
      onClick={onClick}
    >
      <svg
        className="agent-rocket-icon"
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M10 15 9 11c3-5 7-7 12-8-1 5-3 9-8 12l-3-1ZM9 11 5 12l-2 4 6-1m4 0-1 6 4-2 1-5" />
        <circle cx="15.5" cy="8.8" r="1.4" />
        {active && (
          <path
            className="agent-rocket-fire"
            stroke="var(--agent-rocket-flame)"
            d="m8 16-3 4 4-2m-3-1-3 4"
          />
        )}
      </svg>
      {active && (
        <span className="agent-rocket-badge" aria-hidden="true">
          {activeAgentCount}
        </span>
      )}
    </button>
  )
}
