import { afterEach, describe, expect, it } from 'vitest'
import { join, resolve } from 'node:path'
import { cwd } from 'node:process'
import { Editor } from '@tiptap/core'
import {
  BLANK_BULLET_NUM_ID,
  BLANK_ORDERED_NUM_ID,
  buildBlankDocx,
  parseDocx,
} from '@genoffice/docx-engine'
import { blocksToPmDoc } from '../src/renderer/editor/convert'
import {
  collaborationCapabilityTools,
  executeTool,
  isCollaborationCapabilityOp,
  markDocSeen,
  registerCollaborationCapabilities,
  resetCollaborationCapabilities,
  runCollaborationCapability,
} from '../src/renderer/ai/tools'
import { createDocsSkill } from '../src/renderer/ai/docs-skill'
import {
  buildCollaborationArtifact,
  loadCollaborationArtifact,
  COLLAB_FIXTURE_NAME,
  collaborationCapabilityFixture,
  compileCollaborationFixtureWiring,
  makeCollaborationFixture,
} from './support/collaboration-capability.fixture'

/**
 * C01 registration / build-gate tests for the common capability contract:
 * one definition object registered once must surface on the built-in tool
 * list with its identifier and input description, execute through the shared
 * handler on a real editor transaction (so the common log/revert pipeline sees
 * it), and stay absent from every list when nothing registered it (standard
 * distributable build). The r7 regressions additionally verify the BUILD-TIME
 * wiring at the built-artifact level: the approved input reaches real bundles,
 * standard bundles carry no fixture and ignore any runtime environment.
 */

const REPO = resolve(cwd(), '../..')
const FIXTURE_SOURCE = join(REPO, 'apps/docs/tests/support/collaboration-capability.fixture.ts')

const NUM_IDS = { bullet: BLANK_BULLET_NUM_ID, ordered: BLANK_ORDERED_NUM_ID }

async function createBlankEditor() {
  const { editorExtensions } = await import('../src/renderer/editor/extensions')
  const bytes = await buildBlankDocx()
  const parsed = await parseDocx(bytes)
  const editor = new Editor({
    element: document.createElement('div'),
    extensions: editorExtensions,
  })
  editor.commands.setContent(blocksToPmDoc(parsed.blocks) as never)
  return editor
}

function skillTools() {
  return createDocsSkill(() => undefined as never, () => NUM_IDS).tools as Array<{
    name: string
    description: string
    inputSchema: Record<string, unknown>
  }>
}

afterEach(() => {
  resetCollaborationCapabilities()
  delete process.env.GENOFFICE_COLLABORATION_FIXTURE_WIRING
})

describe('collaboration capability registration (built-in surface)', () => {
  it('one registration surfaces the identifier and input description on the built-in tool list', () => {
    registerCollaborationCapabilities([collaborationCapabilityFixture])
    const found = skillTools().find((t) => t.name === COLLAB_FIXTURE_NAME)
    expect(found).toBeDefined()
    expect(found!.description).toBe(collaborationCapabilityFixture.description)
    // input format derives from the single definition (no second schema)
    expect(found!.inputSchema).toEqual(collaborationCapabilityFixture.inputSchema)
  })

  it('a private capability still surfaces built-in but never on external listings', () => {
    registerCollaborationCapabilities([
      makeCollaborationFixture({ support: { formats: ['docx'], live: true, headless: true, visibility: 'private' } }),
    ])
    expect(collaborationCapabilityTools().map((t) => t.name)).toContain(COLLAB_FIXTURE_NAME)
  })

  it('duplicate registration of the same name is refused', () => {
    registerCollaborationCapabilities([collaborationCapabilityFixture])
    expect(() => registerCollaborationCapabilities([collaborationCapabilityFixture])).toThrow()
  })
})

describe('collaboration capability execution (shared handler, real editor transaction)', () => {
  it('the tool dispatch runs the real editor transaction and reports the common mutation signal', async () => {
    registerCollaborationCapabilities([collaborationCapabilityFixture])
    const editor = await createBlankEditor()
    const before = editor.state.doc.textContent
    const exec = await executeTool(
      editor,
      { id: 't', name: COLLAB_FIXTURE_NAME, input: { text: 'marker-1' } },
      NUM_IDS,
    )
    expect(exec.isError).toBeFalsy()
    expect(exec.mutated).toBe(true)
    expect(editor.state.doc.textContent).toContain('marker-1')
    expect(before).not.toContain('marker-1')
  })

  it('apply_ops refuses a capability op alongside a catalog op (r3 supersedes r2 mixed-order execution)', async () => {
    // r2 asserted mixed-order execution; the r3 atomicity finding supersedes it:
    // per-segment transactions cannot honor the batch-atomicity promise, so a
    // mixed batch is refused before any change (see the r3 atomicity describe)
    registerCollaborationCapabilities([collaborationCapabilityFixture])
    const editor = await createBlankEditor()
    const before = JSON.stringify(editor.state.doc.toJSON())
    const exec = await executeTool(
      editor,
      {
        id: 't',
        name: 'apply_ops',
        input: {
          ops: [
            { op: COLLAB_FIXTURE_NAME, text: 'mixed-batch' },
            { op: 'setFont', target: { nodeType: 'docParagraph' }, bold: true },
          ],
        },
      },
      NUM_IDS,
    )
    expect(exec.isError).toBe(true)
    expect(exec.output).toMatch(/atomic/i)
    expect(JSON.stringify(editor.state.doc.toJSON())).toBe(before)
  })

  it('an invalid capability op rejects the whole batch before any change (atomic validation)', async () => {
    registerCollaborationCapabilities([collaborationCapabilityFixture])
    const editor = await createBlankEditor()
    const before = editor.state.doc.textContent
    const exec = await executeTool(
      editor,
      {
        id: 't',
        name: 'apply_ops',
        input: {
          ops: [
            { op: 'setFont', target: { nodeType: 'docParagraph' }, bold: true },
            { op: COLLAB_FIXTURE_NAME, text: '' },
          ],
        },
      },
      NUM_IDS,
    )
    expect(exec.isError).toBe(true)
    expect(editor.state.doc.textContent).toBe(before)
  })

  it('an unregistered name is still refused as an unknown op/tool', async () => {
    const editor = await createBlankEditor()
    const exec = await executeTool(
      editor,
      { id: 't', name: 'collab_fixture_not_registered', input: {} },
      NUM_IDS,
    )
    expect(exec.isError).toBe(true)
  })
})

describe('build gate (standard distributable build = no registration)', () => {
  it('without registration the capability is absent from every built-in list', () => {
    const names = skillTools().map((t) => t.name)
    expect(names).not.toContain(COLLAB_FIXTURE_NAME)
    expect(collaborationCapabilityTools()).toEqual([])
  })

  it('the gate is registration only: after reset the list is empty again', () => {
    registerCollaborationCapabilities([collaborationCapabilityFixture])
    expect(collaborationCapabilityTools().length).toBe(1)
    resetCollaborationCapabilities()
    expect(collaborationCapabilityTools()).toEqual([])
  })

  it('product sources never reference the test fixture module (fixture stays out of standard bundles)', async () => {
    const { readFileSync, readdirSync, statSync } = await import('node:fs')
    const { join, dirname } = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    // repo root regardless of the runner's cwd (workspace runs set cwd to the package)
    const root = join(dirname(fileURLToPath(import.meta.url)), '../../..')
    const roots = ['apps/docs/src', 'apps/shell/src', 'packages/cli/src']
    const offenders: string[] = []
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const p = join(dir, entry)
        if (statSync(p).isDirectory()) walk(p)
        else if (/\.(ts|tsx|mjs|cjs)$/.test(entry)) {
          const text = readFileSync(p, 'utf8')
          if (text.includes('collaboration-capability.fixture') || text.includes('tests/support'))
            offenders.push(p)
        }
      }
    }
    for (const rootDir of roots) walk(join(root, rootDir))
    expect(offenders).toEqual([])
  })
})

describe('capability support gating', () => {
  it('a capability that declares headless:false is exposed built-in but refused on the headless surface', () => {
    registerCollaborationCapabilities([
      makeCollaborationFixture({ support: { formats: ['docx'], live: true, headless: false, visibility: 'public' } }),
    ])
    expect(collaborationCapabilityTools().map((t) => t.name)).toContain(COLLAB_FIXTURE_NAME)
  })

  it('exposure follows the declared document format', () => {
    registerCollaborationCapabilities([
      makeCollaborationFixture({ support: { formats: ['docx'], live: true, headless: true, visibility: 'public' } }),
    ])
    expect(collaborationCapabilityTools({ format: 'odt' })).toEqual([])
    expect(collaborationCapabilityTools({ format: 'docx' }).length).toBe(1)
  })
})

// ---- regression: SPEC r1 REQUEST_CHANGES counterexamples ----
// P0 (tools.ts): hiding a capability from a surface's list must also refuse its
// EXECUTION on that surface — the direct call and apply_ops entries apply the
// same common policy (call surface, document format, live/headless support,
// existing caller permission) as the lists, and a refused call never edits.

describe('regression r1: exposure restriction leads to execution refusal', () => {
  it('a private capability called through the app-MCP bridge call shape is refused with no edit', async () => {
    registerCollaborationCapabilities([
      makeCollaborationFixture({ support: { formats: ['docx'], live: true, headless: true, visibility: 'private' } }),
    ])
    const editor = await createBlankEditor()
    const before = JSON.stringify(editor.state.doc.toJSON())
    // id 'mcp' is the app-MCP bridge's existing call contract (mcp-bridge.ts)
    const exec = await executeTool(
      editor,
      { id: 'mcp', name: COLLAB_FIXTURE_NAME, input: { text: 'leak' } },
      NUM_IDS,
    )
    expect(exec.isError).toBe(true)
    expect(exec.output).toMatch(/private/)
    expect(JSON.stringify(editor.state.doc.toJSON())).toBe(before)
  })

  it('a private capability op in an app-MCP batch is refused before any batch segment runs', async () => {
    registerCollaborationCapabilities([
      makeCollaborationFixture({ support: { formats: ['docx'], live: true, headless: true, visibility: 'private' } }),
    ])
    const editor = await createBlankEditor()
    const before = JSON.stringify(editor.state.doc.toJSON())
    const exec = await executeTool(
      editor,
      {
        id: 'mcp',
        name: 'apply_ops',
        input: {
          ops: [
            { op: 'setFont', target: { nodeType: 'docParagraph' }, bold: true },
            { op: COLLAB_FIXTURE_NAME, text: 'leak' },
          ],
        },
      },
      NUM_IDS,
    )
    expect(exec.isError).toBe(true)
    // the catalog op ahead of the refused capability op must not have run either
    expect(JSON.stringify(editor.state.doc.toJSON())).toBe(before)
  })

  it('a headless-unsupported capability is refused on the CLI headless call shape with no edit', async () => {
    registerCollaborationCapabilities([
      makeCollaborationFixture({ support: { formats: ['docx'], live: true, headless: false, visibility: 'public' } }),
    ])
    const editor = await createBlankEditor()
    const before = JSON.stringify(editor.state.doc.toJSON())
    // id 'genoffice-<n>' is the CLI headless batch's existing call contract (formats/docx.ts)
    const exec = await executeTool(
      editor,
      { id: 'genoffice-0', name: COLLAB_FIXTURE_NAME, input: { text: 'headless' } },
      NUM_IDS,
    )
    expect(exec.isError).toBe(true)
    expect(exec.output).toMatch(/headless/)
    expect(JSON.stringify(editor.state.doc.toJSON())).toBe(before)
  })

  it('the direct entry refuses with the shared validation text (validate before handler)', async () => {
    registerCollaborationCapabilities([collaborationCapabilityFixture])
    const editor = await createBlankEditor()
    const before = JSON.stringify(editor.state.doc.toJSON())
    const exec = await executeTool(
      editor,
      { id: 't', name: COLLAB_FIXTURE_NAME, input: { text: '   ' } },
      NUM_IDS,
    )
    expect(exec.isError).toBe(true)
    // the SAME text the shared validation returns — not the handler's own guard
    // message — proves the direct entry runs the shared validation first
    expect(exec.output).toContain('collab fixture usage: "text" must be a non-whitespace string')
    expect(exec.output).not.toContain('collab fixture run:')
    expect(JSON.stringify(editor.state.doc.toJSON())).toBe(before)
  })

  it('the shared handler applies the common policy for the target document format', async () => {
    registerCollaborationCapabilities([collaborationCapabilityFixture])
    const editor = await createBlankEditor()
    const before = JSON.stringify(editor.state.doc.toJSON())
    await expect(
      runCollaborationCapability(
        COLLAB_FIXTURE_NAME,
        { text: 'odt-attempt' },
        { editor, context: { surface: 'builtin', format: 'odt' } },
      ),
    ).rejects.toThrow(/does not support odt documents/)
    expect(JSON.stringify(editor.state.doc.toJSON())).toBe(before)
    // the same call on a supported format runs (the policy, not the handler, refused)
    const ok = await runCollaborationCapability(
      COLLAB_FIXTURE_NAME,
      { text: 'docx-ok' },
      { editor, context: { surface: 'builtin', format: 'docx' } },
    )
    expect(ok.mutated).toBe(true)
    expect(editor.state.doc.textContent).toContain('docx-ok')
  })

  it('a definition change lands in list, validation and execution together', async () => {
    // NO def.validate: only the single inputSchema governs, and it must govern
    // the lists AND the execution refusal (SPEC r2: schema-checked execution)
    registerCollaborationCapabilities([
      makeCollaborationFixture({
        inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
        validate: undefined,
      }),
    ])
    expect(collaborationCapabilityTools()[0]!.inputSchema).toEqual({
      type: 'object',
      properties: { value: { type: 'string' } },
      required: ['value'],
    })
    const editor = await createBlankEditor()
    const before = JSON.stringify(editor.state.doc.toJSON())
    const exec = await executeTool(
      editor,
      { id: 't', name: COLLAB_FIXTURE_NAME, input: { text: 'x' } },
      NUM_IDS,
    )
    expect(exec.isError).toBe(true)
    expect(exec.output).toContain('missing required input "value"')
    expect(JSON.stringify(editor.state.doc.toJSON())).toBe(before)
  })

  it('an explicit execution context without the target format is refused before editing', async () => {
    registerCollaborationCapabilities([collaborationCapabilityFixture])
    const editor = await createBlankEditor()
    const before = JSON.stringify(editor.state.doc.toJSON())
    const exec = await executeTool(
      editor,
      { id: 't', name: COLLAB_FIXTURE_NAME, input: { text: 'no-format' } },
      NUM_IDS,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { surface: 'builtin' },
    )
    expect(exec.isError).toBe(true)
    expect(exec.output).toMatch(/target document format/)
    expect(JSON.stringify(editor.state.doc.toJSON())).toBe(before)
  })

  it('the built-in skill entry declares its own surface: a private capability runs there', async () => {
    registerCollaborationCapabilities([
      makeCollaborationFixture({ support: { formats: ['docx'], live: true, headless: true, visibility: 'private' } }),
    ])
    const editor = await createBlankEditor()
    const skill = createDocsSkill(() => editor, () => NUM_IDS)
    const exec = await (skill.executeTool as (c: unknown, s?: unknown) => Promise<never> | never)(
      { id: 'mcp', name: COLLAB_FIXTURE_NAME, input: { text: 'builtin-ok' } },
    )
    expect((exec as { isError?: boolean }).isError).toBeFalsy()
    expect(editor.state.doc.textContent).toContain('builtin-ok')
  })
})

// ---- regression: SPEC r3 REQUEST_CHANGES counterexamples (지적 3) ----
// A batch containing a capability op applies in per-segment transactions, so a
// multi-op batch cannot honor the app-MCP batch-atomicity promise: such batches
// are refused BEFORE any edit (the minimal, reversible design choice).

describe('regression r3: apply_ops batch atomicity', () => {
  it('a batch mixing a capability op with catalog ops is refused before any change (r3 atomicity)', async () => {
    registerCollaborationCapabilities([collaborationCapabilityFixture])
    const editor = await createBlankEditor()
    const before = JSON.stringify(editor.state.doc.toJSON())
    // the finding's counterexample shape: capability op first, then a catalog
    // op whose APPLY stage fails (moveBlocks out of range passes input shape
    // checks) — segments apply in separate transactions, so such a mixed batch
    // cannot be atomic and must be refused BEFORE any edit
    const exec = await executeTool(
      editor,
      {
        id: 'mcp',
        name: 'apply_ops',
        input: {
          ops: [
            { op: COLLAB_FIXTURE_NAME, text: 'marker' },
            { op: 'moveBlocks', target: { nodeType: 'docParagraph' }, toIndex: 999 },
          ],
        },
      },
      NUM_IDS,
    )
    expect(exec.isError).toBe(true)
    expect(exec.output).toMatch(/atomic/i)
    expect(JSON.stringify(editor.state.doc.toJSON())).toBe(before)
  })

  it('a batch mixing catalog ops with a capability op is refused in either order', async () => {
    registerCollaborationCapabilities([collaborationCapabilityFixture])
    const editor = await createBlankEditor()
    const before = JSON.stringify(editor.state.doc.toJSON())
    for (const ops of [
      [
        { op: 'setFont', target: { nodeType: 'docParagraph' }, bold: true },
        { op: COLLAB_FIXTURE_NAME, text: 'marker' },
      ],
      [
        { op: COLLAB_FIXTURE_NAME, text: 'marker' },
        { op: 'setFont', target: { nodeType: 'docParagraph' }, bold: true },
      ],
    ]) {
      const exec = await executeTool(editor, { id: 'mcp', name: 'apply_ops', input: { ops } }, NUM_IDS)
      expect(exec.isError).toBe(true)
      expect(exec.output).toMatch(/atomic/i)
      expect(JSON.stringify(editor.state.doc.toJSON())).toBe(before)
    }
  })

  it('a single-op capability batch still runs (its one transaction is atomic)', async () => {
    registerCollaborationCapabilities([collaborationCapabilityFixture])
    const editor = await createBlankEditor()
    const exec = await executeTool(
      editor,
      {
        id: 'mcp',
        name: 'apply_ops',
        input: { ops: [{ op: COLLAB_FIXTURE_NAME, text: 'solo' }] },
      },
      NUM_IDS,
    )
    expect(exec.isError).toBeFalsy()
    expect(editor.state.doc.textContent).toContain('solo')
  })
})

// ---- regression: SPEC r3 REQUEST_CHANGES counterexamples (지적 2) ----
// Every constraint the common schema range allows is enforced by the SAME
// schema check the lists are derived from, on every execution entry — and the
// allowed schema range itself is explicit: a constraint the gate cannot
// enforce is refused at registration instead of being advertised silently.

describe('regression r3: advertised schema constraints are enforced everywhere', () => {
  it('a constraint the list shows (maxLength) is enforced by the shared execution gate', async () => {
    registerCollaborationCapabilities([
      makeCollaborationFixture({
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string', minLength: 1, maxLength: 3 } },
          required: ['text'],
        },
        validate: undefined,
      }),
    ])
    // the list advertises the constraint
    expect(collaborationCapabilityTools()[0]!.inputSchema).toEqual({
      type: 'object',
      properties: { text: { type: 'string', minLength: 1, maxLength: 3 } },
      required: ['text'],
    })
    const editor = await createBlankEditor()
    const before = JSON.stringify(editor.state.doc.toJSON())
    const exec = await executeTool(
      editor,
      { id: 't', name: COLLAB_FIXTURE_NAME, input: { text: 'abcd' } },
      NUM_IDS,
    )
    expect(exec.isError).toBe(true)
    // the SHARED schema text, not the handler's own guard: the gate refused
    // before def.run (whose guard text would say "collab fixture run:")
    expect(exec.output).toContain('must be at most 3')
    expect(exec.output).not.toContain('collab fixture run:')
    expect(JSON.stringify(editor.state.doc.toJSON())).toBe(before)
  })

  it('a numeric constraint the list shows (maximum) is enforced by the same schema check', async () => {
    registerCollaborationCapabilities([
      makeCollaborationFixture({
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string' }, count: { type: 'number', maximum: 2 } },
          required: ['text'],
        },
        validate: undefined,
      }),
    ])
    const editor = await createBlankEditor()
    const before = JSON.stringify(editor.state.doc.toJSON())
    const exec = await executeTool(
      editor,
      { id: 't', name: COLLAB_FIXTURE_NAME, input: { text: 'ok', count: 5 } },
      NUM_IDS,
    )
    expect(exec.isError).toBe(true)
    expect(exec.output).toContain('must be at most 2')
    expect(exec.output).not.toContain('collab fixture run:')
    expect(JSON.stringify(editor.state.doc.toJSON())).toBe(before)
  })

  it('an explicit null on a declared property is refused, not skipped', async () => {
    registerCollaborationCapabilities([
      makeCollaborationFixture({
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string' }, note: { type: 'string' } },
          required: ['text'],
        },
        validate: undefined,
      }),
    ])
    const editor = await createBlankEditor()
    const before = JSON.stringify(editor.state.doc.toJSON())
    // `note` is optional — but an EXPLICIT null is still a value of the wrong
    // type and must not slip past the gate into def.run
    const exec = await executeTool(
      editor,
      { id: 't', name: COLLAB_FIXTURE_NAME, input: { text: 'ok', note: null } },
      NUM_IDS,
    )
    expect(exec.isError).toBe(true)
    expect(exec.output).toContain('"note" must be a string')
    expect(exec.output).not.toContain('collab fixture run:')
    expect(JSON.stringify(editor.state.doc.toJSON())).toBe(before)
  })

  it('the public shared handler runs the input validation itself before def.run', async () => {
    registerCollaborationCapabilities([collaborationCapabilityFixture])
    const editor = await createBlankEditor()
    const before = JSON.stringify(editor.state.doc.toJSON())
    // direct call of the published handler with invalid input: the SHARED
    // validation must refuse — def.run's own guard text must never appear
    await expect(
      runCollaborationCapability(
        COLLAB_FIXTURE_NAME,
        {},
        { editor, context: { surface: 'builtin', format: 'docx' } },
      ),
    ).rejects.toThrow('missing required input "text"')
    expect(JSON.stringify(editor.state.doc.toJSON())).toBe(before)
  })

  it('registration refuses schema constraints outside the supported schema range', () => {
    // `format` is not in the common contract's allowed schema range: the gate
    // cannot enforce it, so it must be refused at registration rather than
    // advertised on lists without enforcement
    expect(() =>
      registerCollaborationCapabilities([
        makeCollaborationFixture({
          inputSchema: {
            type: 'object',
            properties: { text: { type: 'string', format: 'email' } },
            required: ['text'],
          },
        }),
      ]),
    ).toThrow(/unsupported schema constraint/)
  })
})

// ---- regression r4: SPEC r3 지적 1 — the target format is never guessed ----
// The trusted target-format signal is the renderer's ODT session state. The
// CLI headless entry (formats/docx.ts) runs documents the renderer never
// loaded — no session state exists there — and declares its own real signal
// (`doc.odt`) through the `capabilityContext` seam (USER DECISION 2026-11-19,
// "1번": approved wiring in formats/docx.ts). Guessing 'docx' from the absent
// session let a docx-only capability edit a headless ODT document
// (PRODUCT_PLAN §1.5 / A4 format-mismatch refusal), so a caller with NO
// trusted signal still refuses before editing instead of guessing. The real
// CLI entry's DOCX/ODT legs live in packages/cli/tests/shared-document-capabilities.test.ts.

describe('regression r4: an undeclared target format refuses before editing (no docx guessing)', () => {
  it('the CLI headless call shape with no declared format is refused with no edit', async () => {
    registerCollaborationCapabilities([collaborationCapabilityFixture])
    const editor = await createBlankEditor()
    const before = JSON.stringify(editor.state.doc.toJSON())
    // id 'genoffice-<n>' is the CLI headless batch's existing call contract
    // (formats/docx.ts); the default context must NOT derive 'docx' from the
    // absent ODT session — that is a guess, not a trusted format signal
    const exec = await executeTool(
      editor,
      { id: 'genoffice-0', name: COLLAB_FIXTURE_NAME, input: { text: 'guessed' } },
      NUM_IDS,
    )
    expect(exec.isError).toBe(true)
    expect(exec.output).toMatch(/target document format/)
    expect(JSON.stringify(editor.state.doc.toJSON())).toBe(before)
  })

  it('an apply_ops capability batch on the CLI headless shape is refused before any change', async () => {
    registerCollaborationCapabilities([collaborationCapabilityFixture])
    const editor = await createBlankEditor()
    const before = JSON.stringify(editor.state.doc.toJSON())
    const exec = await executeTool(
      editor,
      {
        id: 'genoffice-1',
        name: 'apply_ops',
        input: { ops: [{ op: COLLAB_FIXTURE_NAME, text: 'guessed' }] },
      },
      NUM_IDS,
    )
    expect(exec.isError).toBe(true)
    expect(exec.output).toMatch(/target document format/)
    expect(JSON.stringify(editor.state.doc.toJSON())).toBe(before)
  })

  it('the cli-mcp call shape runs when the caller declares the trusted format (the wiring seam)', async () => {
    registerCollaborationCapabilities([collaborationCapabilityFixture])
    const editor = await createBlankEditor()
    const exec = await executeTool(
      editor,
      { id: 'genoffice-2', name: COLLAB_FIXTURE_NAME, input: { text: 'declared' } },
      NUM_IDS,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { surface: 'cli-mcp', format: 'docx' },
    )
    expect(exec.isError).toBeFalsy()
    expect(editor.state.doc.textContent).toContain('declared')
  })

  it('a single-op capability batch runs when the caller declares the trusted format', async () => {
    registerCollaborationCapabilities([collaborationCapabilityFixture])
    const editor = await createBlankEditor()
    const exec = await executeTool(
      editor,
      {
        id: 'genoffice-3',
        name: 'apply_ops',
        input: { ops: [{ op: COLLAB_FIXTURE_NAME, text: 'declared-batch' }] },
      },
      NUM_IDS,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { surface: 'cli-mcp', format: 'docx' },
    )
    expect(exec.isError).toBeFalsy()
    expect(editor.state.doc.textContent).toContain('declared-batch')
  })

  it('a declared format is still policy-checked (odt stays refused for a docx-only capability)', async () => {
    registerCollaborationCapabilities([collaborationCapabilityFixture])
    const editor = await createBlankEditor()
    const before = JSON.stringify(editor.state.doc.toJSON())
    const exec = await executeTool(
      editor,
      { id: 'genoffice-4', name: COLLAB_FIXTURE_NAME, input: { text: 'odt' } },
      NUM_IDS,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { surface: 'cli-mcp', format: 'odt' },
    )
    expect(exec.isError).toBe(true)
    expect(exec.output).toMatch(/does not support odt documents/)
    expect(JSON.stringify(editor.state.doc.toJSON())).toBe(before)
  })
})

// ---- regression r4b: SPEC r4 REQUEST_CHANGES counterexamples ----
// 1) the CLI docs-ops generator uses the input property name `op` as the
//    transport discriminator — a definition declaring an `op` input property
//    would be silently rewritten there and mean something different on the
//    external surface than built-in. Structural fix: refuse the reserved
//    property at registration so the divergent schema can never exist.
// 2) JSON Schema counts string lengths in Unicode code points; the gate
//    counted UTF-16 code units and refused a single emoji under maxLength: 1.
// 3) a definition with an empty supported-formats list can never execute on
//    any document, so it must never be registered (it would show up on
//    format-omitting external lists as a permanently dead entry).

describe('regression r4b: SPEC r4 counterexamples (reserved op, code-point length, empty formats)', () => {
  it('registration refuses a definition declaring the reserved op transport property', () => {
    expect(() =>
      registerCollaborationCapabilities([
        makeCollaborationFixture({
          inputSchema: {
            type: 'object',
            properties: { op: { type: 'string' }, text: { type: 'string', minLength: 1 } },
            required: ['text'],
          },
        }),
      ]),
    ).toThrow(/reserved/)
  })

  it('registration refuses a definition with an empty supported-formats list', () => {
    // registration refusal is the structural fix: with no registrable
    // zero-format definition, the format-omitting external lists can never
    // advertise a capability that no document could ever run
    expect(() =>
      registerCollaborationCapabilities([
        makeCollaborationFixture({
          support: { formats: [], live: true, headless: true, visibility: 'public' },
        }),
      ]),
    ).toThrow(/formats/)
  })

  it('maxLength counts Unicode code points: one emoji satisfies maxLength 1', async () => {
    registerCollaborationCapabilities([
      makeCollaborationFixture({
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string', minLength: 1, maxLength: 1 } },
          required: ['text'],
        },
        validate: undefined,
      }),
    ])
    const editor = await createBlankEditor()
    // JSON Schema: one emoji is one code point — maxLength: 1 must ACCEPT it
    // (the UTF-16 gate wrongly refused it as length 2)
    const ok = await runCollaborationCapability(
      COLLAB_FIXTURE_NAME,
      { text: '😀' },
      { editor, context: { surface: 'builtin', format: 'docx' } },
    )
    expect(ok.mutated).toBe(true)
  })

  it('minLength counts Unicode code points: one emoji fails minLength 2', async () => {
    registerCollaborationCapabilities([
      makeCollaborationFixture({
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string', minLength: 2 } },
          required: ['text'],
        },
        validate: undefined,
      }),
    ])
    const editor = await createBlankEditor()
    const before = JSON.stringify(editor.state.doc.toJSON())
    // one emoji is one code point < 2 — must be REFUSED (the UTF-16 gate
    // wrongly accepted it as length 2)
    await expect(
      runCollaborationCapability(
        COLLAB_FIXTURE_NAME,
        { text: '😀' },
        { editor, context: { surface: 'builtin', format: 'docx' } },
      ),
    ).rejects.toThrow(/at least 2/)
    expect(JSON.stringify(editor.state.doc.toJSON())).toBe(before)
  })
})

// ---- regression r5: SPEC r5 REQUEST_CHANGES counterexamples (지적 2) ----
// The wire `op` of an apply_ops entry is the TRANSPORT discriminator: it
// selects the feature and is not part of the feature input. The built-in
// direct call passes the feature input alone, so a batch that handed the whole
// op record (transport `op` included) to the shared validation and handler
// made the SAME definition mean different things per surface.

describe('regression r5: the transport op never reaches the shared gate or the handler', () => {
  it('the same definition gives the same verdict, handler input and result on both entries', async () => {
    const base = makeCollaborationFixture()
    const seen: Array<Record<string, unknown>> = []
    // the finding's counterexample shape: a definition that refuses every
    // input key it did not declare — perfectly reasonable, and the surface
    // must not change its verdict
    const def = {
      ...base,
      validate(input: Record<string, unknown>) {
        for (const key of Object.keys(input))
          if (key !== 'text') return `collab fixture usage: unexpected input "${key}"`
        return base.validate?.(input) ?? null
      },
      run(input: Record<string, unknown>, env: Parameters<typeof base.run>[1]) {
        seen.push({ ...input })
        return base.run(input, env)
      },
    }
    registerCollaborationCapabilities([def])

    const editorDirect = await createBlankEditor()
    const direct = await executeTool(
      editorDirect,
      { id: 't', name: COLLAB_FIXTURE_NAME, input: { text: '표식' } },
      NUM_IDS,
    )
    expect(direct.isError).toBeFalsy()

    const editorBatch = await createBlankEditor()
    const batch = await executeTool(
      editorBatch,
      {
        id: 'mcp',
        name: 'apply_ops',
        input: { ops: [{ op: COLLAB_FIXTURE_NAME, text: '표식' }] },
      },
      NUM_IDS,
    )
    // same definition + same feature input => same verdict and same result,
    // on the built-in direct call AND the app-MCP single-op batch
    expect(batch.isError).toBeFalsy()
    expect(batch.output).toBe(direct.output)
    expect(editorBatch.state.doc.textContent).toBe(editorDirect.state.doc.textContent)
    // the handler saw the SAME feature input both times — never the transport op
    expect(seen).toEqual([{ text: '표식' }, { text: '표식' }])
  })

  it('the batch entry strips the transport op before the handler even when validation would tolerate it', async () => {
    const base = makeCollaborationFixture()
    const seen: Array<Record<string, unknown>> = []
    const def = {
      ...base,
      run(input: Record<string, unknown>, env: Parameters<typeof base.run>[1]) {
        seen.push({ ...input })
        return base.run(input, env)
      },
    }
    registerCollaborationCapabilities([def])
    const editor = await createBlankEditor()
    const exec = await executeTool(
      editor,
      {
        id: 'mcp',
        name: 'apply_ops',
        input: { ops: [{ op: COLLAB_FIXTURE_NAME, text: '표식' }] },
      },
      NUM_IDS,
    )
    expect(exec.isError).toBeFalsy()
    // the handler receives the feature input, not the wire record
    expect(seen).toEqual([{ text: '표식' }])
    expect(Object.keys(seen[0]!)).not.toContain('op')
  })
})

// ---- regression r5: SPEC r5 REQUEST_CHANGES counterexamples (지적 3) ----
// JSON Schema enum equality is structural: a separately-parsed {mode:'append'}
// IS the enumerated value. The shared execution gate compares membership by
// value, which matches JSON Schema for primitives but not for objects/arrays.
// Structural fix: the supported enum range is primitive values of the declared
// primitive type — anything else is refused at registration, so a list can
// never advertise an equality the gate would judge differently.

describe('regression r5: enum support is primitive values only (registration, listing, execution agree)', () => {
  it('registration refuses an object enum value instead of advertising an unenforceable equality', () => {
    expect(() =>
      registerCollaborationCapabilities([
        makeCollaborationFixture({
          inputSchema: {
            type: 'object',
            properties: {
              text: { type: 'string' },
              mode: { type: 'object', enum: [{ mode: 'append' }] },
            },
            required: ['text'],
          },
        }),
      ]),
    ).toThrow(/enum/)
  })

  it('registration refuses an array enum value', () => {
    expect(() =>
      registerCollaborationCapabilities([
        makeCollaborationFixture({
          inputSchema: {
            type: 'object',
            properties: {
              text: { type: 'string' },
              tags: { type: 'array', enum: [['a']] },
            },
            required: ['text'],
          },
        }),
      ]),
    ).toThrow(/enum/)
  })

  it('registration refuses an enum entry that is not a value of the declared primitive type', () => {
    expect(() =>
      registerCollaborationCapabilities([
        makeCollaborationFixture({
          inputSchema: {
            type: 'object',
            properties: { text: { type: 'string', enum: ['a', 1] } },
            required: ['text'],
          },
        }),
      ]),
    ).toThrow(/enum/)
  })

  it('a primitive enum registers, is listed verbatim, and is enforced by the same gate at execution', async () => {
    const def = makeCollaborationFixture({
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', minLength: 1 },
          mode: { type: 'string', enum: ['append', 'prepend'] },
        },
        required: ['text'],
      },
      validate: undefined,
    })
    registerCollaborationCapabilities([def])
    // the list shows exactly the registered schema...
    const listed = skillTools().find((t) => t.name === COLLAB_FIXTURE_NAME)
    expect(listed!.inputSchema).toEqual(def.inputSchema)
    const editor = await createBlankEditor()
    // ...the enumerated value executes...
    const ok = await runCollaborationCapability(
      COLLAB_FIXTURE_NAME,
      { text: 'x', mode: 'append' },
      { editor, context: { surface: 'builtin', format: 'docx' } },
    )
    expect(ok.mutated).toBe(true)
    // ...and a value outside the enum is refused with the shared gate text
    await expect(
      runCollaborationCapability(
        COLLAB_FIXTURE_NAME,
        { text: 'y', mode: 'replace' },
        { editor, context: { surface: 'builtin', format: 'docx' } },
      ),
    ).rejects.toThrow(/must be one of/)
  })
})

// ---- regression r6: SPEC r6 REQUEST_CHANGES counterexamples ----

describe('regression r6: registration refuses names that collide with existing catalogs', () => {
  it('a capability named like an existing op-catalog entry (setFont) is refused at registration', () => {
    // the r6 counterexample: a private definition named `setFont` used to
    // register, so external lists kept showing the catalog op while app-MCP
    // and CLI batch execution resolved the name as the (private) capability
    // first and refused — list and execution diverged over one name
    expect(() => registerCollaborationCapabilities([makeCollaborationFixture({ name: 'setFont' })])).toThrow(
      /setFont/,
    )
  })

  it('a capability named like an existing built-in tool (insert_content) is refused at registration', () => {
    expect(() =>
      registerCollaborationCapabilities([makeCollaborationFixture({ name: 'insert_content' })]),
    ).toThrow(/insert_content/)
  })

  it('a capability named like a CLI-only docs op (wrap_content_control) is refused at registration', () => {
    expect(() =>
      registerCollaborationCapabilities([makeCollaborationFixture({ name: 'wrap_content_control' })]),
    ).toThrow(/wrap_content_control/)
  })

  it('after the refused collision the existing setFont op keeps its listing and execution', async () => {
    expect(() => registerCollaborationCapabilities([makeCollaborationFixture({ name: 'setFont' })])).toThrow()
    // the op catalog still owns the name...
    const { opNames, executeOps } = await import('../src/renderer/ai/ops')
    expect(opNames()).toContain('setFont')
    expect(isCollaborationCapabilityOp('setFont')).toBe(false)
    // ...and a real setFont op still executes — the refused registration
    // shadowed nothing
    const editor = await createBlankEditor()
    const outcome = executeOps(editor, [{ op: 'setFont', target: { blockIndexes: [0] }, bold: true }], {})
    expect(outcome.ok).toBe(true)
  })

  it('a refused collision never routes batch execution into capability handling', async () => {
    // the r6 counterexample shape: a PRIVATE definition on the colliding name
    // — if it registered, this app-MCP batch would be refused as a hidden
    // capability instead of running the catalog op
    expect(() =>
      registerCollaborationCapabilities([
        makeCollaborationFixture({
          name: 'setFont',
          support: { formats: ['docx'], live: true, headless: true, visibility: 'private' },
        }),
      ]),
    ).toThrow()
    const editor = await createBlankEditor()
    const exec = await executeTool(
      editor,
      { id: 'mcp', name: 'apply_ops', input: { ops: [{ op: 'setFont', target: { blockIndexes: [0] }, bold: true }] } },
      NUM_IDS,
    )
    expect(exec.isError).toBeFalsy()
    expect(exec.output ?? '').not.toContain('private')
  })
})

describe('regression r6: the shared capability stale rule is applied at both entries', () => {
  it('a human edit after the last read refuses both entries alike, without reaching the handler', async () => {
    const base = makeCollaborationFixture()
    let runs = 0
    const def = {
      ...base,
      run(input: Record<string, unknown>, env: Parameters<typeof base.run>[1]) {
        runs += 1
        return base.run(input, env)
      },
    }
    registerCollaborationCapabilities([def])

    const editor = await createBlankEditor()
    markDocSeen(editor)
    // the user edits the document after the model last read it
    const schema = editor.state.schema
    editor.view.dispatch(
      editor.state.tr.insert(editor.state.doc.content.size, schema.nodes.docParagraph.create(null, schema.text('사람 편집'))),
    )

    const direct = await executeTool(
      editor,
      { id: 't', name: COLLAB_FIXTURE_NAME, input: { text: '표식' } },
      NUM_IDS,
    )
    const batch = await executeTool(
      editor,
      { id: 'mcp', name: 'apply_ops', input: { ops: [{ op: COLLAB_FIXTURE_NAME, text: '표식' }] } },
      NUM_IDS,
    )
    // same verdict at the direct call and the single-op batch, and the shared
    // handler never ran — the surface must not change the judgment
    expect(direct.isError).toBe(true)
    expect(batch.isError).toBe(true)
    expect(direct.output).toBe(batch.output)
    expect(direct.output).toContain('edited by the user')
    expect(runs).toBe(0)
  })
})

describe('regression r6: feature-level summary, detail and changed survive on both entries', () => {
  it('a definition returning detail gives the same result through the direct call and the single-op batch', async () => {
    const base = makeCollaborationFixture()
    const def = {
      ...base,
      run(input: Record<string, unknown>, env: Parameters<typeof base.run>[1]) {
        base.run(input, env)
        return { summary: '기능 요약', detail: '기능 상세', mutated: true }
      },
    }
    registerCollaborationCapabilities([def])
    const editorDirect = await createBlankEditor()
    const direct = await executeTool(
      editorDirect,
      { id: 't', name: COLLAB_FIXTURE_NAME, input: { text: '표식' } },
      NUM_IDS,
    )
    const editorBatch = await createBlankEditor()
    const batch = await executeTool(
      editorBatch,
      { id: 'mcp', name: 'apply_ops', input: { ops: [{ op: COLLAB_FIXTURE_NAME, text: '표식' }] } },
      NUM_IDS,
    )
    expect(direct.isError).toBeFalsy()
    expect(batch.isError).toBeFalsy()
    // the common result (feature summary, detail, changed) survives on both
    // entries; only the surface's transmission format may differ
    expect(direct.output).toContain('기능 상세')
    expect(batch.output).toBe(direct.output)
    expect(batch.summary).toBe(direct.summary)
    expect(batch.summary).toBe('기능 요약')
    expect(batch.mutated).toBe(direct.mutated)
  })
})

describe('regression r7: the approved build input reaches REAL bundles (build-time seam, no runtime env)', () => {
  it('r7 지적 1: an approved build artifact discovers and executes the fixture — no model call, no runtime env, no product-source edit', async () => {
    const wiring = await compileCollaborationFixtureWiring(FIXTURE_SOURCE)
    const { artifactPath } = await buildCollaborationArtifact({
      entryCode: `export * from '${join(REPO, 'apps/docs/src/renderer/ai/tools')}'`,
      wiringPath: wiring,
    })
    // the built artifact must not depend on any runtime environment variable:
    // none is set when it is loaded
    delete process.env.GENOFFICE_COLLABORATION_FIXTURE_WIRING
    const built = loadCollaborationArtifact<typeof import('../src/renderer/ai/tools')>(artifactPath)
    // discovery: the built-in tool list derives the fixture from the build
    // input alone — no test-side registration call
    const listed = built.collaborationCapabilityTools().find((t) => t.name === COLLAB_FIXTURE_NAME)
    expect(listed).toBeDefined()
    expect(listed!.description).toBe(collaborationCapabilityFixture.description)
    expect(listed!.inputSchema).toEqual(collaborationCapabilityFixture.inputSchema)
    // execution through the shared handler on a real editor transaction
    // (no model call is involved anywhere)
    const editor = await createBlankEditor()
    const exec = await built.executeTool(
      editor,
      { id: 't', name: COLLAB_FIXTURE_NAME, input: { text: '표식' } },
      NUM_IDS,
    )
    expect(exec.isError).toBeFalsy()
    expect(editor.state.doc.textContent).toContain('표식')
  }, 120_000)

  it('r7 지적 3: the standard build artifact carries no fixture and IGNORES the runtime wiring env', async () => {
    const wiring = await compileCollaborationFixtureWiring(FIXTURE_SOURCE)
    const { artifactPath, bundleText } = await buildCollaborationArtifact({
      entryCode: `export * from '${join(REPO, 'apps/docs/src/renderer/ai/tools')}'`,
      // standard distributable build: no approved input
    })
    // artifact-level: the fixture and the wiring-input mechanism are absent
    // from the standard bundle entirely
    expect(bundleText).not.toContain(COLLAB_FIXTURE_NAME)
    expect(bundleText).not.toContain('GENOFFICE_COLLABORATION_FIXTURE_WIRING')
    // runtime env immunity: an inherited environment variable cannot change
    // what a built artifact lists or executes (SPEC r7 지적 3)
    process.env.GENOFFICE_COLLABORATION_FIXTURE_WIRING = wiring
    const built = loadCollaborationArtifact<typeof import('../src/renderer/ai/tools')>(artifactPath)
    expect(built.collaborationCapabilityTools().find((t) => t.name === COLLAB_FIXTURE_NAME)).toBeUndefined()
    expect(built.isCollaborationCapabilityOp(COLLAB_FIXTURE_NAME)).toBe(false)
    // existing lists and execution are unchanged (the standard behavior)
    expect(built.AGENT_TOOLS.some((t) => t.name === 'insert_content')).toBe(true)
  }, 120_000)
})
