// Run the plugin with the same React and QueryClient as the test. Only the Desktop SDK is replaced.
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

export async function loadPlugin(contents, sdk) {
  const root = fileURLToPath(new URL('../..', import.meta.url))
  const result = await build({
    stdin: { contents, resolveDir: root, loader: 'js' },
    bundle: true, format: 'esm', platform: 'node', jsx: 'automatic', write: false, loader: { '.css': 'text' },
    plugins: [{
      name: 'desktop-sdk',
      setup(builder) {
        builder.onResolve({ filter: /^(react(?:\/.*)?|@tanstack\/react-query)$/ }, args => ({ path: import.meta.resolve(args.path), external: true }))
        builder.onResolve({ filter: /^@hermes\/plugin-sdk$/ }, () => ({ path: 'sdk', namespace: 'test' }))
        builder.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: sdk, resolveDir: root, loader: 'jsx' }))
      }
    }]
  })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}
