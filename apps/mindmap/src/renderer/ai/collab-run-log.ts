/**
 * The editor-local record of the collaboration works that changed this open
 * map: one record per connection × run, each holding the ONE undo point the
 * existing editor history gives it (`MapTurn`) and settling its card
 * (`AiChangesState`) together with the body.
 *
 * This is an editor-local seam only, deliberately not exposed: no IPC
 * channel, no MCP tool, no transport or permission change comes with it. The
 * wiring that lets an external client (the in-app MCP bridge) begin a work,
 * apply edits through the existing tool functions (`editMap`, `writeMap`,
 * `setTopicImage` — never a raw file write), finish it and show its card is a
 * separate step, to be documented when it is built.
 *
 * What it guarantees for that wiring:
 * - one record per connectionId × runId, bound to this document instance at
 *   begin; a finished work refuses late calls instead of merging a new work
 *   under its id;
 * - one operation at a time on the document — a work's call, a restore, a
 *   work's close — so an outstanding call never overlaps a restore or another
 *   call, and the guard is always let go: when a call fails, and when a work
 *   finishes or is cancelled. The guard is held while a call or a restore
 *   runs, so nothing may come back into this log from inside one (no
 *   reentrancy): such a request would queue behind the very operation that
 *   holds the guard and never run. A cancel is cooperative — `finish(work,
 *   'cancel')` waits for the outstanding call instead of breaking it, closes
 *   the work once the call settles, and what the call landed before that
 *   stays on the record;
 * - a work never resurfaces behind another work: once another work's change
 *   lands after this one's last change, this work's calls are refused
 *   (`interleaved`) instead of landing where only the other work's undo point
 *   can reach — a restore would erase them silently — and a record whose undo
 *   point expired fails closed (`settled`) however its work reports it;
 * - reads and dry runs leave nothing behind — no record, no snapshot; a call
 *   that fails leaves nothing behind either when it failed before it changed
 *   anything, and when it failed after, the changes that landed go on the
 *   record with their undo point (the error itself always goes back to the
 *   caller untouched, and the work then closes as partially applied, never
 *   as a clean failure) — and a call that answers with an error result is no
 *   different: what landed goes on the record whether or not the result says
 *   `mutated`, the result itself goes back untouched, and the close is
 *   partially applied the same way;
 * - what a call landed is what moved on its turn during that call: the turn
 *   accumulates across the work's calls, so its older evidence is never
 *   counted again — an unchanged repeat leaves the record and its count
 *   untouched;
 * - the rollback point is registered once, before the work's first real
 *   change, and every later call of the same work reuses it;
 * - taking a work back goes through the existing undo (`revertTurn`), so a
 *   sheet comes back as its own source tree — boundaries, summaries and keys
 *   the editor does not show included — and a map nothing changed saves as
 *   the file's own bytes;
 * - cards move with the body: reverting a work takes every later applied work
 *   back with it, newest first (the existing `revertChain` rule), each card
 *   settles as 'reverted' or 'partial' by its own undo result, and a settled
 *   card is never relabeled — except a 'partial' one whose remaining content
 *   an earlier full restore actually took back (kind for kind, sheet for
 *   sheet); a settled record is never asked for again. Only the newest
 *   `KEPT_RUNS` points are kept.
 */
import type { AiChangesState } from '@genoffice/ui'
import { MapTurn } from './map-tools'
import { addRun, revertChain, revertsLater, settleRuns, type RunChange } from './run-changes'

/** Who called, and under which run: a work unit's identity. */
export interface CollabWorkId {
  readonly connectionId: string
  readonly runId: string
}

/** A work as it begins: its identity plus the document it is bound to. */
export interface CollabWorkTarget extends CollabWorkId {
  readonly documentId: string
}

/** A work's lifetime, as the work units report it. */
export type CollabWorkState =
  'started' | 'changed' | 'completed' | 'failed' | 'cancelled' | 'partially-applied'

/** How a work closes. */
export type CollabOutcome = 'complete' | 'fail' | 'cancel'

export type CollabRefusalReason =
  /** no such work on this document instance */
  | 'unknown-work'
  /** the work began on another document */
  | 'foreign-document'
  /** the work is open already: one record per work */
  | 'already-open'
  /** the work is closed: a finished work takes no late requests */
  | 'finished'
  /** the card is settled or its undo point expired: never relabeled */
  | 'settled'
  /** another work changed the document after this one's last change: this
   * work cannot change again without interleaving under that work's undo */
  | 'interleaved'

export interface CollabRefusal {
  readonly ok: false
  readonly reason: CollabRefusalReason
}

/** One record, as the changes card shows it. Only works that changed something have one. */
export interface CollabRecord {
  readonly work: CollabWorkId
  readonly state: CollabWorkState
  readonly card: AiChangesState
  /** how many topics the work added or changed */
  readonly count: number
}

interface WorkEntry {
  readonly work: CollabWorkId
  state: CollabWorkState
  /** the single undo point, registered before the work's first real change */
  turn: MapTurn | null
  /** the id of its card in the run list; null until a change lands */
  run: number | null
}

const keyOf = (work: CollabWorkId): string => `${work.connectionId}\u0000${work.runId}`

const refuse = (reason: CollabRefusalReason): CollabRefusal => ({ ok: false, reason })

/**
 * What a call changed before it failed: the undo point itself is the only
 * witness — what it can put back is what landed on the map.
 */
const landed = (turn: MapTurn): boolean => turn.changed || turn.renamedSheets.size > 0

/**
 * The turn's evidence as it stands, as something comparable: the sheets its
 * undo point can put back and the topics it counts. The turn accumulates
 * across the work's calls, so one call's own change is only what moved on it
 * since `before` — the older evidence is never counted again, and an
 * unchanged repeat is not a change.
 */
const evidenceOf = (turn: MapTurn): string =>
  [
    turn.addedSheets.join(','),
    [...turn.editedSheets.keys()].join(','),
    [...turn.renamedSheets.keys()].join(','),
    [...turn.topics].map(([key, ids]) => `${key}:${[...ids].sort().join(',')}`).join(';'),
  ].join('|')

/**
 * Whether real changes landed during one call: the turn saw evidence move
 * (`before` is its evidence at the start of the call), whatever the call's
 * result says of it.
 */
const landedDuring = (turn: MapTurn, before: string): boolean =>
  landed(turn) && evidenceOf(turn) !== before

/**
 * Whether taking `restore` back whole leaves nothing of `content` behind:
 * every sheet `content` touched is one `restore` removes (a sheet it added),
 * puts back as it was (a sheet it edited — its content undone, but not a
 * name), or names again (a sheet it renamed). Anything else is out of the
 * restore's reach and keeps its record partial.
 */
function covers(restore: MapTurn, content: MapTurn): boolean {
  const removed = new Set(restore.addedSheets)
  const undone = new Set([...removed, ...restore.editedSheets.keys()])
  const renamed = new Set([...removed, ...restore.renamedSheets.keys()])
  for (const key of content.addedSheets) if (!removed.has(key)) return false
  for (const key of content.editedSheets.keys()) if (!undone.has(key)) return false
  for (const key of content.renamedSheets.keys()) if (!renamed.has(key)) return false
  return true
}

export class CollabRunLog {
  readonly #documentId: string
  /** the existing undo seam: the editor history through `revertTurn` */
  readonly #revertTurn: (turn: MapTurn) => Promise<boolean>
  readonly #works = new Map<string, WorkEntry>()
  /** the card list, as the existing run machinery keeps it */
  #runs: RunChange<MapTurn>[] = []
  #nextRun = 0
  /** the document-local guard: one operation at a time, in the order asked */
  #queue: Promise<void> = Promise.resolve()
  /** the work whose change landed last; null once a restore took history back */
  #landedLast: WorkEntry | null = null

  constructor(options: { documentId: string; revertTurn: (turn: MapTurn) => Promise<boolean> }) {
    this.#documentId = options.documentId
    this.#revertTurn = options.revertTurn
  }

  /**
   * Runs one operation on the document at a time, in the order the calls came.
   * The guard is always let go — a failing call included — so nothing can
   * leave the document stuck behind an error, a finish or a cancel.
   */
  async #guarded<T>(operation: () => Promise<T>): Promise<T> {
    const wait = this.#queue
    let letGo!: () => void
    this.#queue = new Promise<void>((free) => {
      letGo = free
    })
    await wait
    try {
      return await operation()
    } finally {
      letGo()
    }
  }

  /** Binds a work to this document instance. One record per connection × run. */
  begin(target: CollabWorkTarget): { ok: true } | CollabRefusal {
    if (target.documentId !== this.#documentId) return refuse('foreign-document')
    const known = this.#works.get(keyOf(target))
    if (known) {
      return refuse(
        known.state === 'started' || known.state === 'changed' ? 'already-open' : 'finished',
      )
    }
    this.#works.set(keyOf(target), {
      work: { connectionId: target.connectionId, runId: target.runId },
      state: 'started',
      turn: null,
      run: null,
    })
    return { ok: true }
  }

  /**
   * Runs one call of the work on the existing edit path, with the work's
   * single undo point. The point is registered before the call — before the
   * work's first real change — and reused by every later call. A call that
   * changed nothing leaves nothing behind.
   *
   * A call that fails keeps its semantics: the error goes back to the caller
   * as it is. What it changed before it failed is real — the turn is the only
   * witness of it, there being no result to trust — so it goes on the record
   * with the undo point, and the work then closes as partially applied. A
   * call that failed before anything changed leaves nothing behind. A call
   * that answers with an error result is no different: what its turn saw land
   * during the call goes on the record whether or not the result says
   * `mutated`, and the result goes back untouched.
   */
  async apply<T extends object>(
    work: CollabWorkId,
    edit: (turn: MapTurn) => Promise<T>,
  ): Promise<{ ok: true; result: T } | CollabRefusal> {
    return this.#guarded(async () => {
      const entry = this.#works.get(keyOf(work))
      if (!entry) return refuse('unknown-work')
      if (entry.state !== 'started' && entry.state !== 'changed') return refuse('finished')
      const card = this.#cardOf(entry)
      // fail closed: a settled card is never touched, and neither is an
      // active record whose undo point is gone — nothing could take its
      // changes back any more
      if (card !== 'applied') return refuse('settled')
      // conservative refusal of a resurfacing interleave: only the work whose
      // change landed last may change the document again, so every work's
      // changes stay in one block and a restore only ever erases the blocks
      // it takes back with it. A work that never changed starts a new block.
      if (entry.run !== null && this.#landedLast !== entry) return refuse('interleaved')
      const fresh = entry.turn === null
      const turn = (entry.turn ??= new MapTurn())
      const before = evidenceOf(turn)
      let result: T
      try {
        result = await edit(turn)
      } catch (error) {
        if (landedDuring(turn, before)) this.#noteChanged(entry, turn)
        else if (fresh) entry.turn = null
        throw error
      }
      // what the turn saw land during this call is this call's change even
      // when the result says `mutated` nowhere — the turn is the witness,
      // there being no result to trust — while `mutated` still stands for a
      // tool that reports without touching the turn; the result may carry no
      // `mutated` at all, and then it says nothing; an unchanged repeat notes
      // nothing
      if (('mutated' in result && result.mutated) || landedDuring(turn, before))
        this.#noteChanged(entry, turn)
      else if (fresh) entry.turn = null
      return { ok: true, result }
    })
  }

  /** Closes a work by its outcome. A failure with landed changes is partially applied. */
  async finish(
    work: CollabWorkId,
    outcome: CollabOutcome,
  ): Promise<{ ok: true; state: CollabWorkState } | CollabRefusal> {
    return this.#guarded(async () => {
      const entry = this.#works.get(keyOf(work))
      if (!entry) return refuse('unknown-work')
      if (entry.state !== 'started' && entry.state !== 'changed') return refuse('finished')
      const state: CollabWorkState =
        outcome === 'complete'
          ? 'completed'
          : outcome === 'cancel'
            ? 'cancelled'
            : entry.state === 'changed'
              ? 'partially-applied'
              : 'failed'
      entry.state = state
      return { ok: true, state }
    })
  }

  /**
   * Takes a work back through the existing undo, with every later applied
   * work, newest first. Each card settles as 'reverted' or 'partial' by its
   * own undo result — a restore that throws as it runs, synchronously or not,
   * counts as incomplete, bounded to that one call, and the rest of the chain
   * still comes back; a settled card is never relabeled — except a 'partial'
   * one whose remaining content an earlier full restore in this same call
   * actually covered. A settled record is never tried again.
   */
  async revert(
    work: CollabWorkId,
  ): Promise<
    { ok: true; state: 'reverted' | 'partial'; reverted: CollabWorkId[] } | CollabRefusal
  > {
    return this.#guarded(async () => {
      const entry = this.#works.get(keyOf(work))
      if (!entry) return refuse('unknown-work')
      if (entry.run === null) return refuse('settled')
      const run = this.#runs.find((each) => each.id === entry.run)
      if (!run || run.state !== 'applied' || run.point === null) return refuse('settled')
      const chain = revertChain(this.#runs, run.id)
      const outcomes = new Map<number, AiChangesState>()
      for (const each of chain) {
        // bounded to this one call: a restore that throws as it runs —
        // synchronously or not — is an incomplete restore, never a broken
        // revert; the rest of the chain still comes back
        let complete: boolean
        try {
          complete = await this.#revertTurn(each.point)
        } catch {
          complete = false
        }
        outcomes.set(each.id, complete ? 'reverted' : 'partial')
      }
      // a full restore puts the map back as it was before its own turn, so a
      // later record has nothing left wherever that restore covered it — only
      // then does its card follow the body; anything the restore did not reach
      // keeps the record partial
      for (const each of chain) {
        if (outcomes.get(each.id) !== 'reverted') continue
        for (const later of this.#runs) {
          if (later.id <= each.id) continue
          const state = outcomes.get(later.id) ?? later.state
          if (state !== 'partial') continue
          const content = this.#workOfRun(later.id)?.turn ?? later.point
          if (content && covers(each.point, content)) outcomes.set(later.id, 'reverted')
        }
      }
      this.#runs = settleRuns(this.#runs, outcomes)
      // the restore took history back: what order the changes that survived
      // it stand in is no longer this guard's to know, so no work that already
      // changed may change again — only a work that never changed starts a
      // new block on top
      this.#landedLast = null
      const reverted = [...outcomes.entries()]
        .filter(([, state]) => state === 'reverted')
        .sort(([one], [other]) => other - one)
        .map(([id]) => this.#workOfRun(id)!.work)
      return {
        ok: true,
        state: outcomes.get(run.id) === 'reverted' ? 'reverted' : 'partial',
        reverted,
      }
    })
  }

  /** Whether reverting this work would take later works back too. */
  revertsLater(work: CollabWorkId): boolean {
    const entry = this.#works.get(keyOf(work))
    if (!entry || entry.run === null) return false
    return revertsLater(this.#runs, entry.run)
  }

  /** The records of the works that changed something, in the order they began. */
  records(): CollabRecord[] {
    const out: CollabRecord[] = []
    for (const entry of this.#works.values()) {
      if (entry.run === null) continue
      out.push({
        work: entry.work,
        state: entry.state,
        card: this.#cardOf(entry),
        count: entry.turn?.topicCount ?? 0,
      })
    }
    return out
  }

  #noteChanged(entry: WorkEntry, turn: MapTurn): void {
    // the change landed on top of the document: this work is now the one
    // whose changes stand last
    this.#landedLast = entry
    if (entry.state === 'started') entry.state = 'changed'
    if (entry.run === null) {
      this.#nextRun += 1
      this.#runs = addRun(this.#runs, {
        id: this.#nextRun,
        point: turn,
        state: 'applied',
        count: turn.topicCount,
      })
      entry.run = this.#nextRun
    } else {
      const id = entry.run
      this.#runs = this.#runs.map((each) =>
        each.id === id ? { ...each, count: turn.topicCount } : each,
      )
    }
  }

  #cardOf(entry: WorkEntry): AiChangesState {
    const run = this.#runs.find((each) => each.id === entry.run)
    return run ? run.state : 'applied'
  }

  #workOfRun(id: number): WorkEntry | null {
    for (const entry of this.#works.values()) if (entry.run === id) return entry
    return null
  }
}
