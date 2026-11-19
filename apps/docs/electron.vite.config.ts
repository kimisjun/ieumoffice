import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import { COLLABORATION_BUILD_INPUT_MODULE_ID } from '../../packages/cli/src/mcp/collaboration-build-boundary'

// Resolve workspace packages from this checkout's sources: in a git worktree
// node_modules is a symlink into the main checkout, so bare specifiers would
// silently bundle the other checkout's (possibly stale) code.
const localAlias = {
  '@genoffice/docx-engine/lazy-media': resolve(
    __dirname,
    '../../packages/docx-engine/src/lazy-media.ts',
  ),
  '@genoffice/docx-engine/zip-splice': resolve(
    __dirname,
    '../../packages/docx-engine/src/zip-splice.ts',
  ),
  '@genoffice/docx-engine': resolve(__dirname, '../../packages/docx-engine/src/index.ts'),
  '@genoffice/odt-engine': resolve(__dirname, '../../packages/odt-engine/src/index.ts'),
  '@genoffice/docx2hwp': resolve(__dirname, '../../packages/docx2hwp/src/index.ts'),
}

// C01 build-input seam (SPEC r7 지적 1·3): the ONLY wiring of test-only
// collaboration capability definitions into the real renderer bundle. When
// the BUILD-TIME input GENOFFICE_COLLABORATION_FIXTURE_WIRING names an
// approved wiring module, the shared boundary's `collaboration-build-input`
// seam resolves to it — so the definitions are bundled into the sandboxed
// renderer (no runtime env, no require) with the Electron isolation settings
// untouched and no product-source edit per build. Without the input the seam
// resolves to the empty stub and the fixture is never bundled. Standard
// builds ignore any inherited runtime environment variable because the
// product runtime never reads one.
const collaborationWiring = (process.env.GENOFFICE_COLLABORATION_FIXTURE_WIRING ?? '').trim()
const collaborationAlias = collaborationWiring
  ? [
      {
        find: new RegExp(`^.*[./]${COLLABORATION_BUILD_INPUT_MODULE_ID}$`),
        replacement: resolve(collaborationWiring),
      },
    ]
  : []

export default defineConfig({
  // Main and preload use only electron + node builtins; bundle everything so
  // the packaged app doesn't rely on node_modules at runtime.
  // @genoffice/* deps ship as raw TS source with extensionless imports, so they
  // must be bundled — externalizing them yields ERR_MODULE_NOT_FOUND under Node
  // (same setup as apps/slides).
  main: {
    plugins: [
      externalizeDepsPlugin({
        exclude: [
          '@genoffice/docx-engine',
          // the Hangul export's converter, run in its worker thread
          '@genoffice/docx2hwp',
          '@genoffice/electron-utils',
          '@genoffice/print-layout',
          '@genoffice/font-metrics',
          '@genoffice/odt-engine',
          // the template font list the media scheme serves from
          '@genoffice/ui',
          // the mail merge's CSV and workbook readers
          '@genoffice/xlsx-gateway',
        ],
      }),
    ],
    resolve: { alias: localAlias },
  },
  preload: {
    // Sandboxed preload scripts cannot require arbitrary npm packages at
    // runtime, so the drop-open bridge must be bundled, not externalized.
    plugins: [externalizeDepsPlugin({ exclude: ['@genoffice/electron-utils'] })],
  },
  renderer: {
    plugins: [react()],
    resolve: { alias: [...collaborationAlias, ...Object.entries(localAlias).map(([find, replacement]) => ({ find, replacement }))] },
    server: {
      // Overridable so multiple genoffice dev instances can coexist (default 5173).
      port: Number(process.env.DOCS_DEV_PORT) || 5173,
      strictPort: Boolean(process.env.DOCS_DEV_PORT),
    },
  },
})
