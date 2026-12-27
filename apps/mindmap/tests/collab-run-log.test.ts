/**
 * The editor-local record of the collaboration works that changed this open
 * map (`CollabRunLog`): one record per connection × run, one undo point from
 * the existing editor history (`MapTurn`) per work, taken back through the
 * existing undo (`revertTurn`), and cards that move with the body.
 *
 * A real session and real controllers (the drawing library in jsdom) back the
 * revert tests, so a work's changes go the way a user's edits go and come back
 * the way Ctrl+Z brings them back. No file is ever written here.
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { XmindSheet, XmindTopic } from '@genoffice/xmind-engine'
import { DocumentSession } from '../src/renderer/document/session'
import { MapController } from '../src/renderer/map/controller'
import { mapStrings } from '../src/renderer/i18n/map-strings'
import { editMap, revertTurn, type MapAiHost, type MapTurn } from '../src/renderer/ai/map-tools'
import { CollabRunLog, type CollabWorkId } from '../src/renderer/ai/collab-run-log'
import { KEPT_RUNS } from '../src/renderer/ai/run-changes'
import { copyOf, documentOf, IDS, plainSheet, richSheet } from './helpers/fixtures'

const DOC = 'doc-under-test'

const W1: CollabWorkId = { connectionId: 'conn-a', runId: 'run-1' }
const W2: CollabWorkId = { connectionId: 'conn-a', runId: 'run-2' }
const W3: CollabWorkId = { connectionId: 'conn-b', runId: 'run-1' }

const work1 = { ...W1, documentId: DOC }

const mounted: MapController[] = []
afterEach(() => {
  mounted.splice(0).forEach((controller) => controller.destroy())
  document.body.innerHTML = ''
})

interface Rig {
  session: DocumentSession
  host: MapAiHost
  /** the bytes the file was made of, before anything changed */
  original: Uint8Array
  controller(key?: string): MapController
  key(n: number): string
  sheet(n: number): XmindSheet
}

function rig(session: DocumentSession): Rig {
  const controllers = new Map<string, MapController>()
  let active = session.tabs()[0]!.key
  const make = (key: string): MapController => {
    const el = document.createElement('div')
    document.body.appendChild(el)
    const made = new MapController({
      el,
      session,
      sheetKey: key,
      strings: mapStrings('en'),
      host: {
        confirmDelete: async () => true,
        openLink: () => {},
        onRequest: () => {},
        onStateChange: () => {},
      },
    })
    mounted.push(made)
    controllers.set(key, made)
    return made
  }
  make(active)
  const host: MapAiHost = {
    session: () => session,
    activeSheetKey: () => active,
    controllerOf: (key) => controllers.get(key) ?? null,
    showSheet: (key) => {
      if (session.indexOf(key) < 0) return
      active = key
      if (!controllers.has(key)) make(key)
    },
    flush: () =>
      controllers.forEach((each, key) => {
        if (session.indexOf(key) < 0) return
        each.commitEdit()
        each.flush()
      }),
    isUntitled: () => false,
    newSheetNames: (n) => ({ title: `Sheet ${n}`, rootTitle: 'Central Topic' }),
  }
  return {
    session,
    host,
    original: new Uint8Array(),
    controller: (key = active) => controllers.get(key)!,
    key: (n) => session.tabs()[n - 1]!.key,
    sheet: (n) => session.sheet(session.tabs()[n - 1]!.key),
  }
}

async function rigOf(...sheets: XmindSheet[]): Promise<Rig> {
  const document = await documentOf(...sheets)
  const original = await document.save()
  return { ...rig(new DocumentSession(document)), original }
}

/** The topic with this id anywhere in the source tree. */
function findTopic(topicOf: XmindTopic, id: string): XmindTopic | null {
  if (topicOf.id === id) return topicOf
  for (const child of topicOf.children?.attached ?? []) {
    const hit = findTopic(child, id)
    if (hit) return hit
  }
  return null
}

describe('one record per work', () => {
  it('keeps one record and one undo point per connection and run', async () => {
    const log = new CollabRunLog({ documentId: DOC, revertTurn: async () => true })
    expect(log.begin(work1)).toEqual({ ok: true })
    // one record per work: the same id opens nothing new
    expect(log.begin(work1)).toEqual({ ok: false, reason: 'already-open' })
    expect(log.begin({ ...W2, documentId: DOC })).toEqual({ ok: true })

    const seen1: MapTurn[] = []
    await log.apply(W1, async (turn) => {
      seen1.push(turn)
      return { mutated: true }
    })
    await log.apply(W1, async (turn) => {
      seen1.push(turn)
      return { mutated: true }
    })
    const seen2: MapTurn[] = []
    await log.apply(W2, async (turn) => {
      seen2.push(turn)
      return { mutated: true }
    })
    // the rollback point is registered once and every later call reuses it;
    // another work gets its own
    expect(seen1[0]).toBe(seen1[1])
    expect(seen2[0]).not.toBe(seen1[0])

    expect(log.records()).toEqual([
      { work: W1, state: 'changed', card: 'applied', count: 0 },
      { work: W2, state: 'changed', card: 'applied', count: 0 },
    ])
  })

  it('leaves nothing behind for reads and dry runs', async () => {
    const log = new CollabRunLog({ documentId: DOC, revertTurn: async () => true })
    // a work that only read
    log.begin(work1)
    expect(await log.finish(W1, 'complete')).toEqual({ ok: true, state: 'completed' })
    expect(log.records()).toEqual([])
    // a work whose call changed nothing
    log.begin({ ...W2, documentId: DOC })
    expect(await log.apply(W2, async () => ({ mutated: false }))).toEqual({
      ok: true,
      result: { mutated: false },
    })
    expect(await log.finish(W2, 'fail')).toEqual({ ok: true, state: 'failed' })
    expect(log.records()).toEqual([])
  })

  it('refuses a finished work instead of merging a new one under its id', async () => {
    const log = new CollabRunLog({ documentId: DOC, revertTurn: async () => true })
    log.begin(work1)
    await log.apply(W1, async () => ({ mutated: true }))
    expect(await log.finish(W1, 'complete')).toEqual({ ok: true, state: 'completed' })
    expect(log.records()).toMatchObject([{ work: W1, state: 'completed', card: 'applied' }])

    let ran = false
    expect(
      await log.apply(W1, async () => {
        ran = true
        return { mutated: true }
      }),
    ).toEqual({ ok: false, reason: 'finished' })
    expect(ran).toBe(false)
    expect(log.begin(work1)).toEqual({ ok: false, reason: 'finished' })
    expect(await log.finish(W1, 'complete')).toEqual({ ok: false, reason: 'finished' })
    expect(log.records()).toHaveLength(1)
  })

  it('closes a work by its outcome, and a cancel never mutates', async () => {
    const log = new CollabRunLog({ documentId: DOC, revertTurn: async () => true })
    // a failure with landed changes is partially applied
    log.begin(work1)
    await log.apply(W1, async () => ({ mutated: true }))
    expect(await log.finish(W1, 'fail')).toEqual({ ok: true, state: 'partially-applied' })
    // a cancel executes nothing and takes no changes afterwards
    log.begin({ ...W2, documentId: DOC })
    expect(await log.finish(W2, 'cancel')).toEqual({ ok: true, state: 'cancelled' })
    expect(await log.apply(W2, async () => ({ mutated: true }))).toEqual({
      ok: false,
      reason: 'finished',
    })
    expect(log.records()).toMatchObject([{ work: W1, state: 'partially-applied' }])
  })

  it('binds a work to the document instance it began on', async () => {
    const log = new CollabRunLog({ documentId: DOC, revertTurn: async () => true })
    // a work aimed at another document never begins here
    expect(log.begin({ ...W3, documentId: 'another-doc' })).toEqual({
      ok: false,
      reason: 'foreign-document',
    })
    // and a work begun elsewhere is unknown here
    expect(await log.apply(W3, async () => ({ mutated: true }))).toEqual({
      ok: false,
      reason: 'unknown-work',
    })
    // even a log for the same document id is a different instance
    const twin = new CollabRunLog({ documentId: DOC, revertTurn: async () => true })
    expect(await twin.apply(W3, async () => ({ mutated: true }))).toEqual({
      ok: false,
      reason: 'unknown-work',
    })
  })
})

describe('the undo point is the existing one', () => {
  it('takes a work back whole through the existing undo — boundaries, summaries and unknown keys included — and the save is the file’s own bytes again', async () => {
    const r = await rigOf(richSheet())
    const before = copyOf(r.sheet(1))
    const alpha = findTopic(r.sheet(1).rootTopic, IDS.a)!
    const log = new CollabRunLog({
      documentId: DOC,
      revertTurn: (turn) => revertTurn(r.host, turn),
    })
    log.begin(work1)

    const out = await log.apply(W1, (turn) =>
      editMap(
        r.host,
        { edits: [{ op: 'set_title', id: IDS.a1, title: 'Renamed by the work' }] },
        turn,
      ),
    )
    expect(out).toMatchObject({ ok: true, result: { mutated: true } })
    // the change went into the open editor, not onto any file
    expect(findTopic(r.sheet(1).rootTopic, IDS.a1)!.title).toBe('Renamed by the work')
    expect(log.records()).toEqual([{ work: W1, state: 'changed', card: 'applied', count: 1 }])
    expect(await log.finish(W1, 'complete')).toEqual({ ok: true, state: 'completed' })

    const back = await log.revert(W1)
    expect(back).toMatchObject({ ok: true, state: 'reverted', reverted: [W1] })
    // the body is back: the whole source tree, key for key
    expect(JSON.stringify(r.sheet(1))).toBe(JSON.stringify(before))
    // a boundary and a summary the editor draws, and what it does not show
    const alphaBack = findTopic(r.sheet(1).rootTopic, IDS.a)!
    expect(alphaBack.boundaries).toEqual(alpha.boundaries)
    expect(alphaBack.summaries).toEqual(alpha.summaries)
    expect(JSON.stringify(r.sheet(1))).toContain('unknownTopicKey')
    // nothing changed on the map, so the save is the file's own bytes
    expect(r.session.document.changed).toBe(false)
    expect(await r.session.produceBytes()).toEqual(r.original)
    // and the card moved with the body
    expect(log.records()).toMatchObject([{ card: 'reverted' }])
  })

  it('takes later works back with it, newest first, and settles their cards', async () => {
    const r = await rigOf(plainSheet())
    const before = copyOf(r.sheet(1))
    const log = new CollabRunLog({
      documentId: DOC,
      revertTurn: (turn) => revertTurn(r.host, turn),
    })
    log.begin(work1)
    log.begin({ ...W2, documentId: DOC })
    const rootId = r.sheet(1).rootTopic.id
    await log.apply(W1, (turn) =>
      editMap(r.host, { edits: [{ op: 'add', parentId: rootId, title: 'From one' }] }, turn),
    )
    await log.apply(W2, (turn) =>
      editMap(r.host, { edits: [{ op: 'add', parentId: rootId, title: 'From two' }] }, turn),
    )
    await log.finish(W1, 'complete')
    await log.finish(W2, 'complete')

    // the card warns before it takes a later work back too
    expect(log.revertsLater(W1)).toBe(true)
    expect(log.revertsLater(W2)).toBe(false)

    const back = await log.revert(W1)
    expect(back).toMatchObject({ ok: true, state: 'reverted', reverted: [W2, W1] })
    expect(JSON.stringify(r.sheet(1))).toBe(JSON.stringify(before))
    expect(log.records().map((record) => record.card)).toEqual(['reverted', 'reverted'])
    expect(r.session.document.changed).toBe(false)
    expect(await r.session.produceBytes()).toEqual(r.original)
  })

  it('settles a card that cannot be taken back whole as partial, and never relabels it', async () => {
    const log = new CollabRunLog({ documentId: DOC, revertTurn: async () => false })
    log.begin(work1)
    await log.apply(W1, async () => ({ mutated: true }))
    await log.finish(W1, 'complete')

    expect(await log.revert(W1)).toMatchObject({ ok: true, state: 'partial' })
    expect(log.records()).toMatchObject([{ card: 'partial' }])
    // settled cards are never relabeled
    expect(await log.revert(W1)).toEqual({ ok: false, reason: 'settled' })
    expect(log.records()).toMatchObject([{ card: 'partial' }])
    // and a finished work takes no more changes
    expect(await log.apply(W1, async () => ({ mutated: true }))).toEqual({
      ok: false,
      reason: 'finished',
    })

    // an open work whose body was taken back takes no more changes either
    const open = new CollabRunLog({ documentId: DOC, revertTurn: async () => true })
    open.begin(work1)
    await open.apply(W1, async () => ({ mutated: true }))
    expect(await open.revert(W1)).toMatchObject({ ok: true, state: 'reverted' })
    expect(await open.apply(W1, async () => ({ mutated: true }))).toEqual({
      ok: false,
      reason: 'settled',
    })
  })

  it('keeps only the newest undo points: an older work expires', async () => {
    const log = new CollabRunLog({ documentId: DOC, revertTurn: async () => true })
    const works: CollabWorkId[] = []
    for (let at = 0; at <= KEPT_RUNS; at++) {
      const work = { connectionId: 'conn-c', runId: `run-${at}` }
      works.push(work)
      log.begin({ ...work, documentId: DOC })
      await log.apply(work, async () => ({ mutated: true }))
    }
    expect(log.records()).toHaveLength(KEPT_RUNS + 1)
    expect(log.records()[0]).toMatchObject({ work: works[0], card: 'expired' })
    expect(log.records().at(-1)).toMatchObject({ card: 'applied' })
    // an expired point is nothing to take back
    expect(await log.revert(works[0]!)).toEqual({ ok: false, reason: 'settled' })
  })
})

describe('a call that fails after it changed the map', () => {
  it('keeps what landed on the record with its undo point, and still raises the error', async () => {
    const r = await rigOf(plainSheet())
    const before = copyOf(r.sheet(1))
    const one = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'
    const log = new CollabRunLog({
      documentId: DOC,
      revertTurn: (turn) => revertTurn(r.host, turn),
    })
    log.begin(work1)

    // a real edit lands through the editor, then the call dies
    const failure = new Error('the connection dropped mid-call')
    let firstTurn: MapTurn | null = null
    await expect(
      log.apply(W1, async (turn) => {
        firstTurn = turn
        await editMap(
          r.host,
          { edits: [{ op: 'set_title', id: one, title: 'Renamed before the failure' }] },
          turn,
        )
        throw failure
      }),
    ).rejects.toBe(failure)

    // the change is real and on the record — it is not hidden by the failure
    expect(findTopic(r.sheet(1).rootTopic, one)!.title).toBe('Renamed before the failure')
    expect(log.records()).toEqual([{ work: W1, state: 'changed', card: 'applied', count: 1 }])
    // the undo point is registered once and every later call reuses it
    let laterTurn: MapTurn | null = null
    await log.apply(W1, async (turn) => {
      laterTurn = turn
      return { mutated: false }
    })
    expect(laterTurn).toBe(firstTurn)

    // a failure with landed changes is partially applied, never a clean failure
    expect(await log.finish(W1, 'fail')).toEqual({ ok: true, state: 'partially-applied' })
    // and the undo point survived the failure: the work still comes back whole
    const back = await log.revert(W1)
    expect(back).toMatchObject({ ok: true, state: 'reverted', reverted: [W1] })
    expect(JSON.stringify(r.sheet(1))).toBe(JSON.stringify(before))
    expect(log.records()).toMatchObject([{ card: 'reverted' }])
  })

  it('leaves nothing behind when the call failed before it changed anything', async () => {
    const r = await rigOf(plainSheet())
    const before = copyOf(r.sheet(1))
    const log = new CollabRunLog({
      documentId: DOC,
      revertTurn: (turn) => revertTurn(r.host, turn),
    })
    log.begin(work1)

    const failure = new Error('the request failed before it reached the map')
    await expect(
      log.apply(W1, async () => {
        throw failure
      }),
    ).rejects.toBe(failure)

    // no phantom change: the body never moved and the record is still empty
    expect(JSON.stringify(r.sheet(1))).toBe(JSON.stringify(before))
    expect(log.records()).toEqual([])
    expect(await log.finish(W1, 'fail')).toEqual({ ok: true, state: 'failed' })
    expect(await log.revert(W1)).toEqual({ ok: false, reason: 'settled' })
  })
})

describe('a call that answers an error result after it changed the map', () => {
  it('keeps what landed on the record — partially applied, restoration point, interleaving blocked — and hands the error result back untouched', async () => {
    const r = await rigOf(plainSheet())
    const before = copyOf(r.sheet(1))
    const one = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'
    const log = new CollabRunLog({
      documentId: DOC,
      revertTurn: (turn) => revertTurn(r.host, turn),
    })
    log.begin({ ...W2, documentId: DOC })
    log.begin(work1)
    // W2 lands first
    await log.apply(W2, (turn) =>
      editMap(r.host, { edits: [{ op: 'set_title', id: one, title: 'A — from two' }] }, turn),
    )
    // W1 changes the map for real, then answers with an error result that
    // says nothing about mutating — it returns, it does not throw
    const answered = await log.apply(W1, async (turn) => {
      await editMap(r.host, { edits: [{ op: 'set_title', id: one, title: 'B — from one' }] }, turn)
      return { output: 'the tool failed after the change landed', isError: true }
    })
    // the error result goes back to the caller untouched
    expect(answered).toEqual({
      ok: true,
      result: { output: 'the tool failed after the change landed', isError: true },
    })
    // the change is real and on the record — the result's silence hides nothing
    expect(findTopic(r.sheet(1).rootTopic, one)!.title).toBe('B — from one')
    expect(log.records()).toEqual([
      { work: W2, state: 'changed', card: 'applied', count: 1 },
      { work: W1, state: 'changed', card: 'applied', count: 1 },
    ])
    // and the landing is a landing: it blocks the earlier work from resurfacing
    expect(await log.apply(W2, async () => ({ mutated: true }))).toEqual({
      ok: false,
      reason: 'interleaved',
    })
    // a failure with landed changes is partially applied, never a clean failure
    expect(await log.finish(W1, 'fail')).toEqual({ ok: true, state: 'partially-applied' })
    expect(await log.finish(W2, 'complete')).toEqual({ ok: true, state: 'completed' })
    // the undo point survived the error result: the work still comes back whole
    const back = await log.revert(W1)
    expect(back).toMatchObject({ ok: true, state: 'reverted', reverted: [W1] })
    expect(findTopic(r.sheet(1).rootTopic, one)!.title).toBe('A — from two')
    expect(log.records()).toMatchObject([{ card: 'applied' }, { card: 'reverted' }])
    // and the earlier work still comes back whole afterwards
    const backTwo = await log.revert(W2)
    expect(backTwo).toMatchObject({ ok: true, state: 'reverted', reverted: [W2] })
    expect(JSON.stringify(r.sheet(1))).toBe(JSON.stringify(before))
  })

  it('leaves nothing behind when the error result came with no change', async () => {
    const r = await rigOf(plainSheet())
    const before = copyOf(r.sheet(1))
    const log = new CollabRunLog({
      documentId: DOC,
      revertTurn: (turn) => revertTurn(r.host, turn),
    })
    log.begin(work1)
    const answered = await log.apply(W1, async () => ({
      output: 'the request failed before it reached the map',
      isError: true,
    }))
    // the error result goes back untouched — and there is nothing behind it
    expect(answered).toEqual({
      ok: true,
      result: { output: 'the request failed before it reached the map', isError: true },
    })
    expect(JSON.stringify(r.sheet(1))).toBe(JSON.stringify(before))
    expect(log.records()).toEqual([])
    expect(await log.finish(W1, 'fail')).toEqual({ ok: true, state: 'failed' })
    expect(await log.revert(W1)).toEqual({ ok: false, reason: 'settled' })
  })
})

describe('the record counts only what the calls landed', () => {
  it('does not count an unchanged repeat, and counts each fresh change once', async () => {
    const r = await rigOf(plainSheet())
    const before = copyOf(r.sheet(1))
    const one = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'
    const two = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2'
    const log = new CollabRunLog({
      documentId: DOC,
      revertTurn: (turn) => revertTurn(r.host, turn),
    })
    log.begin(work1)
    // one topic lands; the error result says nothing about mutating
    await log.apply(W1, async (turn) => {
      await editMap(r.host, { edits: [{ op: 'set_title', id: one, title: 'One' }] }, turn)
      return { output: 'failed after the change', isError: true }
    })
    expect(log.records()).toEqual([{ work: W1, state: 'changed', card: 'applied', count: 1 }])
    // an unchanged repeat of the same edit adds nothing: the turn's evidence
    // is cumulative, and its older part is never counted again
    await log.apply(W1, async (turn) => {
      await editMap(r.host, { edits: [{ op: 'set_title', id: one, title: 'One' }] }, turn)
      return { output: 'failed again', isError: true }
    })
    expect(log.records()).toEqual([{ work: W1, state: 'changed', card: 'applied', count: 1 }])
    // a call that lands one more topic counts exactly one more
    await log.apply(W1, async (turn) => {
      await editMap(r.host, { edits: [{ op: 'set_title', id: two, title: 'Two' }] }, turn)
      return { output: 'failed once more', isError: true }
    })
    expect(log.records()).toEqual([{ work: W1, state: 'changed', card: 'applied', count: 2 }])
    // and the work still comes back whole
    expect(await log.finish(W1, 'fail')).toEqual({ ok: true, state: 'partially-applied' })
    expect(await log.revert(W1)).toMatchObject({ ok: true, state: 'reverted', reverted: [W1] })
    expect(JSON.stringify(r.sheet(1))).toBe(JSON.stringify(before))
  })
})

describe('a restore that throws as it runs', () => {
  it('is taken as an incomplete restore — bounded to that call — and the rest still comes back', async () => {
    const r = await rigOf(plainSheet(), richSheet())
    const beforeOne = copyOf(r.sheet(1))
    const one = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'
    let asked = 0
    const log = new CollabRunLog({
      documentId: DOC,
      revertTurn: (turn) => {
        asked += 1
        // the editor throws as the newer work's restore runs, synchronously
        if (asked === 1) throw new Error('the editor refused the restore')
        return revertTurn(r.host, turn)
      },
    })
    log.begin(work1)
    log.begin({ ...W2, documentId: DOC })
    await log.apply(W1, (turn) =>
      editMap(r.host, { sheet: 1, edits: [{ op: 'set_title', id: one, title: 'From one' }] }, turn),
    )
    await log.apply(W2, (turn) =>
      editMap(
        r.host,
        { sheet: 2, edits: [{ op: 'set_title', id: IDS.a1, title: 'From two' }] },
        turn,
      ),
    )
    await log.finish(W1, 'complete')
    await log.finish(W2, 'complete')

    // the throwing restore counts as incomplete — the error never breaks the
    // revert — and the older work still comes back whole
    const back = await log.revert(W1)
    expect(back).toMatchObject({ ok: true, state: 'reverted', reverted: [W1] })
    expect(JSON.stringify(r.sheet(1))).toBe(JSON.stringify(beforeOne))
    // the work whose restore threw stays partial: its change is still on sheet two
    expect(findTopic(r.sheet(2).rootTopic, IDS.a1)!.title).toBe('From two')
    expect(log.records().map((record) => record.card)).toEqual(['reverted', 'partial'])
  })
})

describe('an earlier full restore and later partial cards', () => {
  it('takes back the rest of a later partial record when the full restore covers its content', async () => {
    const r = await rigOf(plainSheet())
    const before = copyOf(r.sheet(1))
    const one = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'
    // the editor gives up on one step of the later work, the way it can
    const asked: MapTurn[] = []
    const log = new CollabRunLog({
      documentId: DOC,
      revertTurn: async (turn) => {
        asked.push(turn)
        return asked.length > 1 ? revertTurn(r.host, turn) : false
      },
    })
    log.begin(work1)
    log.begin({ ...W2, documentId: DOC })
    const seen: MapTurn[] = []
    await log.apply(W1, (turn) => {
      seen.push(turn)
      return editMap(r.host, { edits: [{ op: 'set_title', id: one, title: 'From one' }] }, turn)
    })
    await log.apply(W2, (turn) => {
      seen.push(turn)
      return editMap(r.host, { edits: [{ op: 'set_title', id: one, title: 'From two' }] }, turn)
    })
    await log.finish(W1, 'complete')
    await log.finish(W2, 'complete')

    expect(await log.revert(W2)).toMatchObject({ ok: true, state: 'partial' })
    expect(log.records().map((record) => record.card)).toEqual(['applied', 'partial'])

    // the earlier work's full restore puts the sheet back as it was before it,
    // so the later record has nothing left: its card follows the body
    const back = await log.revert(W1)
    expect(back).toMatchObject({ ok: true, state: 'reverted', reverted: [W2, W1] })
    expect(JSON.stringify(r.sheet(1))).toBe(JSON.stringify(before))
    expect(log.records().map((record) => record.card)).toEqual(['reverted', 'reverted'])
    // the partial step is never tried again — only each work's own turn is asked for
    expect(asked).toEqual([seen[1], seen[0]])
  })

  it('keeps a later partial record when the full restore does not cover its content', async () => {
    const r = await rigOf(plainSheet(), richSheet())
    const beforeOne = copyOf(r.sheet(1))
    const rootOne = r.sheet(1).rootTopic.id
    const asked: MapTurn[] = []
    const log = new CollabRunLog({
      documentId: DOC,
      revertTurn: async (turn) => {
        asked.push(turn)
        return asked.length > 1 ? revertTurn(r.host, turn) : false
      },
    })
    log.begin(work1)
    log.begin({ ...W2, documentId: DOC })
    const seen: MapTurn[] = []
    await log.apply(W1, (turn) => {
      seen.push(turn)
      return editMap(
        r.host,
        { sheet: 1, edits: [{ op: 'set_title', id: rootOne, title: 'One' }] },
        turn,
      )
    })
    await log.apply(W2, (turn) => {
      seen.push(turn)
      return editMap(
        r.host,
        { sheet: 2, edits: [{ op: 'set_title', id: IDS.a1, title: 'Later on two' }] },
        turn,
      )
    })
    await log.finish(W1, 'complete')
    await log.finish(W2, 'complete')

    expect(await log.revert(W2)).toMatchObject({ ok: true, state: 'partial' })
    const back = await log.revert(W1)
    expect(back).toMatchObject({ ok: true, state: 'reverted', reverted: [W1] })
    // the earlier restore only reaches sheet one: what the later work left on
    // sheet two is still there, so its card is not relabeled
    expect(JSON.stringify(r.sheet(1))).toBe(JSON.stringify(beforeOne))
    expect(findTopic(r.sheet(2).rootTopic, IDS.a1)!.title).toBe('Later on two')
    expect(log.records().map((record) => record.card)).toEqual(['reverted', 'partial'])
    // and a settled card is never asked for again
    expect(await log.revert(W2)).toEqual({ ok: false, reason: 'settled' })
    expect(asked).toEqual([seen[1], seen[0]])
  })
})

describe('a work never resurfaces behind another', () => {
  it('refuses the resurfacing call on the same sheet, and both works still come back whole', async () => {
    const r = await rigOf(plainSheet())
    const before = copyOf(r.sheet(1))
    const one = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'
    const log = new CollabRunLog({
      documentId: DOC,
      revertTurn: (turn) => revertTurn(r.host, turn),
    })
    log.begin({ ...W2, documentId: DOC })
    log.begin(work1)
    // W2 edit A
    await log.apply(W2, (turn) =>
      editMap(r.host, { edits: [{ op: 'set_title', id: one, title: 'A — from two' }] }, turn),
    )
    // W1 edit B
    await log.apply(W1, (turn) =>
      editMap(r.host, { edits: [{ op: 'set_title', id: one, title: 'B — from one' }] }, turn),
    )
    // W2 edit C would sit above W1's undo point: reverting W1 would erase it
    // while W2 stays applied — so the resurfacing call never runs
    let ran = false
    expect(
      await log.apply(W2, async (turn) => {
        ran = true
        return editMap(
          r.host,
          { edits: [{ op: 'set_title', id: one, title: 'C — from two' }] },
          turn,
        )
      }),
    ).toEqual({ ok: false, reason: 'interleaved' })
    expect(ran).toBe(false)
    // the work does not resurface at all — not even to read
    expect(await log.apply(W2, async () => ({ mutated: false }))).toEqual({
      ok: false,
      reason: 'interleaved',
    })
    expect(findTopic(r.sheet(1).rootTopic, one)!.title).toBe('B — from one')
    // the work whose change landed last keeps its turn
    await log.apply(W1, (turn) =>
      editMap(r.host, { edits: [{ op: 'set_title', id: one, title: 'B2 — from one' }] }, turn),
    )
    await log.finish(W1, 'complete')
    await log.finish(W2, 'complete')

    // reverting W1 takes back only its own changes: W2's A stays where W2's
    // own undo point can still reach it
    expect(log.revertsLater(W1)).toBe(false)
    const back = await log.revert(W1)
    expect(back).toMatchObject({ ok: true, state: 'reverted', reverted: [W1] })
    expect(findTopic(r.sheet(1).rootTopic, one)!.title).toBe('A — from two')
    expect(log.records().map((record) => [record.work.runId, record.card, record.count])).toEqual([
      ['run-2', 'applied', 1],
      ['run-1', 'reverted', 1],
    ])
    // and W2 still comes back whole afterwards
    const backTwo = await log.revert(W2)
    expect(backTwo).toMatchObject({ ok: true, state: 'reverted', reverted: [W2] })
    expect(JSON.stringify(r.sheet(1))).toBe(JSON.stringify(before))
  })

  it('lets no earlier work resurface after a restore, while a new work proceeds', async () => {
    const log = new CollabRunLog({ documentId: DOC, revertTurn: async () => true })
    log.begin(work1)
    log.begin({ ...W2, documentId: DOC })
    await log.apply(W1, async () => ({ mutated: true }))
    await log.apply(W2, async () => ({ mutated: true }))
    expect(await log.revert(W2)).toMatchObject({ ok: true, state: 'reverted' })
    // the restore took history back: what order the changes stand in is no
    // longer known, so a work that already changed never resurfaces
    expect(await log.apply(W1, async () => ({ mutated: true }))).toEqual({
      ok: false,
      reason: 'interleaved',
    })
    // a work that never changed starts a new block
    log.begin({ ...W3, documentId: DOC })
    expect(await log.apply(W3, async () => ({ mutated: true }))).toMatchObject({ ok: true })
  })
})

describe('apply, restore and close never overlap', () => {
  it('runs a restore only after the outstanding call landed', async () => {
    const r = await rigOf(plainSheet())
    const before = copyOf(r.sheet(1))
    const one = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'
    const events: string[] = []
    const log = new CollabRunLog({
      documentId: DOC,
      revertTurn: (turn) => {
        events.push('restore')
        return revertTurn(r.host, turn)
      },
    })
    log.begin(work1)
    await log.apply(W1, (turn) =>
      editMap(r.host, { edits: [{ op: 'set_title', id: one, title: 'First' }] }, turn),
    )
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const applying = log.apply(W1, async (turn) => {
      events.push('edit:start')
      await gate
      events.push('edit:land')
      return editMap(r.host, { edits: [{ op: 'set_title', id: one, title: 'Lands late' }] }, turn)
    })
    const reverting = log.revert(W1) // asked while the call above is still outstanding
    release()
    expect(await applying).toMatchObject({ ok: true, result: { mutated: true } })
    expect(await reverting).toMatchObject({ ok: true, state: 'reverted' })
    // the restore never ran under the edit, and nothing landed after it
    expect(events).toEqual(['edit:start', 'edit:land', 'restore'])
    expect(JSON.stringify(r.sheet(1))).toBe(JSON.stringify(before))
    expect(log.records()).toMatchObject([{ card: 'reverted' }])
  })

  it('closes a work only after its outstanding call, and takes nothing afterwards', async () => {
    const log = new CollabRunLog({ documentId: DOC, revertTurn: async () => true })
    const events: string[] = []
    log.begin(work1)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const applying = log.apply(W1, async () => {
      events.push('edit:start')
      await gate
      events.push('edit:land')
      return { mutated: true }
    })
    const finishing = log.finish(W1, 'cancel').then((out) => {
      events.push('finish')
      return out
    })
    release()
    expect(await applying).toMatchObject({ ok: true })
    expect(await finishing).toEqual({ ok: true, state: 'cancelled' })
    // the cancel waited for the call: what landed is on the record, honestly
    expect(events).toEqual(['edit:start', 'edit:land', 'finish'])
    expect(log.records()).toMatchObject([
      { work: W1, state: 'cancelled', card: 'applied', count: 0 },
    ])
    // and nothing lands after the cancel
    expect(await log.apply(W1, async () => ({ mutated: true }))).toEqual({
      ok: false,
      reason: 'finished',
    })
    // the guard is free again for the next work
    log.begin({ ...W2, documentId: DOC })
    expect(await log.apply(W2, async () => ({ mutated: true }))).toMatchObject({ ok: true })
    expect(await log.finish(W2, 'complete')).toEqual({ ok: true, state: 'completed' })
  })

  it('lets the guard go when a call fails, so the restore still runs', async () => {
    const events: string[] = []
    const log = new CollabRunLog({
      documentId: DOC,
      revertTurn: async () => {
        events.push('restore')
        return true
      },
    })
    log.begin(work1)
    await log.apply(W1, async () => ({ mutated: true }))
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const failing = log.apply(W1, async () => {
      events.push('edit:start')
      await gate
      events.push('edit:throw')
      throw new Error('the connection dropped mid-call')
    })
    const reverting = log.revert(W1) // asked while the failing call is outstanding
    release()
    await expect(failing).rejects.toThrow('the connection dropped mid-call')
    expect(await reverting).toMatchObject({ ok: true, state: 'reverted' })
    expect(events).toEqual(['edit:start', 'edit:throw', 'restore'])
  })
})

describe('an expired active record fails closed', () => {
  it('refuses the calls of a work whose undo point is gone, and still lets it close', async () => {
    const log = new CollabRunLog({ documentId: DOC, revertTurn: async () => true })
    log.begin(work1)
    await log.apply(W1, async () => ({ mutated: true }))
    for (let at = 0; at < KEPT_RUNS; at++) {
      const work: CollabWorkId = { connectionId: 'conn-c', runId: `run-${at}` }
      log.begin({ ...work, documentId: DOC })
      await log.apply(work, async () => ({ mutated: true }))
    }
    // the work is still active, but its undo point is gone: fail closed
    expect(log.records()[0]).toMatchObject({ work: W1, state: 'changed', card: 'expired' })
    expect(await log.apply(W1, async () => ({ mutated: true }))).toEqual({
      ok: false,
      reason: 'settled',
    })
    expect(await log.revert(W1)).toEqual({ ok: false, reason: 'settled' })
    // closing always works — and with it the guard
    expect(await log.finish(W1, 'complete')).toEqual({ ok: true, state: 'completed' })
  })
})
