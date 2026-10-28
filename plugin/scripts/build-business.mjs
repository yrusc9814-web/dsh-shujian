/**
 * Bundle the host and the business modules it actually imports.
 * Prisma stays in the staged vendor client; this bundle does not create one.
 */
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const pluginDir = dirname(dirname(fileURLToPath(import.meta.url)))
const repoRoot = dirname(pluginDir)
const outDir = join(pluginDir, 'dist')
const uiDir = join(outDir, 'ui')

rmSync(outDir, { recursive: true, force: true })
mkdirSync(uiDir, { recursive: true })

const result = await build({
  metafile: true,
  absWorkingDir: repoRoot,
  entryPoints: [join(pluginDir, 'src', 'host.ts')],
  outfile: join(outDir, 'host.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  // Node builtins stay external. Business parsers must travel with the plugin,
  // because an installed profile does not have the repository node_modules.
  packages: 'bundle',
  external: ['@prisma/client'],
  sourcemap: false,
  logLevel: 'info',
})

const inputs = Object.keys(result.metafile.inputs)
const forbidden = inputs.filter((file) => /(?:ai-http-client|modules\/(?:credentials|ai-provider)|backend\/src\/(?:app|config|db\/client))/.test(file.replaceAll('\\', '/')))
if (forbidden.length) throw new Error(`DSH host includes standalone modules: ${forbidden.join(', ')}`)
writeFileSync(join(outDir, 'host-inputs.json'), JSON.stringify(inputs, null, 2))
await build({
  absWorkingDir: repoRoot,
  entryPoints: [join(pluginDir, 'src', 'config.ts')],
  outfile: join(outDir, 'config.js'),
  bundle: true, platform: 'node', format: 'esm', target: 'node20',
  external: ['@deepseek-ai/schemastery'],
})

cpSync(join(repoRoot, 'frontend', 'index.html'), join(uiDir, 'index.html'))
cpSync(join(repoRoot, 'frontend', 'assets'), join(uiDir, 'assets'), { recursive: true })
console.log('shujian business bundle ready')
