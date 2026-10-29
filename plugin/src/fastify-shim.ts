/**
 * Minimal Fastify-compatible surface for the shared business route modules.
 *
 * The reading-club routes are written against `FastifyInstance`
 * (`app.get/post/patch(path, handler)`, `request.{id,body,query,params}`,
 * `reply.status(n).send(body)`). DSH's fetch registry only accepts exact paths
 * whose methods are GET, HEAD or POST — it cannot express `/reviews/:id/answer`.
 *
 * So this adapter collects the original registrations unchanged, and exposes a
 * single POST endpoint that carries the original path in an envelope. One route
 * registration serves the whole business surface, and the path stays 1:1 with
 * the Fastify route, so there is no second path table to drift.
 */
import { randomUUID } from 'node:crypto'
import { ZodError } from 'zod'
import { LearningAiError } from '../../backend/src/modules/learning/ai-client.js'
import { LearningRequestError } from '../../backend/src/modules/learning/errors.js'
import type { HostRoute } from './host.js'

export type ShimRequest = {
  id: string
  method: string
  url: string
  body: unknown
  query: Record<string, string>
  params: Record<string, string>
}

export type ShimReply = {
  statusCode: number
  payload: unknown
  status(code: number): ShimReply
  send(body?: unknown): ShimReply
}

type ShimHandler = (request: ShimRequest, reply: ShimReply) => unknown

type Compiled = {
  method: string
  pattern: string
  keys: string[]
  regex: RegExp
  handler: ShimHandler
}

const DISPATCH_PATH = '/api/shujian/dispatch'

function escape(segment: string) {
  return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function compile(method: string, pattern: string, handler: ShimHandler): Compiled {
  const keys: string[] = []
  const source = pattern.split('/').map((segment) => {
    if (!segment.startsWith(':')) return escape(segment)
    keys.push(segment.slice(1))
    return '([^/]+)'
  }).join('/')
  return { method, pattern, keys, regex: new RegExp(`^${source}$`), handler }
}

function createReply(): ShimReply {
  const reply: ShimReply = {
    statusCode: 200,
    payload: undefined,
    status(code: number) { reply.statusCode = code; return reply },
    send(body?: unknown) { reply.payload = body; return reply },
  }
  return reply
}

/**
 * A request-scoped error envelope mirroring backend/src/plugins/error-handler.ts,
 * so the page sees the same `error.message` / `error.details` it sees standalone.
 */
function errorResponse(error: unknown, requestId: string) {
  if (error instanceof ZodError) {
    return { status: 400, body: { error: { code: 'VALIDATION_ERROR', message: '请求参数无效', requestId, details: error.issues } } }
  }
  if (error instanceof LearningAiError) {
    return { status: error.statusCode, body: { error: { code: error.code, message: error.message, state: error.state, requestId } } }
  }
  if (error instanceof LearningRequestError) {
    return { status: error.statusCode, body: { error: { code: 'REQUEST_ERROR', message: error.message, requestId, status: error.statusCode } } }
  }
  const prismaCode = (error as { code?: unknown })?.code
  if (prismaCode === 'P2021' || prismaCode === 'P2022') {
    return { status: 503, body: { error: { code: 'DB_NEEDS_MIGRATION', message: '数据库结构未升级到当前代码，请重启插件以部署迁移。', requestId, status: 503 } } }
  }
  const message = error instanceof Error ? error.message : '服务器内部错误'
  return { status: 500, body: { error: { code: 'INTERNAL_ERROR', message, requestId, status: 500 } } }
}

/**
 * Collect the shared modules' route registrations.
 * Only the members those modules actually call are implemented.
 */
export function createFastifyShim() {
  const routes: Compiled[] = []
  const add = (method: string) => (pattern: string, handler: ShimHandler) => {
    routes.push(compile(method, pattern, handler))
  }
  const app = {
    get: add('GET'),
    post: add('POST'),
    patch: add('PATCH'),
    put: add('PUT'),
    delete: add('DELETE'),
  }
  return { app, routes }
}

/** Serve one envelope: `{ method, path, body? }` where path keeps its query. */
async function dispatch(routes: Compiled[], request: Request) {
  let envelope: { method?: unknown, path?: unknown, body?: unknown } = {}
  try {
    const parsed = await request.json()
    if (parsed && typeof parsed === 'object') envelope = parsed as typeof envelope
  } catch { /* an empty envelope falls through to the bad-request answer */ }
  const method = typeof envelope.method === 'string' ? envelope.method.toUpperCase() : ''
  const rawPath = typeof envelope.path === 'string' ? envelope.path : ''
  if (!method || !rawPath) {
    return Response.json({ error: { code: 'BAD_DISPATCH', message: 'dispatch 需要 method 与 path' } }, { status: 400 })
  }

  const url = new URL(rawPath, 'http://shujian.invalid')
  const matched = routes.find((route) => route.method === method && route.regex.test(url.pathname))
  if (!matched) {
    return Response.json({ error: { code: 'NOT_FOUND', message: `没有匹配的路由：${method} ${url.pathname}` } }, { status: 404 })
  }
  const values = matched.regex.exec(url.pathname) ?? []
  const params: Record<string, string> = {}
  matched.keys.forEach((key, index) => { params[key] = decodeURIComponent(values[index + 1] ?? '') })

  const requestId = randomUUID()
  const reply = createReply()
  const shimRequest: ShimRequest = {
    id: requestId,
    method,
    url: rawPath,
    body: envelope.body ?? null,
    query: Object.fromEntries(url.searchParams.entries()),
    params,
  }

  try {
    const returned = await matched.handler(shimRequest, reply)
    if (returned === reply) {
      return Response.json(reply.payload ?? null, { status: reply.statusCode })
    }
    if (returned !== undefined) {
      return Response.json(returned, { status: reply.statusCode })
    }
    return Response.json(reply.payload ?? null, { status: reply.statusCode })
  } catch (error) {
    const failure = errorResponse(error, requestId)
    return Response.json(failure.body, { status: failure.status })
  }
}

/** The single exact route that carries the whole business surface. */
export function dispatcherRoute(routes: Compiled[]): HostRoute {
  return {
    path: DISPATCH_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: (request) => dispatch(routes, request),
  }
}

export { DISPATCH_PATH }
