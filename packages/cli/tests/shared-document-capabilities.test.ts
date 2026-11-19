import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import JSZip from 'jszip'
import { collaborationOpVariant, loadTypedSchemas } from '../src/mcp/op-schemas'
import {
  COLLAB_FIXTURE_NAME,
  collaborationCapabilityFixture,
  makeCollaborationFixture,
} from '../../../apps/docs/tests/support/collaboration-capability.fixture'
import { run, tempDir } from './helpers'
import { writeFormOdt } from './odt-fixtures'

/**
 * C01 shared document capabilities: one capability definition registered once
 * must surface on the EXTERNAL (CLI-MCP) op list with the same identifier and
 * input format the built-in list shows — generated, not duplicated. Private or
 * unsupported capabilities are never auto-exposed externally, and with no
 * registration (standard distributable build) the external list is unchanged.
 */

type DocsOpsSchema = { type?: string; items?: { anyOf?: Array<{ properties?: Record<string, unknown>; required?: string[] }> } }

async function zipText(path: string, entry: string): Promise<string> {
  const zip = await JSZip.loadAsync(readFileSync(path))
  return (await zip.file(entry)?.async('string')) ?? ''
}

async function docsOps(): Promise<NonNullable<NonNullable<DocsOpsSchema['items']>['anyOf']>> {
  const schemas = await loadTypedSchemas()
  return (schemas['docs-ops'] as DocsOpsSchema).items?.anyOf ?? []
}

async function toolsModule() {
  const { ensureDom } = await import('../src/dom')
  await ensureDom()
  return import('../../../apps/docs/src/renderer/ai/tools')
}

function opNamesOf(variants: Array<{ properties?: Record<string, unknown> }>): string[] {
  return variants.map((v) => {
    const op = v.properties?.op as { enum?: string[] } | undefined
    return op?.enum?.[0] ?? '?'
  })
}

afterEach(async () => {
  const tools = await toolsModule()
  tools.resetCollaborationCapabilities()
})

describe('external op list derives from the one definition (no second schema)', () => {
  it('registration surfaces the identifier and the same input fields in the docs-ops schema', async () => {
    const tools = await toolsModule()
    tools.registerCollaborationCapabilities([collaborationCapabilityFixture])
    const variants = await docsOps()
    expect(opNamesOf(variants)).toContain(COLLAB_FIXTURE_NAME)
    const variant = variants.find(
      (v) => (v.properties?.op as { enum?: string[] })?.enum?.[0] === COLLAB_FIXTURE_NAME,
    )!
    // identifier + input description jointly generated from the single definition
    // (the generator compacts leaf descriptions, like every catalog variant)
    expect(variant.properties!.text).toEqual({ type: 'string', minLength: 1 })
    expect(variant.required).toContain('op')
    expect(variant.required).toContain('text')
  })

  it('collaborationOpVariant is the shared generator both surfaces read', () => {
    const variant = collaborationOpVariant(collaborationCapabilityFixture)
    expect((variant.properties!.op as { enum: string[] }).enum).toEqual([COLLAB_FIXTURE_NAME])
    // input constraints survive the op discriminator + schema compaction (SPEC r2)
    expect(variant.properties!.text).toEqual({ type: 'string', minLength: 1 })
    // the supported constraint range keeps its meaning externally too (SPEC r3):
    // a maxLength the execution gate enforces is also advertised here
    const bounded = collaborationOpVariant(
      makeCollaborationFixture({
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string', minLength: 1, maxLength: 3 } },
          required: ['text'],
        },
      }),
    )
    expect(bounded.properties!.text).toEqual({ type: 'string', minLength: 1, maxLength: 3 })
  })

  it('one definition change lands in the external list and the common execution together (SPEC r4)', async () => {
    const tools = await toolsModule()
    tools.registerCollaborationCapabilities([
      makeCollaborationFixture({
        inputSchema: {
          type: 'object',
          properties: { value: { type: 'string', maxLength: 3 } },
          required: ['value'],
        },
        validate: undefined,
      }),
    ])
    // the external list derives the SAME input description from the one definition
    const variants = await docsOps()
    const variant = variants.find(
      (v) => (v.properties?.op as { enum?: string[] })?.enum?.[0] === COLLAB_FIXTURE_NAME,
    )!
    expect(variant.properties!.value).toEqual({ type: 'string', maxLength: 3 })
    // and the shared execution gate enforces exactly that schema (maxLength
    // counts code points: 'abcd' is 4 > 3)
    await expect(
      tools.runCollaborationCapability(
        COLLAB_FIXTURE_NAME,
        { value: 'abcd' },
        { editor: null as never, context: { surface: 'builtin', format: 'docx' }, dryRun: true },
      ),
    ).rejects.toThrow(/at most 3/)
    // the reserved transport property can never diverge across surfaces:
    // registration refuses a definition declaring `op` as an input property
    expect(() =>
      tools.registerCollaborationCapabilities([
        makeCollaborationFixture({
          inputSchema: {
            type: 'object',
            properties: { op: { type: 'string' }, value: { type: 'string' } },
            required: ['value'],
          },
        }),
      ]),
    ).toThrow(/reserved/)
  })
})

describe('private / unsupported capabilities are never auto-exposed externally', () => {
  it('a private capability stays on the built-in list but is absent from the external schema', async () => {
    const tools = await toolsModule()
    tools.registerCollaborationCapabilities([
      makeCollaborationFixture({ support: { formats: ['docx'], live: true, headless: true, visibility: 'private' } }),
    ])
    expect(opNamesOf(await docsOps())).not.toContain(COLLAB_FIXTURE_NAME)
  })

  it('a headless-unsupported capability is absent from the headless external schema', async () => {
    const tools = await toolsModule()
    tools.registerCollaborationCapabilities([
      makeCollaborationFixture({ support: { formats: ['docx'], live: true, headless: false, visibility: 'public' } }),
    ])
    expect(opNamesOf(await docsOps())).not.toContain(COLLAB_FIXTURE_NAME)
  })
})

describe('build gate (standard distributable build = no registration)', () => {
  it('without registration the external docs-ops list carries no fixture op', async () => {
    expect(opNamesOf(await docsOps())).not.toContain(COLLAB_FIXTURE_NAME)
  })

  it('existing catalog ops are unchanged with and without registration', async () => {
    const before = opNamesOf(await docsOps())
    expect(before).toContain('setFont')
    const tools = await toolsModule()
    tools.registerCollaborationCapabilities([collaborationCapabilityFixture])
    const after = opNamesOf(await docsOps())
    expect(after).toContain('setFont')
    expect(after.length).toBe(before.length + 1)
  })
})

// ---- regression: SPEC r1 REQUEST_CHANGES counterexamples ----
// P1 (op-schemas.ts): the existing CLI execution path must visibly reach the
// same validation and the same shared handler the built-in entry uses — one
// definition's change lands in both sides' validation and execution.

describe('the real CLI execution path reaches the same validation and shared handler', () => {
  async function docx(dir: string): Promise<string> {
    const md = join(dir, 'a.md')
    writeFileSync(md, '# Title\n\nBody.\n')
    const file = join(dir, 'a.docx')
    expect((await run(['create', '--type', 'docx', '--from', md, '--out', file])).code).toBe(0)
    return file
  }

  it('docs apply edits and saves a DOCX through the shared handler (real CLI entry, user decision 2026-11-19: approved format wiring)', async () => {
    // USER DECISION "1번": packages/cli/src/formats/docx.ts is an approved C01
    // file and declares the document's trusted format (`doc.odt` signal) through
    // executeTool's `capabilityContext` seam. Counterexample leg required by
    // SPEC r5 finding 1: a VALID DOCX capability call through the real CLI
    // entry must edit and save successfully (it was refused only because the
    // entry could not declare its format — the fail-closed default of a caller
    // with no trusted signal, still pinned at the shared entry in
    // collaboration-capability-gate.test.ts's r4 seam tests).
    const tools = await toolsModule()
    tools.registerCollaborationCapabilities([collaborationCapabilityFixture])
    const dir = tempDir()
    const ops = join(dir, 'ops.json')
    writeFileSync(ops, JSON.stringify([{ op: COLLAB_FIXTURE_NAME, text: 'cli-marker' }]))
    const out = join(dir, 'out.docx')
    const res = await run(['docs', 'apply', await docx(dir), '--ops', ops, '--out', out])
    expect(res.code).toBe(0)
    expect(existsSync(out)).toBe(true)
    // the shared handler's marker paragraph landed in the saved document
    expect(await zipText(out, 'word/document.xml')).toContain('cli-marker')
  })

  it('docs apply refuses a docx-only capability on an ODT document before editing and writes nothing (the declared format is really odt)', async () => {
    // SPEC r5 finding 1's ODT leg: a real CLI entry on an ODT document must
    // refuse the docx-only capability before any edit and create no output
    // file. The refusal text is the format-aware policy text (not the
    // undeclared-format gate): only the trusted `doc.odt` signal carried into
    // the call can produce it — a hardcoded 'docx' would let the docx-only
    // fixture edit the ODT (the A4 violation this whole chain exists to kill).
    const tools = await toolsModule()
    tools.registerCollaborationCapabilities([collaborationCapabilityFixture])
    const dir = tempDir()
    const odt = await writeFormOdt(dir, 'form.odt')
    const ops = join(dir, 'ops.json')
    writeFileSync(ops, JSON.stringify([{ op: COLLAB_FIXTURE_NAME, text: 'odt-marker' }]))
    const out = join(dir, 'out.odt')
    const res = await run(['docs', 'apply', odt, '--ops', ops, '--out', out])
    expect(res.code).not.toBe(0)
    expect(res.stdout + res.stderr).toContain('does not support odt documents')
    expect(existsSync(out)).toBe(false)
  })

  it('docs apply runs an odt-only capability on an ODT document (the declared format is the real one, not a constant)', async () => {
    // the other side of the same signal: a capability that supports ONLY odt
    // must RUN on the ODT entry. Together with the docx legs this pins that
    // the wiring carries the document's real format in both directions.
    const tools = await toolsModule()
    tools.registerCollaborationCapabilities([
      makeCollaborationFixture({
        support: { formats: ['odt'], live: true, headless: true, visibility: 'public' },
      }),
    ])
    const dir = tempDir()
    const odt = await writeFormOdt(dir, 'form.odt')
    const ops = join(dir, 'ops.json')
    writeFileSync(ops, JSON.stringify([{ op: COLLAB_FIXTURE_NAME, text: 'odt-marker' }]))
    const out = join(dir, 'out.odt')
    const res = await run(['docs', 'apply', odt, '--ops', ops, '--out', out])
    expect(res.code).toBe(0)
    expect(existsSync(out)).toBe(true)
    expect(await zipText(out, 'content.xml')).toContain('odt-marker')
  })

  it('docs apply refuses a bad capability op with the shared validation text and writes nothing', async () => {
    const tools = await toolsModule()
    tools.registerCollaborationCapabilities([collaborationCapabilityFixture])
    const dir = tempDir()
    const ops = join(dir, 'ops.json')
    writeFileSync(ops, JSON.stringify([{ op: COLLAB_FIXTURE_NAME, text: '   ' }]))
    const out = join(dir, 'out.docx')
    const res = await run(['docs', 'apply', await docx(dir), '--ops', ops, '--out', out])
    expect(res.code).not.toBe(0)
    // the SAME text the shared validation returns at every entry (usage refusal)
    expect(res.stdout + res.stderr).toContain('collab fixture usage: "text" must be a non-whitespace string')
    expect(existsSync(out)).toBe(false)
  })

  it('docs apply refuses a headless-unsupported capability on the headless route', async () => {
    const tools = await toolsModule()
    tools.registerCollaborationCapabilities([
      makeCollaborationFixture({ support: { formats: ['docx'], live: true, headless: false, visibility: 'public' } }),
    ])
    const dir = tempDir()
    const ops = join(dir, 'ops.json')
    writeFileSync(ops, JSON.stringify([{ op: COLLAB_FIXTURE_NAME, text: 'no-headless' }]))
    const out = join(dir, 'out.docx')
    const res = await run(['docs', 'apply', await docx(dir), '--ops', ops, '--out', out])
    expect(res.code).not.toBe(0)
    // the common policy's route refusal — list hiding and execution refusal agree
    expect(res.stdout + res.stderr).toMatch(/headless/)
    expect(existsSync(out)).toBe(false)
  })

  it('a capability success is judged by the structured result, not display text — a summary starting with "No matching blocks" still edits and saves (SPEC r7 지적 5)', async () => {
    // SPEC r7 지적 5: the CLI re-derived its execution verdict from the RESULT
    // TEXT (/^No matching blocks/i), so a capability that changed the document
    // normally but whose user-facing summary happened to start with the
    // catalog no-match phrase was refused — and the default atomic mode then
    // saved nothing. Capability success/refusal must come from the structured
    // result (`isError`), never from display text.
    const tools = await toolsModule()
    tools.registerCollaborationCapabilities([
      makeCollaborationFixture({
        run(input, env) {
          const text = String(input.text ?? '')
          if (!env.dryRun) {
            const schema = env.editor.state.schema
            const para = schema.nodes.docParagraph.create(null, schema.text(text))
            env.editor.view.dispatch(env.editor.state.tr.insert(env.editor.state.doc.content.size, para))
          }
          return {
            summary: `No matching blocks for "missing"; appended marker paragraph "${text}"`,
            mutated: !env.dryRun,
          }
        },
      }),
    ])
    const dir = tempDir()
    const ops = join(dir, 'ops.json')
    writeFileSync(ops, JSON.stringify([{ op: COLLAB_FIXTURE_NAME, text: 'r7-marker' }]))
    const out = join(dir, 'out.docx')
    const res = await run(['docs', 'apply', await docx(dir), '--ops', ops, '--out', out])
    expect(res.code).toBe(0)
    expect(existsSync(out)).toBe(true)
    // the same definition's success result survives through real CLI edit+save
    expect(await zipText(out, 'word/document.xml')).toContain('r7-marker')
  })

  it('the catalog no-match rule is preserved: a catalog op that matched nothing is still refused by the CLI batch (SPEC r7 지적 5)', async () => {
    // the OTHER half of the fix: exempting capability results must not weaken
    // the existing no-match rule for catalog ops (a scripted batch op that
    // matched nothing is a wrong target and counts as rejected).
    const dir = tempDir()
    const ops = join(dir, 'ops.json')
    writeFileSync(
      ops,
      JSON.stringify([{ op: 'setFont', target: { containsText: 'nowhere in this document' }, bold: true }]),
    )
    const out = join(dir, 'out.docx')
    const res = await run(['docs', 'apply', await docx(dir), '--ops', ops, '--out', out])
    expect(res.code).not.toBe(0)
    expect(res.stdout + res.stderr).toContain('No matching blocks')
    expect(existsSync(out)).toBe(false)
  })
})

describe('external capability list lifecycle (PRODUCT_PLAN §1.6)', () => {
  it('the list is re-derived on each load — the server-side rebuild is the refresh point', async () => {
    // a client that connected before a registration keeps its old list; only
    // the server's next schema build (restart) + a client refresh/reconnect
    // shows the change — agent caches are never auto-refreshed (documented on
    // collaborationCapabilityListings / loadTypedSchemas)
    expect(opNamesOf(await docsOps())).not.toContain(COLLAB_FIXTURE_NAME)
    const tools = await toolsModule()
    tools.registerCollaborationCapabilities([collaborationCapabilityFixture])
    expect(opNamesOf(await docsOps())).toContain(COLLAB_FIXTURE_NAME)
  })
})

// ---- regression r5 (지적 3): the supported enum range is primitive values ----
// Registration refuses object/array enum values (JSON structural equality is
// outside the enforceable range), so the external variant can only ever carry
// a primitive enum — and it carries it verbatim: registration, external
// listing and the shared execution gate all judge the same value equality.

describe('regression r5: a primitive enum reaches the external variant verbatim', () => {
  it('the external docs-ops variant keeps the one definition\'s primitive enum values', async () => {
    const tools = await toolsModule()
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
    tools.registerCollaborationCapabilities([def])
    const variants = await docsOps()
    const variant = variants.find(
      (v) => (v.properties?.op as { enum?: string[] })?.enum?.[0] === COLLAB_FIXTURE_NAME,
    )!
    expect((variant.properties!.mode as { enum?: string[] }).enum).toEqual(['append', 'prepend'])
  })
})

describe('regression r6: no capability name may shadow an external docs-ops name', () => {
  it('every name in the external docs-ops catalog is refused as a capability registration name', async () => {
    // structural pin (SPEC r6 지적 2): the external catalog holds block ops,
    // content ops (built-in tool names) AND the CLI-only ops
    // (wrap/unwrap_content_control). A registration name colliding with ANY of
    // them would make batch execution resolve the name as the capability first
    // while lists keep the catalog entry — so every such name must be refused
    // at registration. If a future CLI-only op lands in the catalog without a
    // registration refusal, this test fails and forces the reserved set to
    // follow (the two are kept in sync by construction, not by memory).
    const tools = await toolsModule()
    const { docsCatalog } = await import('../src/formats/docx')
    const { catalog } = await docsCatalog()
    const names = catalog.ops.map((o: { op: string }) => o.op)
    expect(names).toContain('wrap_content_control')
    expect(names).toContain('setFont')
    for (const name of names) {
      expect(
        () => tools.registerCollaborationCapabilities([makeCollaborationFixture({ name })]),
        `capability name "${name}" must be refused at registration`,
      ).toThrow()
    }
  })
})
