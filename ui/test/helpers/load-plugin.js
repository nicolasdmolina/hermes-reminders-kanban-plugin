// Run the plugin with the same React and QueryClient as the test. Only the Desktop SDK is replaced.
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

export async function loadPlugin(contents, sdk) {
  const root = fileURLToPath(new URL('../..', import.meta.url))
  const result = await build({
    stdin: { contents, resolveDir: root, loader: 'js' },
    bundle: true, format: 'esm', platform: 'node', jsx: 'automatic', write: false, loader: { '.css': 'text' },
    // A test double may bring in a real host library (escape-layers.test.js), and some of those
    // reach React through require: it gets the same React the test imports.
    banner: { js: `import { createRequire as rkRequire } from 'node:module'; const require = rkRequire(${JSON.stringify(root)});` },
    plugins: [{
      name: 'desktop-sdk',
      setup(builder) {
        builder.onResolve({ filter: /^(react(?:-dom)?(?:\/.*)?|@tanstack\/react-query)$/ }, args => ({ path: args.kind === 'require-call' ? fileURLToPath(import.meta.resolve(args.path)) : import.meta.resolve(args.path), external: true }))
        builder.onResolve({ filter: /^@hermes\/plugin-sdk$/ }, () => ({ path: 'sdk', namespace: 'test' }))
        builder.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: sdk, resolveDir: root, loader: 'jsx' }))
      }
    }]
  })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}
