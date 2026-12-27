/**
 * The DOCX left dock composition (U02 read-only candidate, 2026-11-23): the
 * external-agent dock area over the EXISTING AI assistant panel. Everything
 * here is a pure function of its props — the facts come from the store's
 * projection, the user actions are its own clicks and key presses.
 *
 * What this composition guarantees (the candidate's acceptance):
 *  - NO UI change before the first successful external access: with an empty
 *    projection the wrappers contribute no box (`display: contents`, pinned in
 *    styles.css) and AgentDockTabs renders nothing at all, so the existing AI
 *    panel lays out exactly as it always did.
 *  - the assistant body (`children`, the app's existing AiPanel) is mounted
 *    ONCE and never remounts — arming the dock and switching subjects only
 *    change visibility attributes, so the original assistant's chat draft and
 *    scroll survive (the hide mechanism is `visibility`, never `display:none`;
 *    display:none resets scroll in real browsers — pinned in the styles).
 *  - ONE panel at a time: the assistant body or exactly one agent pane, never
 *    both, never split.
 *  - the agent pane is READ-ONLY for reads: no chat input, no change card —
 *    the pane body is the agent's status rows (DESIGN §6 "읽기 전용 패널";
 *    conversation happens in the agent's own channel).
 */
import type { ReactNode } from 'react'
import { AgentDockTabs, type AgentDockAgent } from '../components/AgentDockTabs'
import type { ExternalAgentDockProjection } from './external-agent-dock-state'
import { agentTabId } from './agent-dock-store'
import type { AgentDockStrings } from './strings'

/** the reserved subject id of the existing AI assistant (DESIGN §4.1 tab #1) */
export const ASSISTANT_SUBJECT = 'assistant'

/** DOM id of the assistant body — the assistant tab's tabpanel */
export const ASSISTANT_BODY_ID = 'ai-assistant-body'

export interface AgentDockAreaProps {
  /** the dock's live view of this document (the store projection) */
  projection: ExternalAgentDockProjection
  /** whose body shows: ASSISTANT_SUBJECT or an agent tab id (caller-owned) */
  subject: string
  onSubjectChange: (id: string) => void
  strings: AgentDockStrings
  /** the existing AI assistant panel — mounted once, kept mounted forever */
  children: ReactNode
}

export function AgentDockArea({
  projection,
  subject,
  onSubjectChange,
  strings,
  children,
}: AgentDockAreaProps): React.ReactElement {
  const tabs: AgentDockAgent[] = projection.tabs.map((tab) => {
    const id = agentTabId(tab)
    return {
      id,
      name: tab.name ?? tab.agentKey,
      // the frozen projection carries live presence per tab (not a per-tab
      // connection count — identity vouching is still an open contract), so
      // the tab badge reads the live presence it has: 1 while accessing now
      activeCount: tab.active ? 1 : 0,
      statusText: tab.active ? strings.statusActive : strings.statusHistory,
    }
  })
  const armed = tabs.length > 0
  // a subject that no longer exists (its tab ended with a replaced document)
  // falls back to the assistant body — the composition never shows a blank
  const subjectId = tabs.some((tab) => tab.id === subject) ? subject : ASSISTANT_SUBJECT
  return (
    <div
      className="agent-dock-area"
      data-agent-dock-area=""
      data-agent-armed={armed ? 'true' : 'false'}
    >
      <AgentDockTabs
        {...(armed
          ? {
              assistant: {
                id: ASSISTANT_SUBJECT,
                name: strings.assistantName,
                external: true,
                bodyId: ASSISTANT_BODY_ID,
              },
            }
          : {})}
        agents={tabs}
        selectedAgentId={armed ? subjectId : null}
        onSelectAgent={onSubjectChange}
        // the agent pane area is the dock's disclosure: it shows exactly while
        // an agent subject is selected (one panel at a time, DESIGN §5)
        open={armed && subjectId !== ASSISTANT_SUBJECT}
        onExpand={() => {
          if (tabs.length > 0) onSubjectChange(tabs[0]!.id)
        }}
        onCollapse={() => onSubjectChange(ASSISTANT_SUBJECT)}
        labels={{
          tabList: strings.tabList,
          tab: strings.tab,
          activeCount: strings.activeCount,
          dockToggle: strings.dockToggle,
        }}
      />
      <div
        id={ASSISTANT_BODY_ID}
        className="ai-assistant-host"
        data-pane-visible={armed && subjectId !== ASSISTANT_SUBJECT ? 'false' : 'true'}
        {...(armed
          ? {
              role: 'tabpanel' as const,
              'aria-label': strings.assistantName,
              'aria-hidden': subjectId !== ASSISTANT_SUBJECT ? 'true' : undefined,
            }
          : {})}
      >
        {children}
      </div>
    </div>
  )
}
