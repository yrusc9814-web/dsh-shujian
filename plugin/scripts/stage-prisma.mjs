/**
 * Stage the Prisma 6.19.3 runtime this plugin ships.
 *
 * Copies the already-installed client, the Windows query/schema engines, the
 * migrate CLI and the closure it loads at startup. Nothing is downloaded.
 * Run from the plugin directory before packing.
 */
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = resolve(pluginDir, '..')
const sourceModules = join(repoRoot, 'node_modules')
const vendor = join(pluginDir, 'vendor')
const vendorModules = join(vendor, 'node_modules')

/** Prisma 6.19.3, the version already installed in this repository. */
const EXPECTED_VERSION = '6.19.3'

/** What `prisma migrate deploy` loads, measured against the shipped CLI. */
const PACKAGES = [
  'prisma',
  '@prisma/client',
  '@prisma/engines',
  '@prisma/engines-version',
  '@prisma/debug',
  '@prisma/fetch-engine',
  '@prisma/get-platform',
  '@prisma/config',
  'c12',
  'chokidar',
  'readdirp',
  'confbox',
  'defu',
  'dotenv',
  'exsolve',
  'giget',
  'citty',
  'consola',
  'node-fetch-native',
  'nypm',
  'pathe',
  'tinyexec',
  'jiti',
  'ohash',
  'perfect-debounce',
  'pkg-types',
  'rc9',
  'destr',
  'deepmerge-ts',
  'effect',
  '@standard-schema/spec',
  'fast-check',
  'pure-rand',
  'empathic',
]

/** Windows engines the client and the migrate CLI look up by these names. */
const ENGINES = ['query_engine-windows.dll.node', 'schema-engine-windows.exe']

const versionOf = (pkgDir) => JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).version

rmSync(vendor, { recursive: true, force: true })
mkdirSync(vendorModules, { recursive: true })

const clientVersion = versionOf(join(sourceModules, '@prisma', 'client'))
const cliVersion = versionOf(join(sourceModules, 'prisma'))
if (clientVersion !== EXPECTED_VERSION || cliVersion !== EXPECTED_VERSION) {
  throw new Error(`expected Prisma ${EXPECTED_VERSION}, found client ${clientVersion} / cli ${cliVersion}`)
}

for (const name of PACKAGES) {
  const from = join(sourceModules, ...name.split('/'))
  cpSync(from, join(vendorModules, ...name.split('/')), {
    recursive: true,
    dereference: true,
    filter: (path) => !path.split(/[\\/]/).includes('.cache'),
  })
}

cpSync(join(sourceModules, '.prisma', 'client'), join(vendorModules, '.prisma', 'client'), {
  recursive: true, dereference: true,
})

const enginesDir = join(vendorModules, '@prisma', 'engines')
for (const engine of ENGINES) {
  const staged = join(enginesDir, engine)
  if (!statSync(staged).isFile() || statSync(staged).size < 1024 * 1024) {
    throw new Error(`staged engine missing or implausibly small: ${engine}`)
  }
}

cpSync(join(repoRoot, 'prisma', 'schema.prisma'), join(vendor, 'prisma', 'schema.prisma'))
cpSync(join(repoRoot, 'prisma', 'migrations'), join(vendor, 'prisma', 'migrations'), { recursive: true })

const migrations = readdirSync(join(vendor, 'prisma', 'migrations'), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
if (migrations.length !== 29) {
  throw new Error(`expected 29 migrations, staged ${migrations.length}`)
}

process.stdout.write(`staged Prisma ${EXPECTED_VERSION}: ${PACKAGES.length} packages, ${migrations.length} migrations\n`)
