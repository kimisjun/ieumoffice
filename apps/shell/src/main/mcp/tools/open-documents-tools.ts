import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { PRODUCT_NAME } from '@genoffice/i18n'
import { z } from 'zod'
import type { OpenDocumentTab, TabKind } from '../../../shared/tabs-api'
import type { McpToolDefinition } from '../mcp-server'
import { formatFamily, familyLabel, type EditorFamily } from './formats'
import {
  sanitizeFileBase,
  uniquePathIn,
  attributionOf,
  type CommandAttribution,
} from './document-tools'

/**
 * MCP access to the documents the *user* has open — the tab-manager's list of
 * editor tabs, not the single blank session `create_session` owns. The actions
 * share one tool because they are steps of one workflow: discover, read or
 * commit the file, then act on what was discovered.
 *
 * The control object is injected so this module never imports Electron: the
 * shell implements it over TabManager and the per-family bridges, tests pass
 * a fake.
 */

/** tab kind -> format family (the registry's vocabulary, for the type label) */
const FAMILY_BY_KIND: Record<Exclude<TabKind, 'home' | 'help'>, EditorFamily> = {
  docs: 'docx',
  sheets: 'xlsx',
  slides: 'pptx',
  markdown: 'md',
  html: 'html',
  pdf: 'pdf',
  mindmap: 'xmind',
  hwp: 'hwp',
  epub: 'epub',
  diagram: 'drawio',
}

/** families whose live content can be read back over MCP */
const READABLE_KINDS: ReadonlySet<TabKind> = new Set<TabKind>([
  'docs',
  'sheets',
  'slides',
  'markdown',
  'html',
  'mindmap',
  'hwp',
  'epub',
  'diagram',
])

export interface OpenDocumentsControl {
  /** every editor tab the user can see (Home and chrome-free Present tabs excluded) */
  list: () => Promise<OpenDocumentTab[]>
  /**
   * Live content of one open document, unsaved edits included. `attribution`
   * (U02) rides along to the family bridge so a successful read can be
   * attributed to the calling connection; absent = no identity conveyed.
   */
  read: (tab: OpenDocumentTab, attribution?: CommandAttribution) => Promise<unknown>
  /**
   * Settle the document's unsaved changes and close its tab. `unsaved: 'save'`
   * writes first (to the document's own path, or into the default save folder
   * when it has never been saved); `'discard'` drops the edits.
   */
  close: (
    tab: OpenDocumentTab,
    options: { unsaved: 'save' | 'discard' },
  ) => Promise<{ savedPath?: string }>
  /**
   * Write the document's live content back to its own file, or into the default
   * save folder when it has never been saved. Unlike `close`, the tab stays open,
   * so the user can keep editing after the agent commits the file to disk.
   */
  save: (tab: OpenDocumentTab) => Promise<{ savedPath: string }>
  /**
   * C02: the document state a target binding records — pre-save content, the
   * selection range and the revision. Present where binding is supported; the
   * agent-session surface omits it, which is how `bind`/`unbind` stay out of
   * agent sessions (their `open_documents` only lists and reads).
   */
  readState?: (tab: OpenDocumentTab, attribution?: CommandAttribution) => Promise<unknown>
}

export interface OpenDocumentsDeps {
  control?: OpenDocumentsControl
  /** folder an untitled dirty document is saved into before closing */
  defaultSaveDir: () => string
  /**
   * C02 (G-A): this tool set's connection identity — every client session gets
   * its own tool set, so the instance IS the connection. Binding records it and
   * checks it where the caller identity is known. Absent in shared/headless
   * wirings, which get a unique generated identity (structure, not policy).
   */
  connectionId?: string
  /** the target-binding registry to use (the shared one by default) */
  bindings?: TargetBindingRegistry
}

/**
 * The extension a family's document carries on disk (`.docx`, `.md`, `.html`, …).
 *
 * Read from the registry's `editorSave` rather than `generateExtension`: the
 * latter only answers for the three families that have a headless `create_*`
 * tool, so asking it about html/md/pdf throws. A close-save needs the family's
 * own save format, which every family has.
 */
function extensionFor(family: EditorFamily): string {
  const primary = formatFamily(family).editorSave[0]
  if (!primary) throw new Error(`family "${family}" has no save format`)
  return `.${primary}`
}

/**
 * Match a caller's target against the open documents: a binding handle resolves
 * to the tab it pinned (identity, checked against the registry), then an exact
 * tab id wins, then a path (compared after resolving; case-insensitively on
 * Windows). A display title is never a target: knowing what a document is
 * called is not authority over it.
 */
export function resolveOpenDocument(
  documents: readonly OpenDocumentTab[],
  target: string,
  options?: {
    /** the calling connection, where the surface knows it */
    connectionId?: string
    /** the binding registry to consult for `bnd:` handles (shared by default) */
    bindings?: TargetBindingRegistry
  },
): OpenDocumentTab | undefined {
  if (isBindingHandle(target)) {
    const registry = options?.bindings ?? targetBindings
    // the four refusals (released/expired/other document/stale) live in `check`
    const binding = registry.check(target, {
      ...(options?.connectionId === undefined ? {} : { connectionId: options.connectionId }),
    })
    const doc = documents.find((entry) => entry.id === binding.tabId)
    if (!doc) {
      // the bound document is gone: the binding cannot outlive it
      registry.releaseTab(binding.tabId, 'its document is no longer open')
      throw new Error(
        'the document this target binding was bound to is no longer open; ' +
          'bind another document (open_documents action "bind")',
      )
    }
    return doc
  }
  const byId = documents.find((doc) => doc.id === target)
  if (byId) return byId
  const wanted = normalizePath(target)
  return documents.find(
    (doc) => doc.filePath !== undefined && normalizePath(doc.filePath) === wanted,
  )
}

function normalizePath(value: string): string {
  let resolved = resolve(value)
  try {
    resolved = realpathSync.native(resolved)
  } catch {
    // unsaved or moved file: compare the resolved path as-is
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * Resolve an open document addressed by tab id or path, requiring it to belong
 * to `family`. This is the shared lookup behind the content tools' optional
 * `document` argument, so "point this edit at a tab the user opened" behaves
 * exactly like `open_documents` — same matching rules, same guided errors.
 */
export function resolveOpenDocumentOfFamily(
  documents: readonly OpenDocumentTab[],
  target: string,
  family: EditorFamily,
  options?: {
    connectionId?: string
    bindings?: TargetBindingRegistry
  },
): OpenDocumentTab {
  const doc = resolveOpenDocument(documents, target, options)
  if (!doc) throw noMatch(target, documents)
  const actual = FAMILY_BY_KIND[doc.kind]
  if (actual !== family) {
    throw new Error(
      `"${doc.title}" is a ${familyLabel(actual)}, but this tool edits ${familyLabel(family)} documents`,
    )
  }
  return doc
}

/** a guided "no such document" error listing what is actually open */
function noMatch(target: string, documents: readonly OpenDocumentTab[]): Error {
  if (documents.length === 0) {
    return new Error(`no document is open in ${PRODUCT_NAME}, so "${target}" cannot be resolved`)
  }
  const listing = documents
    .map((doc) => `  ${doc.id}  ${doc.filePath ?? '(never saved)'}  — ${typeLabel(doc)}`)
    .join('\n')
  return new Error(`no open document matches "${target}". Currently open:\n${listing}`)
}

// ── C02 (G-A): connection-identified document target bindings ────────────────
//
// Policy-neutral structure: one connection's write access to one open document
// is recorded as a binding — the identity it was bound under (connection id,
// tab id; never the display title), the revision it saw, and a bounded life.
// Writes that carry a binding which is released, expired, aimed at another
// document, or stale (the document moved on) are refused. Whether every
// connection must hold a binding at all is the separate trust-policy decision
// (P01: conditional C02-T), not enforced here.

export const BINDING_PREFIX = 'bnd:'

export function isBindingHandle(target: string): boolean {
  return target.startsWith(BINDING_PREFIX)
}

export interface DocumentTargetBinding {
  /** the handle a caller passes back as the `document` target (`bnd:…`) */
  id: string
  /** the connection this binding belongs to (identity, not authority-by-name) */
  connectionId: string
  /** the pinned document identity — a tab id, never a file path */
  tabId: string
  format: string
  /** the document revision the binding holder last observed */
  revision: number
  boundAt: number
  expiresAt: number
  /** set when released (explicitly or because its document closed/replaced) */
  releasedReason?: string
}

export interface TargetBindingCheck {
  /** the calling connection, where the surface knows it */
  connectionId?: string
  /** the document the request is actually aimed at */
  tabId?: string
  /** the revision the document is at now */
  currentRevision?: number
  /** clock override for expiry checks */
  now?: number
}

export interface TargetBindingRegistry {
  bind(input: {
    connectionId: string
    tabId: string
    format: string
    revision: number
  }): DocumentTargetBinding
  get(id: string): DocumentTargetBinding | undefined
  /** 해제: explicit release; throws when another connection tries to release */
  release(id: string, options?: { connectionId?: string; reason?: string }): boolean
  /** document close/replace releases every binding pinned to that tab */
  releaseTab(tabId: string, reason?: string): number
  /** the holder has observed this revision (its own write landed): track it */
  observe(id: string, revision: number): boolean
  /** the write gate: throws a guided error for a binding that must not write */
  check(id: string, check?: TargetBindingCheck): DocumentTargetBinding
}

/** long enough for one editing turn of work, bounded enough to expire forgotten grants */
const DEFAULT_BINDING_TTL_MS = 30 * 60_000

export function createTargetBindingRegistry(options?: {
  ttlMs?: number
  now?: () => number
}): TargetBindingRegistry {
  const ttlMs = options?.ttlMs ?? DEFAULT_BINDING_TTL_MS
  const now = options?.now ?? Date.now
  const bindings = new Map<string, DocumentTargetBinding>()
  let seq = 0

  const get = (id: string): DocumentTargetBinding | undefined => bindings.get(id)

  const check = (id: string, against: TargetBindingCheck = {}): DocumentTargetBinding => {
    const binding = bindings.get(id)
    if (!binding) {
      throw new Error(
        `unknown target binding "${id}" — bind the document first (open_documents action "bind")`,
      )
    }
    if (binding.releasedReason !== undefined) {
      throw new Error(
        `this target binding was released (${binding.releasedReason}); ` +
          'bind the document again (open_documents action "bind")',
      )
    }
    const at = against.now ?? now()
    if (at > binding.expiresAt) {
      throw new Error(
        `this target binding expired; bind the document again (open_documents action "bind")`,
      )
    }
    if (against.connectionId !== undefined && against.connectionId !== binding.connectionId) {
      throw new Error('this target binding belongs to another connection')
    }
    if (against.tabId !== undefined && against.tabId !== binding.tabId) {
      throw new Error(
        `this target binding is for another document (bound to "${binding.tabId}"); ` +
          'bind the document you want to write to',
      )
    }
    if (against.currentRevision !== undefined && against.currentRevision !== binding.revision) {
      throw new Error(
        `this target binding is stale (bound at revision ${binding.revision}, the document is ` +
          `at revision ${against.currentRevision}); bind the document again to see its current state`,
      )
    }
    return binding
  }

  return {
    bind: ({ connectionId, tabId, format, revision }) => {
      const at = now()
      const binding: DocumentTargetBinding = {
        id: `${BINDING_PREFIX}${++seq}-${Math.random().toString(36).slice(2, 8)}`,
        connectionId,
        tabId,
        format,
        revision,
        boundAt: at,
        expiresAt: at + ttlMs,
      }
      bindings.set(binding.id, binding)
      return binding
    },
    get,
    release: (id, options) => {
      const binding = check(id, {
        ...(options?.connectionId === undefined ? {} : { connectionId: options.connectionId }),
      })
      binding.releasedReason = options?.reason ?? 'released by its connection'
      return true
    },
    releaseTab: (tabId, reason) => {
      let released = 0
      for (const binding of bindings.values()) {
        if (binding.tabId !== tabId || binding.releasedReason !== undefined) continue
        binding.releasedReason = reason ?? 'the document was closed or replaced'
        released += 1
      }
      return released
    },
    observe: (id, revision) => {
      const binding = bindings.get(id)
      if (!binding || binding.releasedReason !== undefined) return false
      binding.revision = revision
      return true
    },
    check,
  }
}

/** the shared registry the app's tool surface and bridges meet at */
export const targetBindings: TargetBindingRegistry = createTargetBindingRegistry()

function typeLabel(doc: OpenDocumentTab): string {
  return familyLabel(FAMILY_BY_KIND[doc.kind])
}

/**
 * The file format a document is kept in: its file's extension, or the family's
 * own save format for a never-saved tab. A Word tab can hold .docx or .odt, and
 * an agent needs to know which before it picks a save path or a conversion.
 */
export function documentFormat(doc: OpenDocumentTab): string {
  const family = FAMILY_BY_KIND[doc.kind]
  const name = doc.filePath?.toLowerCase()
  // a double extension the family opens (`.drawio.svg`) is the format, not its last part
  const compound = name
    ? formatFamily(family).editorOpen.find((ext) => ext.includes('.') && name.endsWith(`.${ext}`))
    : undefined
  if (compound) return compound
  const ext = name?.match(/\.([a-z0-9]+)$/)?.[1]
  return ext ?? extensionFor(family).slice(1)
}

/** one row of the `list` action */
function describeDocument(doc: OpenDocumentTab): Record<string, unknown> {
  return {
    id: doc.id,
    type: typeLabel(doc),
    kind: doc.kind,
    format: documentFormat(doc),
    title: doc.title,
    path: doc.filePath ?? null,
    saved: doc.filePath !== undefined,
    dirty: doc.dirty,
    active: doc.active,
  }
}

/**
 * Where a dialog-free save should land: the document's own file when it has
 * one, else a unique name derived from its title inside the default folder.
 */
export function closeSavePath(doc: OpenDocumentTab, defaultSaveDir: () => string): string {
  if (doc.filePath) return doc.filePath
  const name = `${sanitizeFileBase(doc.title)}${extensionFor(FAMILY_BY_KIND[doc.kind])}`
  return uniquePathIn(defaultSaveDir(), name)
}

/** per-instance identity for tool sets created without an explicit connection id */
let anonymousConnectionSeq = 0

export function createOpenDocumentTools(deps: OpenDocumentsDeps): McpToolDefinition[] {
  const control = deps.control
  // one tool set per client session: this instance IS one connection (G-A)
  const connectionId = deps.connectionId ?? `conn-${++anonymousConnectionSeq}`
  const bindings = deps.bindings ?? targetBindings

  return [
    {
      name: 'open_documents',
      description:
        'Work with the documents the user currently has open in GenOffice tabs — not just the ' +
        'one a session opened. Actions: "list" (no target) returns every open document with its ' +
        'id, type, path, title, whether it has ever been saved, and whether it has unsaved ' +
        'changes; "read" returns one document\'s live content including unsaved edits; "save" ' +
        "writes that live content back to the document's own file (or a fresh file in the " +
        'default save folder when it has never been saved) and leaves the tab open; "close" ' +
        'closes one, saving it first by default (pass unsaved:"discard" to drop the changes). ' +
        '"bind" pins one document as this connection\'s target and returns its pre-save content, ' +
        'selection range and revision together with a target binding id (bnd:…) — pass that id ' +
        'as the `document` argument of the content tools so writes carry the state they were ' +
        'bound to; a binding that is released ("unbind", or its document closed), expired, aimed ' +
        'at another document, or stale (the document changed under it) is refused. "unbind" ' +
        'releases a binding (pass its id) or every binding this connection holds on a document ' +
        '(pass the tab id). ' +
        'Both "save" and "close" write over the document\'s own file when it has a path — they ' +
        'do not stop to ask, so the saved file replaces whatever was on disk. ' +
        'Identify a document by its path, or by the id from "list" when it has never been saved. ' +
        'To *edit* one of these documents, pass its id (or path) as the `document` argument of the ' +
        'family content tools (insert_content / apply_ops / apply_sheet_ops / apply_slide_ops): no ' +
        'session is needed, and the UI switches to that tab so the user sees the change land. ' +
        'A mind map (kind "mindmap") reads as its outline text; there is no tool that edits one. ' +
        'PDF tabs are listed but cannot be read or closed here: the pdf app is a viewer, so an ' +
        'open PDF has no readable or savable state through this tool. HWP tabs can be read ' +
        '(paragraphs as lines, tables as " | " rows) but not edited or saved here: "close" on ' +
        'an HWP tab with unsaved changes fails unless unsaved:"discard" is passed. ' +
        'A book (kind "epub") reads as its text in reading order, headings as "#" lines; ' +
        'there is no tool that edits one. ' +
        'A diagram (kind "diagram") reads as the shape and edge table of every page, unsaved ' +
        'edits included; read_diagram and apply_diagram_ops, where offered, read one page and ' +
        'change it.',
      inputSchema: {
        action: z.enum(['list', 'read', 'save', 'close', 'bind', 'unbind']).describe('what to do'),
        target: z
          .string()
          .optional()
          .describe(
            'path or tab id of the document (or a bnd:… binding id); required for "read", ' +
              '"save", "close", "bind", "unbind"',
          ),
        unsaved: z
          .enum(['save', 'discard'])
          .optional()
          .describe('"close" only: save before closing (default), or discard the changes'),
      },
      handler: async (args, call) => {
        if (!control) {
          throw new Error(`${PRODUCT_NAME} is not running, so its open documents are unreachable`)
        }
        // U02: the authoritative attribution of this call — rides the read only
        const attribution = attributionOf(call)
        const action = String(args.action ?? '')
        if (action === 'list') {
          const documents = await control.list()
          return { documents: documents.map(describeDocument) }
        }

        const target = typeof args.target === 'string' ? args.target.trim() : ''
        if (!target) throw new Error(`"${action}" needs a target (a path, or an id from "list")`)

        const documents = await control.list()
        const resolveOptions = { connectionId, bindings }

        if (action === 'bind' || action === 'unbind') {
          // the agent-session surface withholds readState, so it never binds
          if (!control.readState) {
            throw new Error(
              `binding open documents is not available here (this session can only list and ` +
                'read them)',
            )
          }
          if (action === 'unbind') {
            if (isBindingHandle(target)) {
              bindings.release(target, { connectionId })
              return { unbound: true, id: target }
            }
            const doc = resolveOpenDocument(documents, target, resolveOptions)
            if (!doc) throw noMatch(target, documents)
            return {
              unbound: true,
              tabId: doc.id,
              released: bindings.releaseTab(doc.id, 'released by its connection'),
            }
          }
          // bind: plain address only — a handle is already a binding
          if (isBindingHandle(target)) {
            throw new Error('bind takes a tab id or path, not a target binding')
          }
          const doc = resolveOpenDocument(documents, target, resolveOptions)
          if (!doc) throw noMatch(target, documents)
          if (doc.kind !== 'docs') {
            throw new Error(
              `binding an open document is available for Word documents in this version ` +
                `("${doc.title}" is ${typeLabel(doc)})`,
            )
          }
          const state = (await control.readState(doc, attribution)) as {
            text?: unknown
            revision?: unknown
            selection?: unknown
          }
          if (
            typeof state?.text !== 'string' ||
            typeof state?.revision !== 'number' ||
            typeof state?.selection !== 'object' ||
            state.selection === null
          ) {
            throw new Error(
              'this document does not report a revision and selection yet; ' +
                'only Word documents can be bound in this version',
            )
          }
          const binding = bindings.bind({
            connectionId,
            tabId: doc.id,
            format: documentFormat(doc),
            revision: state.revision,
          })
          return {
            bound: true,
            id: binding.id,
            tabId: doc.id,
            type: typeLabel(doc),
            format: binding.format,
            title: doc.title,
            path: doc.filePath ?? null,
            revision: state.revision,
            selection: state.selection,
            content: state.text,
            expiresAt: binding.expiresAt,
          }
        }

        const doc = resolveOpenDocument(documents, target, resolveOptions)
        if (!doc) throw noMatch(target, documents)

        if (action === 'read') {
          if (!READABLE_KINDS.has(doc.kind)) {
            throw new Error(
              `"${doc.title}" is a PDF: the pdf app is a viewer, so an open PDF has no readable ` +
                'content through this tool',
            )
          }
          return {
            id: doc.id,
            type: typeLabel(doc),
            kind: doc.kind,
            title: doc.title,
            path: doc.filePath ?? null,
            dirty: doc.dirty,
            content: await control.read(doc, attribution),
          }
        }

        if (action === 'save') {
          if (doc.kind === 'pdf') {
            throw new Error(
              `"${doc.title}" is a PDF: the pdf app is a viewer, so an open PDF has nothing ` +
                'to save through this tool',
            )
          }
          const { savedPath } = await control.save(doc)
          return {
            saved: true,
            id: doc.id,
            type: typeLabel(doc),
            title: doc.title,
            path: doc.filePath ?? null,
            savedTo: savedPath,
          }
        }

        if (action === 'close') {
          const unsaved = args.unsaved === 'discard' ? 'discard' : 'save'
          const { savedPath } = await control.close(doc, { unsaved })
          // the document is gone: its target bindings cannot outlive it
          bindings.releaseTab(doc.id, 'the document was closed')
          return {
            closed: true,
            id: doc.id,
            type: typeLabel(doc),
            title: doc.title,
            path: doc.filePath ?? null,
            ...(savedPath ? { savedTo: savedPath } : {}),
            ...(unsaved === 'discard' && doc.dirty ? { discardedUnsavedChanges: true } : {}),
          }
        }

        throw new Error(
          `unknown action "${action}" — use "list", "read", "save", "close", "bind" or "unbind"`,
        )
      },
    },
  ]
}
