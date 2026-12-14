// Draws message texts with a Hermes checkout's own Desktop renderer and writes the HTML it gives.
//
//   node test/host/render-host.mjs <Hermes checkout> <cases.json> <out.json>
//
// cases.json: [{ text, previewOnly?, media? }]. out.json: the same list, each with `html`.
// The checkout is read and run, never written: Vitest comes from its node_modules, runs the one
// file beside this script (draw.vitest.jsx) and keeps its cache in a temp folder of its own.
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const [source, cases, out] = process.argv.slice(2)
if (!source || !cases || !out) {
  console.error('usage: node render-host.mjs <Hermes checkout> <cases.json> <out.json>')
  process.exit(2)
}
const here = path.dirname(fileURLToPath(import.meta.url))
const desktop = path.join(path.resolve(source), 'apps/desktop')
const need = createRequire(path.join(desktop, 'package.json'))
const from = name => path.dirname(need.resolve(`${name}/package.json`))
const { startVitest } = await import(pathToFileURL(path.join(from('vitest'), 'dist/node.js')).href)

const react = from('react')
const scratch = mkdtempSync(path.join(tmpdir(), 'rk-host-render-'))
let failed = true
try {
  const vitest = await startVitest(
    'test',
    [],
    {
      cache: false,
      config: false,
      dir: here,
      env: { NODE_ENV: 'development', RK_HOST_CASES: path.resolve(cases), RK_HOST_OUT: path.resolve(out) },
      environment: 'jsdom',
      globals: true,
      include: ['draw.vitest.jsx'],
      reporters: ['dot'],
      root: desktop,
      setupFiles: [path.join(desktop, 'vitest.setup.ts')],
      testTimeout: 600_000,
      watch: false
    },
    {
      cacheDir: scratch,
      css: { postcss: { plugins: [] } },
      resolve: {
        // The Desktop build's own names (apps/desktop/vite.config.ts), and its one copy of React
        // for the file beside this script too.
        alias: {
          '@/debug/dev-only': path.join(desktop, 'src/debug/dev-only.noop.ts'),
          '@': path.join(desktop, 'src'),
          '@hermes/plugin-sdk': path.join(desktop, 'src/sdk/index.ts'),
          '@hermes/shared/billing': path.join(desktop, '../shared/src/billing-types.ts'),
          '@hermes/shared/color': path.join(desktop, '../shared/src/color.ts'),
          '@hermes/shared': path.join(desktop, '../shared/src'),
          '@testing-library/react': need.resolve('@testing-library/react'),
          react,
          'react-dom': from('react-dom'),
          'react/jsx-dev-runtime': path.join(react, 'jsx-dev-runtime.js'),
          'react/jsx-runtime': path.join(react, 'jsx-runtime.js')
        },
        dedupe: ['react', 'react-dom']
      },
      server: { fs: { allow: [path.resolve(desktop, '../..'), here] } }
    }
  )
  failed = !vitest || vitest.state.getCountOfFailedTests() > 0 || vitest.state.getUnhandledErrors().length > 0
  await vitest?.close()
} finally {
  rmSync(scratch, { force: true, recursive: true })
}
process.exit(failed ? 1 : 0)
