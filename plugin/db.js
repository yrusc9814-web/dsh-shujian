/**
 * Shujian database for one DSH profile (Step 2).
 *
 * The database, book originals, temporary uploads and covers live under the
 * profile's own `data/shujian/`, never inside the plugin install directory.
 * The first enable creates the SQLite file and deploys the bundled migration
 * chain; later enables reopen the same file. A failed init leaves the file
 * untouched — nothing here deletes or rebuilds it.
 */
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const pluginDir = dirname(fileURLToPath(import.meta.url))
const require = createRequire(join(pluginDir, 'vendor', 'node_modules', '.prisma', 'client', 'index.js'))

/** Generated client, shipped inside the plugin so install needs no repo. */
const { PrismaClient } = require(join(pluginDir, 'vendor', 'node_modules', '.prisma', 'client'))

const SCHEMA = join(pluginDir, 'vendor', 'prisma', 'schema.prisma')
const MIGRATE_CLI = join(pluginDir, 'vendor', 'node_modules', 'prisma', 'build', 'index.js')
const QUERY_ENGINE = join(pluginDir, 'vendor', 'node_modules', '@prisma', 'engines', 'query_engine-windows.dll.node')
const SCHEMA_ENGINE = join(pluginDir, 'vendor', 'node_modules', '@prisma', 'engines', 'schema-engine-windows.exe')

/** Stable owner of this profile. One row, created once, never re-keyed. */
const OWNER_KEY = 'dsh-profile:owner'
const OWNER_NAME = '书见'

/** Business files for one profile, kept apart from the plugin install. */
export function shujianPaths(profileDir) {
  const root = join(profileDir, 'data', 'shujian')
  return {
    root,
    databaseFile: join(root, 'shujian.sqlite'),
    originalsDir: join(root, 'originals'),
    tempDir: join(root, 'temp'),
    coversDir: join(root, 'covers'),
  }
}

/** `file:` URL Prisma resolves against, with Windows separators escaped. */
function databaseUrl(databaseFile) {
  return `file:${databaseFile.replaceAll('\\', '/')}`
}

/**
 * Deploy the bundled migration chain. The engines travel with the plugin, so
 * this never reaches the network and never resets an existing database.
 * @param {string} databaseFile - SQLite file to migrate in place.
 * @returns {Promise<void>}
 */
function deployMigrations(databaseFile) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MIGRATE_CLI, 'migrate', 'deploy', '--schema', SCHEMA], {
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl(databaseFile),
        PRISMA_QUERY_ENGINE_LIBRARY: QUERY_ENGINE,
        PRISMA_SCHEMA_ENGINE_BINARY: SCHEMA_ENGINE,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout.on('data', (chunk) => { output += chunk })
    child.stderr.on('data', (chunk) => { output += chunk })
    child.on('error', reject)
    child.on('exit', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`prisma migrate deploy exited ${code}: ${output.trim().slice(-1200)}`))
    })
  })
}

/**
 * Open this profile's database and return its stable owner.
 * Creating the directories and the owner row happens only after the migration
 * succeeds; a failure before that leaves whatever file was already there.
 * @param {string} profileDir - `profileContext.dir` for the running profile.
 * @returns {Promise<{prisma: import('@prisma/client').PrismaClient, paths: ReturnType<typeof shujianPaths>, owner: {id: string, externalKey: string, displayName: string}}>}
 */
export async function openDatabase(profileDir) {
  const paths = shujianPaths(profileDir)
  mkdirSync(paths.root, { recursive: true })
  await deployMigrations(paths.databaseFile)
  mkdirSync(paths.originalsDir, { recursive: true })
  mkdirSync(paths.tempDir, { recursive: true })
  mkdirSync(paths.coversDir, { recursive: true })

  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl(paths.databaseFile) } } })
  try {
    const owner = await prisma.user.upsert({
      where: { externalKey: OWNER_KEY },
      create: { externalKey: OWNER_KEY, displayName: OWNER_NAME },
      update: {},
    })
    return { prisma, paths, owner }
  } catch (error) {
    await prisma.$disconnect().catch(() => {})
    throw error
  }
}

/**
 * Close the client opened by `openDatabase`.
 * @param {{prisma: {\$disconnect: () => Promise<void>}}} database
 * @returns {Promise<void>}
 */
export async function closeDatabase(database) {
  await database.prisma.$disconnect()
}
