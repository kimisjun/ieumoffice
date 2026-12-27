import type { Editor } from '@tiptap/react'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { BLANK_BULLET_NUM_ID, BLANK_ORDERED_NUM_ID } from '@genoffice/docx-engine'
import type { McpCommandMessage, McpCommandResult, McpRunState, McpRunSummary } from '../shared/ipc'
import {
  isAuthoritativeConnectionId,
  type ExternalConnectionEndReport,
  type ExternalDocumentAccessReport,
} from './agent-dock/agent-dock-store'
import { executeTool, markDocSeen } from './ai/tools'
import { captureRollbackSnapshot } from './ai/rollback-snapshot'
import { findNumId, type NumIds } from './ai/protocol'
import { save, type FileActionContext } from './file-actions'

/**
 * MCP bridge (renderer half).
 *
 * The shell main process pushes editor commands over `docs:mcp-command`; this
 * module runs them against the *live* Tiptap editor so an external agent drives
 * the same visible editor the built-in agent does, then reports the outcome
 * back on `docs:mcp-result`. Command execution is serialized so a burst cannot
 * interleave two edits into one document.
 *
 * The executors are the built-in agent's own (`executeTool`), so external edits
 * inherit the same parsing, atomicity, formatting rules and stale-index guard.
 *
 * C03: every request is attributed to its work unit (run), document and calling
 * party. A client that conveys work start/end groups its calls under one run id;
 * a client that cannot gets one work per call (an atomic batch is one work, and
 * separate calls are never guess-grouped). Reads and dry-runs record no change
 * and register no rollback snapshot — that happens once, before the work's
 * first real change, through the existing snapshot function.
 */

export interface McpBridgeDeps {
  /** live file-action context (refreshed every render by App) */
  getCtx: () => FileActionContext
  /**
   * C03: the document identity recorded in work receipts. Defaults to the
   * context document's file path (one bridge serves one document).
   */
  documentId?: () => string
  /**
   * C03: called whenever a work receipt is created or moves state — the seam a
   * document-owned log (C04) binds to. The receipt object is live; its
   * `snapshot` is the work's single rollback point once registered.
   */
  onRun?: (receipt: ExternalRunReceipt) => void
  /**
   * U02 (external-agent dock, read-only candidate): the document INSTANCE
   * epoch (generation) every access fact is bound to — captured when a request
   * starts. Absent = requests are unbound and no access is ever reported
   * (fail-closed).
   */
  documentEpoch?: () => string
  /**
   * U02: the exact external-access seam of the agent dock. Called only at the
   * RESULT COMPLETION of a SUCCESSFUL request that reads or changes this
   * document (a denied/failed request reports nothing), only under a real
   * shell-issued connection id (the `anonymous` fallback attribution is never
   * identity), and bound to the instance epoch the request started on.
   */
  onDocumentAccess?: (report: ExternalDocumentAccessReport) => void
  /** U02: bridge teardown ends this document's live connections (history stays) */
  onConnectionEnd?: (report: ExternalConnectionEndReport) => void
}

/** C03: one external work unit's record — what its results are attributed to */
export interface ExternalRunReceipt {
  /** work unit id (client-conveyed, or `call:<requestId>` for a single-call work) */
  runId: string
  /** the calling party — the client connection the work arrived on */
  connectionId: string
  /** the document the work is bound to */
  documentId: string
  /** every tool request that formed this work (its request trail) */
  requestIds: string[]
  state: McpRunState
  /** real changes that landed (one per mutating call; reads/dry-runs never count) */
  changes: number
  /** requests of this work that failed */
  failures: number
  /** the existing rollback snapshot registered once before the first real change */
  snapshot: ProseMirrorNode | null
  /**
   * C04U (R9-01): the individual request's call object — the immutable
   * identity handed from the executing request to the receipt, so the
   * document-owned log adopts exactly this request's own tagged dispatch and
   * nothing else (never another work's unclaimed evidence). Cleared at every
   * request start and on cancellation: a receipt that executes nothing
   * carries no identity and adopts nothing.
   */
  dispatch?: unknown
}

function runSummary(receipt: ExternalRunReceipt): McpRunSummary {
  return {
    runId: receipt.runId,
    connectionId: receipt.connectionId,
    documentId: receipt.documentId,
    state: receipt.state,
    changes: receipt.changes,
  }
}

interface RunRecord {
  receipt: ExternalRunReceipt
  /** a general client's single-call work: closes when its call ends */
  auto: boolean
  closed: boolean
}

interface RunBegin {
  record: RunRecord | null
  /** set when the named work already finished: the request is refused */
  refused?: string
}

interface RunRecorder {
  begin(message: McpCommandMessage, mutating: boolean): RunBegin
  /** a real change landed on this work */
  land(record: RunRecord): void
  /** a request of this work failed (a change may still have landed) */
  fail(record: RunRecord, landed: boolean): void
  closeByOutcome(record: RunRecord, ok: boolean): void
  cancel(record: RunRecord): void
  /** bridge teardown: abandon every open work */
  cancelOpen(): void
}

function createRunRecorder(options: {
  documentId: () => string
  onRun?: (receipt: ExternalRunReceipt) => void
}): RunRecorder {
  const records = new Map<string, RunRecord>()
  const keyOf = (connectionId: string, runId: string): string => `${connectionId}\u0000${runId}`
  const emit = (receipt: ExternalRunReceipt): void => {
    options.onRun?.(receipt)
  }
  const fresh = (message: McpCommandMessage, runId: string, auto: boolean): RunRecord => {
    const receipt: ExternalRunReceipt = {
      runId,
      connectionId: typeof message.connectionId === 'string' ? message.connectionId : 'anonymous',
      documentId: options.documentId(),
      requestIds: [],
      state: 'started',
      changes: 0,
      failures: 0,
      snapshot: null,
    }
    const record: RunRecord = { receipt, auto, closed: false }
    records.set(keyOf(receipt.connectionId, runId), record)
    emit(receipt)
    return record
  }
  return {
    begin(message, mutating) {
      const runId =
        typeof message.runId === 'string' && message.runId.length > 0 ? message.runId : null
      if (runId === null) {
        // general client: one atomic call is one work — and a read or dry-run
        // is not work at all (no change card can come from one)
        if (!mutating) return { record: null }
        return { record: fresh(message, `call:${message.requestId}`, true) }
      }
      const existing = records.get(keyOf(connectionOf(message), runId))
      if (existing) {
        if (existing.closed) {
          // a finished work takes no more requests: never silently merge two
          // works under one id (work attribution must not mix)
          return {
            record: existing,
            refused:
              `the work "${runId}" is already finished (state "${existing.receipt.state}"); ` +
              'start a new work id for further requests',
          }
        }
        return { record: existing }
      }
      return { record: fresh(message, runId, false) }
    },
    land(record) {
      if (record.closed) return
      record.receipt.changes += 1
      record.receipt.state = 'changed'
      emit(record.receipt)
    },
    fail(record, landed) {
      if (record.closed) return
      record.receipt.failures += 1
      if (landed) {
        record.receipt.changes += 1
        record.receipt.state = 'changed'
      }
      emit(record.receipt)
    },
    closeByOutcome(record, ok) {
      if (record.closed) return
      record.closed = true
      record.receipt.state = ok
        ? 'completed'
        : record.receipt.changes > 0
          ? 'partially-applied'
          : 'failed'
      emit(record.receipt)
    },
    cancel(record) {
      if (record.closed) return
      record.closed = true
      record.receipt.state = 'cancelled'
      // a cancel executes nothing: its receipt carries no call identity
      record.receipt.dispatch = undefined
      emit(record.receipt)
    },
    cancelOpen() {
      for (const record of records.values()) {
        if (!record.closed) {
          record.closed = true
          record.receipt.state = 'cancelled'
          // teardown cancels execute nothing: no call identity, no adoption
          record.receipt.dispatch = undefined
          emit(record.receipt)
        }
      }
    },
  }
}

function connectionOf(message: McpCommandMessage): string {
  return typeof message.connectionId === 'string' ? message.connectionId : 'anonymous'
}

function numIdsFor(ctx: FileActionContext): NumIds {
  const blocks = ctx.doc?.parsed.blocks ?? []
  const isBlank = ctx.doc?.isBlank === true
  return {
    bullet: findNumId(blocks, 'bullet') ?? (isBlank ? BLANK_BULLET_NUM_ID : null),
    ordered: findNumId(blocks, 'ordered') ?? (isBlank ? BLANK_ORDERED_NUM_ID : null),
  }
}

/** the payload shapes this bridge accepts per command (validated by the executors) */
interface InsertContentInput {
  html: string
  afterBlockIndex?: number
}
interface ReplaceBlocksInput {
  startBlockIndex: number
  endBlockIndex: number
  html: string
}
interface ApplyOpsInput {
  ops: unknown[]
  dryRun?: boolean
}
interface InsertPictureInput {
  url: string
  afterBlockIndex?: number
  width?: number | string
  height?: number | string
  float?: unknown
  altText?: string
}
interface ReadBlocksInput {
  startBlockIndex: number
  endBlockIndex: number
  offset?: number
}

/** mirror of AiPanel's clearAiHighlights: auto-accept the external edit, keeping undo history */
function clearAiChangedFlags(editor: Editor): void {
  const view = editor.view
  let tr = view.state.tr
  let touched = false
  view.state.doc.forEach((node, offset) => {
    if (node.attrs.aiChanged) {
      tr = tr.setNodeMarkup(offset, undefined, { ...node.attrs, aiChanged: false })
      touched = true
    }
  })
  if (!touched) return
  tr = tr.setMeta('addToHistory', false)
  view.dispatch(tr)
  markDocSeen(editor)
}

/**
 * C02 (G-B): the document revision one bridge observes. Every content change —
 * a user edit, an AI edit, another connection's write, the document being
 * replaced in this tab — produces a new ProseMirror document node, so the
 * counter advances exactly when the content moved on (a selection-only change
 * keeps the node identical, as the rollback freeze relies on too). Reads report
 * the current revision and writes carry the revision their caller last saw;
 * that per-request check is what the shared stale-index baseline cannot do,
 * because any other reader refreshes that baseline for everyone.
 */
interface RevisionTracker {
  doc: unknown
  revision: number
}

function createRevisionTracker(): RevisionTracker {
  return { doc: undefined, revision: 0 }
}

function revisionOf(tracker: RevisionTracker, editor: Editor): number {
  const doc = editor.state.doc
  if (doc !== tracker.doc) {
    tracker.doc = doc
    tracker.revision += 1
  }
  return tracker.revision
}

/** the live selection range a binding records (empty selection records its caret) */
export interface SelectionBinding {
  from: number
  to: number
  empty: boolean
  text: string
}

function selectionOf(editor: Editor): SelectionBinding {
  const { from, to, empty } = editor.state.selection
  return { from, to, empty, text: empty ? '' : editor.state.doc.textBetween(from, to, ' ') }
}

/** the pre-change evidence a write reports: what it bound to before mutating */
function captureBinding(
  editor: Editor,
  revision: number,
): { preChange: unknown; selection: SelectionBinding; revision: number } {
  return { preChange: editor.state.doc.toJSON(), selection: selectionOf(editor), revision }
}

/**
 * C03: the work's rollback point, registered through the existing snapshot
 * function exactly once — before the first real change. Every later call of the
 * same work reuses it (a second capture would move the rollback point past the
 * work's own first edit).
 */
function registerRunSnapshot(receipt: ExternalRunReceipt | null, editor: Editor): void {
  if (!receipt || receipt.snapshot) return
  receipt.snapshot = captureRollbackSnapshot(editor)
}

/**
 * The executors are shared with the in-app agent, whose tool set includes
 * `get_document_context`. That name does not exist on the MCP surface, where the
 * same readout is `read_document` — so hinting at it would send an external
 * agent chasing a tool it cannot call. Rename the reference on the way out.
 */
function mcpErrorText(output: string): string {
  return output.replaceAll('get_document_context', 'read_document')
}

/** C03: whether this request intends a real document change */
function isMutatingCommand(command: McpCommandMessage['command'], payload: unknown): boolean {
  return (
    command === 'insert_content' ||
    command === 'replace_blocks' ||
    command === 'insert_picture' ||
    (command === 'apply_ops' && (payload as ApplyOpsInput | undefined)?.dryRun !== true)
  )
}

async function executeRun(
  deps: McpBridgeDeps,
  tracker: RevisionTracker,
  message: Pick<McpCommandMessage, 'command' | 'payload' | 'expectedRevision'>,
  receipt: ExternalRunReceipt | null,
): Promise<unknown> {
  const { command, payload } = message
  const ctx = deps.getCtx()
  const editor = ctx.editor
  if (!editor || !ctx.doc) throw new Error('the document is not ready')
  const currentRevision = revisionOf(tracker, editor)
  const mutating = isMutatingCommand(command, payload)
  // C04U (R9-01): the executing request's own call identity rides the receipt
  // from the executor to the document-owned log — the receipt is what
  // attributes a change to exactly this request's dispatch
  const exec = (call: Parameters<typeof executeTool>[1]): ReturnType<typeof executeTool> => {
    if (receipt) receipt.dispatch = call
    return executeTool(editor, call, numIdsFor(ctx))
  }
  // C02 (G-B) per-request revision verification: a mutating request bound to a
  // revision the document has moved on from is refused BEFORE anything changes,
  // so a write based on an old state never lands (the document stays as it is).
  if (
    mutating &&
    message.expectedRevision !== undefined &&
    message.expectedRevision !== currentRevision
  ) {
    throw new Error(
      `the document has changed since the revision this write was bound to (expected revision ` +
        `${message.expectedRevision}, current revision ${currentRevision}); read_document again ` +
        'to bind the current state, then retry',
    )
  }

  switch (command) {
    case 'insert_content': {
      const input = (payload ?? {}) as InsertContentInput
      if (typeof input.html !== 'string') throw new Error('insert_content requires "html"')
      // The shared executor clamps an out-of-range afterBlockIndex to the last
      // block, so a mistyped index quietly inserts somewhere unintended while
      // replace_blocks rejects the same mistake. Reject it here too — the
      // in-app agent keeps the clamping behavior it was built around.
      if (input.afterBlockIndex !== undefined) {
        const last = editor.state.doc.childCount - 1
        if (!Number.isInteger(input.afterBlockIndex) || input.afterBlockIndex < -1) {
          throw new Error(`afterBlockIndex must be an integer >= -1 (got ${input.afterBlockIndex})`)
        }
        if (input.afterBlockIndex > last) {
          throw new Error(
            `afterBlockIndex ${input.afterBlockIndex} is out of range (valid: -1..${last}); ` +
              'call read_document for fresh block indexes',
          )
        }
      }
      registerRunSnapshot(receipt, editor)
      const bound = captureBinding(editor, currentRevision)
      const outcome = await exec({ id: 'mcp', name: 'insert_content', input: { ...input } })
      if (outcome.isError) throw new Error(mcpErrorText(outcome.output))
      clearAiChangedFlags(editor)
      return {
        summary: outcome.summary,
        mutated: outcome.mutated,
        ...bound,
        revisionAfter: revisionOf(tracker, editor),
      }
    }

    case 'replace_blocks': {
      const input = (payload ?? {}) as ReplaceBlocksInput
      if (typeof input.html !== 'string') throw new Error('replace_blocks requires "html"')
      registerRunSnapshot(receipt, editor)
      const bound = captureBinding(editor, currentRevision)
      const outcome = await exec({ id: 'mcp', name: 'replace_blocks', input: { ...input } })
      if (outcome.isError) throw new Error(mcpErrorText(outcome.output))
      clearAiChangedFlags(editor)
      return {
        summary: outcome.summary,
        mutated: outcome.mutated,
        ...bound,
        revisionAfter: revisionOf(tracker, editor),
      }
    }

    case 'apply_ops': {
      const input = (payload ?? {}) as ApplyOpsInput
      // Route through executeTool rather than executeOps: the wrapper is what
      // refuses a block-indexed batch after the user edited the document (the
      // stale-index guard) and supplies numbering ids, so an external batch
      // behaves exactly like the built-in agent's.
      if (input.dryRun !== true) registerRunSnapshot(receipt, editor)
      const bound = input.dryRun === true ? undefined : captureBinding(editor, currentRevision)
      const outcome = await exec({
        id: 'mcp',
        name: 'apply_ops',
        input: { ops: input.ops, ...(input.dryRun === true ? { dryRun: true } : {}) },
      })
      if (outcome.isError) throw new Error(mcpErrorText(outcome.output))
      if (input.dryRun !== true) clearAiChangedFlags(editor)
      return {
        summary: outcome.summary,
        output: outcome.output,
        mutated: outcome.mutated,
        // a dry run reads state, it does not bind a pre-change one
        ...(bound ?? { revision: currentRevision, selection: selectionOf(editor) }),
        revisionAfter: revisionOf(tracker, editor),
      }
    }

    case 'insert_picture': {
      const input = (payload ?? {}) as InsertPictureInput
      // The shared executor validates the url scheme, the block-index range, the
      // size fields and the float spec, and fetches the image exactly like the
      // built-in agent's insert_picture (its stale-index guard applies too).
      registerRunSnapshot(receipt, editor)
      const bound = captureBinding(editor, currentRevision)
      const outcome = await exec({ id: 'mcp', name: 'insert_picture', input: { ...input } })
      if (outcome.isError) throw new Error(mcpErrorText(outcome.output))
      clearAiChangedFlags(editor)
      return {
        summary: outcome.summary,
        mutated: outcome.mutated,
        ...bound,
        revisionAfter: revisionOf(tracker, editor),
      }
    }

    case 'read_document': {
      const outcome = await exec({ id: 'mcp', name: 'get_document_context', input: {} })
      if (outcome.isError) throw new Error(mcpErrorText(outcome.output))
      // G-B: a read reports the state a later write can bind to — the pre-save
      // content (unsaved edits included, in `text`), the selection range and
      // the revision.
      return { text: outcome.output, revision: currentRevision, selection: selectionOf(editor) }
    }

    case 'read_blocks': {
      const input = (payload ?? {}) as ReadBlocksInput
      // The shared executor enforces the range, the read cap and the paging
      // offset, and marks the document seen on success — the same freshness
      // baseline read_document establishes for index-addressed writes.
      const outcome = await exec({
        id: 'mcp',
        name: 'read_blocks',
        input: {
          startBlockIndex: input.startBlockIndex,
          endBlockIndex: input.endBlockIndex,
          ...(input.offset === undefined ? {} : { offset: input.offset }),
        },
      })
      if (outcome.isError) throw new Error(mcpErrorText(outcome.output))
      return { text: outcome.output, revision: currentRevision }
    }

    case 'save_document': {
      const input = (payload ?? {}) as { path?: string; overwrite?: boolean }
      if (typeof input.path !== 'string' || !input.path) {
        throw new Error('save_document requires an absolute "path"')
      }
      let reason = ''
      const ok = await save(ctx, false, true, undefined, {
        path: input.path,
        overwrite: input.overwrite === true,
        onError: (message) => (reason = message),
      })
      if (!ok) throw new Error(reason || 'the document could not be saved')
      return { ok: true, path: input.path }
    }

    default: {
      const unreachable: never = command
      throw new Error(`unknown MCP command: ${String(unreachable)}`)
    }
  }
}

/**
 * U02 (external-agent dock, read-only candidate): the bridge's half of the
 * dock's fact seam. It reports only what this bridge actually OBSERVED — a
 * successful read/change of THIS document under an authoritative connection
 * id — and never derives identity from anything the client sent: the
 * `anonymous` fallback attribution is not identity, so those requests report
 * nothing at all. Failures, refusals and cancel markers report nothing (a
 * denied access opens nothing).
 *
 * U02R lifecycle: the per-session terminal relay (the shell's
 * `docs:mcp-connection-end`) ends exactly the connection it names — bound to
 * the LATEST instance epoch that connection touched (a stale first epoch
 * across a document swap would leave the new instance's presence unclosed),
 * a terminal is reported exactly once (a terminal id is never revived), and a
 * completion landing AFTER its connection's terminal is rejected before it
 * could ever open presence again.
 */
interface AccessReporter {
  report(message: McpCommandMessage, documentEpoch: string, mutating: boolean): void
  /** one session's actual close ends its connection here (fail-closed) */
  end(connectionId: string, reason: ExternalConnectionEndReport['reason']): void
  /** bridge teardown: every connection this document saw ends (history stays) */
  endAll(): void
}

interface SeenConnection {
  /** the LATEST instance epoch this connection's accesses touched */
  documentEpoch: string
  /** its terminal is already reported — the id is never revived */
  ended: boolean
}

function createAccessReporter(deps: McpBridgeDeps): AccessReporter {
  /** connection id → its latest-touched instance epoch and terminal state */
  const seen = new Map<string, SeenConnection>()
  return {
    report(message, documentEpoch, mutating) {
      const emit = deps.onDocumentAccess
      const connectionId = message.connectionId
      if (!emit) return
      if (!isAuthoritativeConnectionId(connectionId)) return
      if (documentEpoch === '') return
      const prior = seen.get(connectionId)
      // reject late completion after terminal: this id already closed and is
      // never revived (a reconnect gets a fresh id)
      if (prior?.ended) return
      // latest applicable epoch: every accepted access refreshes the epoch the
      // connection's close will be bound to (never the stale first one)
      seen.set(connectionId, { documentEpoch, ended: false })
      emit({
        connectionId,
        documentKey: documentEpoch,
        documentEpoch,
        ok: true,
        access: mutating ? 'work' : 'read',
      })
    },
    end(connectionId, reason) {
      const emit = deps.onConnectionEnd
      if (!emit) return
      if (!isAuthoritativeConnectionId(connectionId)) return
      const prior = seen.get(connectionId)
      // fail-closed: a terminal for a connection this document never saw
      // reports nothing — and one already ended is never reported twice
      if (!prior || prior.ended) return
      seen.set(connectionId, { ...prior, ended: true })
      emit({
        connectionId,
        reason,
        documentKey: prior.documentEpoch,
        documentEpoch: prior.documentEpoch,
      })
    },
    endAll() {
      const emit = deps.onConnectionEnd
      if (!emit) return
      for (const [connectionId, entry] of seen) {
        if (entry.ended) continue
        emit({
          connectionId,
          reason: 'disconnect',
          documentKey: entry.documentEpoch,
          documentEpoch: entry.documentEpoch,
        })
      }
      seen.clear()
    },
  }
}

/**
 * C03: one request's whole life — join (or open) its work, run the command,
 * then move the work's lifetime according to what happened. Every outcome,
 * success or failure, carries the run summary so callers see what their edit is
 * attributed to.
 */
async function runCommand(
  deps: McpBridgeDeps,
  tracker: RevisionTracker,
  recorder: RunRecorder,
  reporter: AccessReporter,
  message: McpCommandMessage,
): Promise<McpCommandResult> {
  const requestId = message.requestId
  const mutating = isMutatingCommand(message.command, message.payload)
  // U02: the instance epoch this request STARTED on — the binding every later
  // access fact carries (a fact bound to a superseded instance is dropped by
  // the store's stale-epoch gate, never re-attributed to the new one)
  const documentEpochAtStart = deps.documentEpoch?.() ?? ''
  const ctx = deps.getCtx()
  const editor = ctx.editor
  const revisionBefore = editor && ctx.doc ? revisionOf(tracker, editor) : null
  const begun = recorder.begin(message, mutating)
  const record = begun.record
  const receipt = record?.receipt ?? null
  if (begun.refused !== undefined) {
    return {
      requestId,
      ok: false,
      error: begun.refused,
      ...(receipt ? { run: runSummary(receipt) } : {}),
    }
  }
  if (receipt) receipt.requestIds.push(requestId)
  // C04U (R9-01): this request starts with no call identity — only a call it
  // actually executes may ride the receipt (a cancel executes nothing)
  if (receipt) receipt.dispatch = undefined
  try {
    if (message.runEnd === 'cancel' && record) {
      // a cancel marker executes nothing: cancelling a work must never be able
      // to change the document it is abandoning
      recorder.cancel(record)
      return {
        requestId,
        ok: true,
        result: { cancelled: true, run: runSummary(receipt!) },
        run: runSummary(receipt!),
      }
    }
    const result = await executeRun(deps, tracker, message, receipt)
    // U02: the RESULT COMPLETION of a successful read/change of THIS document
    // is the dock's external access event — denied/failed requests and cancel
    // markers never reach here (they report nothing: a denied access opens
    // nothing), and save_document (no read, no document change) is not an
    // access of the live document
    if (message.command === 'read_document' || message.command === 'read_blocks' || mutating) {
      reporter.report(message, documentEpochAtStart, mutating)
    }
    if (record) {
      // a real change landed only when the executor says so — reads, dry-runs
      // and no-op batches stay at zero changes
      if (mutating && (result as { mutated?: boolean }).mutated === true) recorder.land(record)
      if (message.runEnd === 'complete') recorder.closeByOutcome(record, true)
      if (record.auto) recorder.closeByOutcome(record, true)
    }
    return {
      requestId,
      ok: true,
      result: receipt
        ? { ...(result as Record<string, unknown>), run: runSummary(receipt) }
        : result,
      ...(receipt ? { run: runSummary(receipt) } : {}),
    }
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    if (record) {
      // an errored call can still have changed the document (a partially
      // applied batch): the revision moving on is the evidence
      const landed =
        mutating &&
        revisionBefore !== null &&
        revisionOf(tracker, editor as Editor) !== revisionBefore
      recorder.fail(record, landed)
      if (message.runEnd === 'complete') recorder.closeByOutcome(record, false)
      if (record.auto) recorder.closeByOutcome(record, false)
    }
    return {
      requestId,
      ok: false,
      error: text,
      ...(receipt ? { run: runSummary(receipt) } : {}),
    }
  }
}

/**
 * A fresh tab boots asynchronously (`newFile()` calls setContent, then setDoc),
 * so a command that lands before `doc` exists would be wiped by that blank
 * reset. Wait for the loaded document before announcing readiness.
 *
 * The wait never stops retrying, only slows down: a tab that gave up while its
 * renderer was still booting would look fine in the UI yet stay unaddressable
 * over MCP for the rest of its life, because readiness is announced exactly
 * once and never re-derived.
 */
const READY_POLL_MS = 50
const READY_SLOW_POLL_MS = 1_000
const READY_FAST_WINDOW_MS = 20_000

async function announceWhenLoaded(
  deps: McpBridgeDeps,
  signal: () => void,
  isCancelled: () => boolean,
): Promise<void> {
  const startedAt = Date.now()
  for (;;) {
    if (isCancelled()) return
    const ctx = deps.getCtx()
    if (ctx?.editor && ctx.doc) {
      signal()
      return
    }
    const slow = Date.now() - startedAt > READY_FAST_WINDOW_MS
    await new Promise((resolve) => setTimeout(resolve, slow ? READY_SLOW_POLL_MS : READY_POLL_MS))
  }
}

/** Subscribe the live editor to MCP commands. Returns the unsubscribe function. */
export function installMcpBridge(deps: McpBridgeDeps): () => void {
  const desktop = window.desktop
  if (!desktop?.onMcpCommand || !desktop.reportMcpResult) return () => {}
  let cancelled = false
  let queue: Promise<void> = Promise.resolve()
  // one tracker per bridge (= per tab's renderer): the revision this document
  // instance has reached, independent of other tabs and other connections
  const tracker = createRevisionTracker()
  // C03: one work ledger per bridge — per document
  const recorder = createRunRecorder({
    documentId:
      deps.documentId ??
      (() => {
        const doc = deps.getCtx().doc
        return doc?.filePath ?? doc?.fileName ?? 'untitled'
      }),
    ...(deps.onRun ? { onRun: deps.onRun } : {}),
  })
  // U02: the agent-dock access seam — this bridge reports only what it saw
  const reporter = createAccessReporter(deps)
  // U02R: the per-session terminal relay — one session's actual close ends
  // exactly the connection it names; the reporter decides what this document
  // actually saw (fail-closed for strangers and repeats)
  const offConnectionEnd = desktop.onMcpConnectionEnd?.((message) => {
    if (!message || typeof message.connectionId !== 'string') return
    reporter.end(message.connectionId, message.reason === 'expiry' ? 'expiry' : 'disconnect')
  })
  const unsubscribe = desktop.onMcpCommand((message: McpCommandMessage) => {
    if (!message || typeof message.requestId !== 'string') return
    queue = queue.then(async () => {
      // runCommand reports its own failures with run attribution; this is the
      // last-resort net so an unexpected throw still answers the request
      let result: McpCommandResult
      try {
        result = await runCommand(deps, tracker, recorder, reporter, message)
      } catch (error) {
        result = {
          requestId: message.requestId,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }
      }
      desktop.reportMcpResult(result)
    })
  })
  // Let the shell know this tab can accept commands (device for targeted routing).
  void announceWhenLoaded(
    deps,
    () => desktop.signalMcpReady?.(),
    () => cancelled,
  )
  return () => {
    cancelled = true
    // C03: the document is going away — no open work survives its document
    recorder.cancelOpen()
    // U02: the document's live connections end with it (its history stays)
    reporter.endAll()
    offConnectionEnd?.()
    unsubscribe()
  }
}
