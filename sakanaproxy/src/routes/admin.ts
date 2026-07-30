/**
 * Admin panel API + static asset serving.
 *
 * SECURITY: this router exposes account mutation (add/remove) and therefore
 * NEVER falls back to "no auth" the way /v1/* does. It is mounted only when
 * `config.admin.enabled` is true, which requires ADMIN_ENABLED=true AND an
 * ADMIN_TOKEN of at least 16 characters. See src/api/server.ts.
 *
 * Cookie values are never returned by this API — only a short fingerprint
 * derived from a salted hash, so operators can tell accounts apart without
 * exposing the session secret.
 */
import { Hono } from 'hono'
import crypto from 'crypto'
import fs from 'fs/promises'
import path from 'path'
import { fileURLToPath } from 'url'
import { config } from '../core/config.js'
import { logger } from '../core/logger.js'
import { metrics } from '../core/metrics.js'
import { cache } from '../cache/memory-cache.js'
import {
  addAccount,
  loadAccounts,
  removeAccount,
  getAccountCredentials,
} from '../core/accounts.js'
import {
  getAccountCount,
  getActiveAccountCount,
  getCooldownStatus,
  getInUseAccounts,
  clearAccountCooldown,
  markAccountRateLimited,
} from '../core/account-manager.js'
import { listActiveStreams, getStream, removeStream } from '../core/stream-registry.js'
import { getUserInfo, stopGeneration } from '../services/sakana.js'
import { listRegisteredModels } from '../core/model-registry.js'
import { testResultCache, type AccountTestResult } from './admin-state.js'

const app = new Hono()

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '../web')
const GSAP_FILE = path.resolve(__dirname, '../../node_modules/gsap/dist/gsap.min.js')

const startedAt = Date.now()

// ─── Auth ──────────────────────────────────────────────────────────────────────

function tokenMatches(provided: string): boolean {
  const expected = config.admin.token
  const a = Buffer.from(provided)
  const b = Buffer.from(expected)
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

/**
 * Extracts the admin token from either the Authorization header or the
 * X-Admin-Token header. The panel sends the latter.
 */
function extractToken(c: any): string | null {
  const auth = c.req.header('Authorization')
  if (auth?.startsWith('Bearer ')) return auth.slice(7)
  const header = c.req.header('X-Admin-Token')
  if (header) return header
  return null
}

app.use('/admin/api/*', async (c, next) => {
  if (config.admin.localBypass) {
    await next()
    return
  }

  const token = extractToken(c)
  if (!token || !tokenMatches(token)) {
    metrics.increment('admin.auth_failures')
    return c.json({ error: 'Unauthorized' }, 401)
  }
  await next()
})

// ─── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Short, stable, non-reversible identifier for a cookie so the panel can show
 * "which cookie is this" without ever exposing the value.
 */
function cookieFingerprint(accountId: string): string | null {
  const creds = getAccountCredentials(accountId)
  if (!creds?.cookie) return null
  return crypto
    .createHash('sha256')
    .update(`fp:${accountId}:${creds.cookie}`)
    .digest('hex')
    .slice(0, 8)
}

interface AccountView {
  id: string
  label: string
  email: string | null
  createdAt: string | null
  fingerprint: string | null
  inUse: boolean
  cooldown: { remainingMs: number; reason: string } | null
  lastTest: AccountTestResult | null
}

function buildAccountViews(): AccountView[] {
  // loadAccounts() redacts the cookie to '***' — safe by construction.
  const accounts = loadAccounts()
  const cooldowns = getCooldownStatus()
  const inUse = new Set(getInUseAccounts())

  return accounts.map((a) => ({
    id: a.id,
    label: a.label || '(unnamed)',
    email: a.email ?? null,
    createdAt: (a as any).created_at ?? a.createdAt ?? null,
    fingerprint: cookieFingerprint(a.id),
    inUse: inUse.has(a.id),
    cooldown: cooldowns[a.id]
      ? { remainingMs: cooldowns[a.id].remainingMs, reason: cooldowns[a.id].reason }
      : null,
    lastTest: testResultCache.get(a.id) ?? null,
  }))
}

function snapshotNumbers() {
  const snap = metrics.snapshot()
  const counters = snap.counters as Record<string, number>
  const histograms = snap.histograms as Record<string, { count: number; sum: number; min: number; max: number }>

  const chatInit = histograms['latency.chat_init']
  const request = histograms['latency.request']

  return {
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    requestsTotal: counters['requests.total'] ?? 0,
    requestsChat: counters['requests.chat_completions'] ?? 0,
    requestsResponses: counters['requests.responses'] ?? 0,
    requestsErrors: counters['requests.errors'] ?? 0,
    avgRequestMs: request?.count ? Math.round(request.sum / request.count) : 0,
    avgChatInitMs: chatInit?.count ? Math.round(chatInit.sum / chatInit.count) : 0,
  }
}

// ─── API ───────────────────────────────────────────────────────────────────────

/** Cheap endpoint the panel uses to determine whether login is required. */
app.get('/admin/api/session', (c) => c.json({
  ok: true,
  authRequired: !config.admin.localBypass,
  mode: config.admin.localBypass ? 'local' : 'token',
}))

app.get('/admin/api/overview', async (c) => {
  const accounts = buildAccountViews()
  const streams = listActiveStreams()
  const totalAccounts = getAccountCount()
  const activeAccounts = getActiveAccountCount()

  let health: 'ok' | 'degraded' | 'down' = 'ok'
  if (totalAccounts === 0) health = 'down'
  else if (activeAccounts === 0) health = 'degraded'

  return c.json({
    health,
    accounts,
    totals: {
      accounts: totalAccounts,
      activeAccounts,
      cooldownAccounts: totalAccounts - activeAccounts,
      activeStreams: streams.length,
    },
    metrics: snapshotNumbers(),
    models: listRegisteredModels().map((m) => ({ id: m.id, contextWindow: m.context_window })),
    cache: await cache.getStats(),
    defaultModel: config.sakana.defaultModel,
    apiKeySet: config.apiKey.length > 0,
    serverTime: Date.now(),
  })
})

app.get('/admin/api/accounts', (c) => {
  const accounts = buildAccountViews()
  return c.json({ accounts, total: accounts.length })
})

app.post('/admin/api/accounts', async (c) => {
  let body: any
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400)
  }

  const cookie = typeof body?.cookie === 'string' ? body.cookie : ''
  if (!cookie.trim()) {
    return c.json({ error: 'cookie is required' }, 400)
  }

  const label = typeof body?.label === 'string' && body.label.trim()
    ? body.label.trim().slice(0, 64)
    : `Account ${new Date().toISOString().slice(0, 10)}`
  const email = typeof body?.email === 'string' && body.email.trim()
    ? body.email.trim().slice(0, 190)
    : undefined

  try {
    const account = addAccount(label, cookie, email)
    logger.info('Admin', `Account added via panel: ${account.label} (${account.id})`)

    // Validate right away so the panel can show a real result.
    let valid: boolean | null = null
    let username: string | null = null
    try {
      const info = await getUserInfo(account)
      valid = Boolean(info && !info.isAnonymous)
      username = info?.username || info?.email || info?.id || null
    } catch {
      valid = null
    }

    return c.json({
      account: buildAccountViews().find((a) => a.id === account.id) ?? null,
      validation: { valid, username },
    }, 201)
  } catch (err: any) {
    return c.json({ error: err.message }, 400)
  }
})

app.delete('/admin/api/accounts/:id', (c) => {
  const id = c.req.param('id')
  const removed = removeAccount(id)
  if (!removed) return c.json({ error: 'Account not found' }, 404)
  logger.info('Admin', `Account removed via panel: ${id}`)
  return c.json({ ok: true })
})

app.post('/admin/api/accounts/:id/test', async (c) => {
  const id = c.req.param('id')
  const creds = getAccountCredentials(id)
  if (!creds) return c.json({ error: 'Account not found' }, 404)

  const started = Date.now()
  const info = await getUserInfo(creds)
  const latencyMs = Date.now() - started

  const result: AccountTestResult = info
    ? {
        valid: !info.isAnonymous,
        anonymous: Boolean(info.isAnonymous),
        username: info.username || info.email || info.id || null,
        latencyMs,
        testedAt: Date.now(),
      }
    : { valid: false, anonymous: false, username: null, latencyMs, testedAt: Date.now() }

  testResultCache.set(id, result)
  return c.json(result)
})

app.post('/admin/api/accounts/:id/cooldown/clear', (c) => {
  const id = c.req.param('id')
  const creds = getAccountCredentials(id)
  if (!creds) return c.json({ error: 'Account not found' }, 404)
  clearAccountCooldown(id)
  logger.info('Admin', `Cooldown cleared via panel: ${id}`)
  return c.json({ ok: true })
})

app.post('/admin/api/accounts/:id/cooldown', async (c) => {
  const id = c.req.param('id')
  const creds = getAccountCredentials(id)
  if (!creds) return c.json({ error: 'Account not found' }, 404)

  let body: any = {}
  try {
    body = await c.req.json()
  } catch {
    // empty body is fine — fall back to the default below
  }

  const minutes = Number(body?.minutes)
  const safeMinutes = Number.isFinite(minutes) ? Math.min(Math.max(minutes, 1), 24 * 60) : 5
  markAccountRateLimited(id, safeMinutes * 60 * 1000, 'ManualPause')
  return c.json({ ok: true, minutes: safeMinutes })
})

app.get('/admin/api/streams', (c) => {
  const streams = listActiveStreams().map((s) => ({
    ...s,
    ageMs: Date.now() - s.createdAt,
  }))
  return c.json({ streams, total: streams.length })
})

app.post('/admin/api/streams/:id/stop', async (c) => {
  const id = c.req.param('id')
  const entry = getStream(id)
  if (!entry) return c.json({ error: 'Stream not found' }, 404)

  const creds = getAccountCredentials(entry.accountId)
  if (creds) {
    await stopGeneration(creds, entry.conversationId, entry.generationId)
  }
  entry.abortController.abort()
  removeStream(id)
  logger.info('Admin', `Stream stopped via panel: ${id}`)
  return c.json({ ok: true })
})

// ─── Static assets ─────────────────────────────────────────────────────────────

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
}

async function sendAsset(c: any, filePath: string, cacheControl = 'no-cache') {
  try {
    const data = await fs.readFile(filePath, 'utf8')
    const ext = path.extname(filePath)
    return c.body(data, 200, {
      'Content-Type': CONTENT_TYPES[ext] ?? 'application/octet-stream',
      'Cache-Control': cacheControl,
      // The panel is self-contained: no external origins needed.
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    })
  } catch (err: any) {
    logger.error('Admin', `Failed to read asset ${filePath}: ${err.message}`)
    return c.text('Not found', 404)
  }
}

app.get('/admin', (c) => sendAsset(c, path.join(WEB_DIR, 'index.html')))
app.get('/admin/', (c) => sendAsset(c, path.join(WEB_DIR, 'index.html')))
app.get('/admin/app.css', (c) => sendAsset(c, path.join(WEB_DIR, 'app.css')))
app.get('/admin/app.js', (c) => sendAsset(c, path.join(WEB_DIR, 'app.js')))
// GSAP is served from node_modules so the panel needs no external CDN.
app.get('/admin/vendor/gsap.min.js', (c) => sendAsset(c, GSAP_FILE, 'public, max-age=86400'))

export { app as adminApp }
