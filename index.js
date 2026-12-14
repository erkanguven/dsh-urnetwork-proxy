import http from 'node:http'
import net from 'node:net'
import tls from 'node:tls'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  fetchProviderLocations,
  loginWithAuthCode,
  provisionHostedProxy,
  removeHostedClient,
  tryCreateApiKey,
} from './urnetwork-api.js'

export const inject = ['webServer']

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const DATA_DIR = join(DSH_HOME, 'data', 'dsh-urnetwork-proxy')
const AUTH_FILE = join(DATA_DIR, 'auth.json')
const STATE_FILE = join(DATA_DIR, 'state.json')
const MAX_BODY_BYTES = 64 * 1024
const LOCATIONS_CACHE_MS = 5 * 60 * 1000

const BEST_AVAILABLE_LOCATION = {
  key: 'best_available',
  kind: 'best_available',
  id: '',
  name: 'Best Available',
  countryCode: '',
  type: 'auto',
  providerCount: 0,
}

async function writeJsonAtomic(filePath, data) {
  await mkdir(DATA_DIR, { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  await rename(tmp, filePath)
}

async function readJsonSafe(filePath, fallback) {
  try {
    const raw = await readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : fallback
  } catch {
    return fallback
  }
}

async function readBridgeToken() {
  const tokenFile = process.env.DSH_URNETWORK_BRIDGE_TOKEN_FILE || join(DSH_HOME, '.urnetwork-bridge-token')
  try {
    return (await readFile(tokenFile, 'utf8')).trim()
  } catch {
    return (process.env.DSH_URNETWORK_BRIDGE_TOKEN || '').trim()
  }
}

export async function bridgeControlRequest(path, { method = 'GET', body = null } = {}) {
  const baseUrl = (process.env.DSH_URNETWORK_BRIDGE_CONTROL_URL || '').trim()
  if (!baseUrl) {
    return { available: false, ok: false, error: 'Local proxy bridge is not running in this environment' }
  }
  const token = await readBridgeToken()
  return new Promise((resolve) => {
    const url = new URL(path, baseUrl)
    const payload = body !== null ? JSON.stringify(body) : null
    const headers = { Accept: 'application/json' }
    if (token) headers['X-Bridge-Token'] = token
    if (payload !== null) {
      headers['Content-Type'] = 'application/json'
      headers['Content-Length'] = Buffer.byteLength(payload)
    }
    const req = http.request({
      hostname: url.hostname,
      port: url.port || 80,
      path: `${url.pathname}${url.search}`,
      method,
      headers,
      timeout: 5000,
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        try {
          const data = raw ? JSON.parse(raw) : {}
          resolve({ available: true, status: res.statusCode || 0, ...data })
        } catch {
          resolve({ available: true, ok: false, status: res.statusCode || 0, error: 'Invalid bridge response' })
        }
      })
    })
    req.on('timeout', () => {
      req.destroy()
      resolve({ available: false, ok: false, error: 'Bridge control timeout' })
    })
    req.on('error', (err) => {
      resolve({ available: false, ok: false, error: String(err?.message || err) })
    })
    if (payload !== null) req.write(payload)
    req.end()
  })
}

/**
 * Probes https://ur.io/ip explicitly through the local HTTP proxy bridge
 * so the returned IP matches actual egress through the bridge.
 */
export function probeExitIpViaBridge(bridgeUrlStr, timeoutMs = 15_000) {
  const startedAt = Date.now()
  return new Promise((resolve, reject) => {
    const bridge = bridgeUrlStr ? new URL(bridgeUrlStr) : null
    const targetHost = 'ur.io'
    const targetPort = 443

    let settled = false
    const done = (err, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(value)
    }

    const timer = setTimeout(() => {
      done(new Error(`Exit IP check timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    const runTlsGet = (socket) => {
      const tlsSock = tls.connect({ socket, servername: targetHost }, () => {
        const reqLines = [
          'GET /ip HTTP/1.1',
          `Host: ${targetHost}`,
          'Accept: application/json',
          'User-Agent: dsh-urnetwork-proxy/0.1.0',
          'Connection: close',
          '',
          '',
        ].join('\r\n')
        tlsSock.write(reqLines)
      })

      const chunks = []
      tlsSock.on('data', (c) => chunks.push(c))
      tlsSock.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        const sep = raw.indexOf('\r\n\r\n')
        if (sep === -1) return done(new Error('Malformed HTTP response from ur.io/ip'))
        const head = raw.slice(0, sep)
        const body = raw.slice(sep + 4).trim()
        const statusMatch = /^HTTP\/\d+\.\d+\s+(\d+)/.exec(head)
        const statusCode = statusMatch ? Number(statusMatch[1]) : 0
        if (statusCode < 200 || statusCode >= 300) {
          return done(new Error(`ur.io/ip returned HTTP ${statusCode}`))
        }
        let parsed = {}
        try {
          parsed = JSON.parse(body)
        } catch {
          parsed = { ip: body.split(/\s+/)[0] || '' }
        }
        done(null, {
          ip: parsed.ip || parsed.client_address || '',
          country: parsed.country || parsed.country_name || '',
          countryCode: parsed.country_code || '',
          city: parsed.city || '',
          latencyMs: Date.now() - startedAt,
        })
      })
      tlsSock.on('error', (err) => done(err))
    }

    if (!bridge) {
      const direct = net.connect({ host: targetHost, port: targetPort }, () => runTlsGet(direct))
      direct.on('error', (err) => done(err))
      return
    }

    const sock = net.connect({
      host: bridge.hostname,
      port: Number(bridge.port) || 80,
    }, () => {
      sock.write(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n\r\n`)
    })

    let buf = Buffer.alloc(0)
    const onConnectData = (chunk) => {
      buf = Buffer.concat([buf, chunk])
      const idx = buf.indexOf('\r\n\r\n')
      if (idx === -1) {
        if (buf.length > 8192) {
          sock.destroy()
          done(new Error('Bridge CONNECT response too large'))
        }
        return
      }
      sock.off('data', onConnectData)
      const firstLine = buf.subarray(0, idx).toString('latin1').split('\r\n')[0] || ''
      const match = /^HTTP\/\d+\.\d+\s+(\d+)/.exec(firstLine)
      const code = match ? Number(match[1]) : 0
      if (code !== 200) {
        sock.destroy()
        return done(new Error(`Proxy bridge returned HTTP ${code || 'error'} (fail-closed or upstream unavailable)`))
      }
      runTlsGet(sock)
    }

    sock.on('data', onConnectData)
    sock.on('error', (err) => done(err))
  })
}

export function isClientExpired(client, skewMs = 120_000) {
  if (!client || !client.host || !client.port) return true
  if (!client.expirationTime) return false
  const exp = Date.parse(client.expirationTime)
  if (!Number.isFinite(exp)) return false
  return Date.now() + skewMs >= exp
}

function sameLocation(a, b) {
  const ka = a?.key || 'best_available'
  const kb = b?.key || 'best_available'
  return ka === kb
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        req.destroy()
        return reject(new Error('Request body too large'))
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new Error('Invalid JSON body'))
      }
    })
    req.on('error', reject)
  })
}

function isLoopbackAddr(addr) {
  if (!addr) return false
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

export function apply(ctx) {
  let auth = { token: '', tokenType: '', networkName: '' }
  let state = {
    enabled: false,
    location: BEST_AVAILABLE_LOCATION,
    activeClient: null,
  }
  let locationsCache = { fetchedAt: 0, items: [] }
  let busy = Promise.resolve()

  const withLock = (fn) => {
    const next = busy.then(fn, fn)
    busy = next.then(() => {}, () => {})
    return next
  }

  async function loadAll() {
    auth = await readJsonSafe(AUTH_FILE, { token: '', tokenType: '', networkName: '' })
    const loaded = await readJsonSafe(STATE_FILE, null)
    if (loaded) {
      state = {
        enabled: Boolean(loaded.enabled),
        location: loaded.location && typeof loaded.location === 'object'
          ? loaded.location
          : BEST_AVAILABLE_LOCATION,
        activeClient: loaded.activeClient && typeof loaded.activeClient === 'object'
          ? loaded.activeClient
          : null,
      }
    }
    await pushStateToBridge()
  }

  async function saveState() {
    await writeJsonAtomic(STATE_FILE, state)
  }

  async function saveAuth() {
    await writeJsonAtomic(AUTH_FILE, auth)
  }

  async function pushStateToBridge() {
    const upstream = state.enabled && state.activeClient
      ? {
          scheme: state.activeClient.scheme || 'https',
          host: state.activeClient.host,
          port: state.activeClient.port,
        }
      : null
    return bridgeControlRequest('/config', {
      method: 'POST',
      body: {
        enabled: Boolean(state.enabled),
        upstream,
      },
    })
  }

  function publicStatus(bridgeInfo) {
    return {
      ok: true,
      authenticated: Boolean(auth.token),
      tokenType: auth.tokenType || '',
      networkName: auth.networkName || '',
      enabled: Boolean(state.enabled),
      location: state.location || BEST_AVAILABLE_LOCATION,
      activeClient: state.activeClient
        ? {
            hasClient: true,
            scheme: state.activeClient.scheme,
            proxyHost: state.activeClient.proxyHost || '',
            port: state.activeClient.port,
            expirationTime: state.activeClient.expirationTime || null,
            expired: isClientExpired(state.activeClient),
          }
        : null,
      bridge: {
        url: process.env.DSH_URNETWORK_BRIDGE_URL || '',
        available: Boolean(bridgeInfo?.available),
        enabled: Boolean(bridgeInfo?.enabled),
        hasUpstream: Boolean(bridgeInfo?.hasUpstream),
        error: bridgeInfo?.available ? null : (bridgeInfo?.error || null),
      },
    }
  }

  const initPromise = loadAll().catch((err) => {
    ctx.logger?.warn?.(`[dsh-urnetwork-proxy] initial load warning: ${String(err?.message || err)}`)
  })

  const admittedRequests = new WeakSet()
  const disposers = []

  ctx.on('dispose', () => {
    while (disposers.length) {
      const dispose = disposers.pop()
      try { if (typeof dispose === 'function') dispose() } catch {}
    }
  })

  function registerRoute(route) {
    const wrapped = {
      ...route,
      handler: (req, res, peer) => {
        if (peer) admittedRequests.add(req)
        return route.handler(req, res, peer)
      },
    }
    const dispose = ctx.webServer.register(wrapped)
    if (typeof dispose === 'function') disposers.push(dispose)
    return dispose
  }

  function admit(req, res) {
    if (admittedRequests.has(req)) return true
    if (isLoopbackAddr(req.socket?.remoteAddress)) return true
    sendJson(res, 403, { ok: false, error: 'forbidden' })
    return false
  }

  registerRoute({
    kind: 'exact',
    path: '/api/dsh-urnetwork-proxy/status',
    handler: async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendJson(res, 405, { ok: false, error: 'method not allowed' })
      }
      if (!admit(req, res)) return
      await initPromise
      const bridgeInfo = await bridgeControlRequest('/status', { method: 'GET' })
      sendJson(res, 200, publicStatus(bridgeInfo))
    },
  })

  registerRoute({
    kind: 'exact',
    path: '/api/dsh-urnetwork-proxy/auth',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        return sendJson(res, 405, { ok: false, error: 'method not allowed' })
      }
      if (!admit(req, res)) return
      await initPromise
      try {
        const body = await readJsonBody(req)
        const result = await withLock(async () => {
          let token = ''
          let tokenType = ''
          let networkName = ''

          if (typeof body.apiKey === 'string' && body.apiKey.trim()) {
            token = body.apiKey.trim()
            tokenType = token.startsWith('urn_') ? 'api_key' : 'jwt'
          } else if (typeof body.authCode === 'string' && body.authCode.trim()) {
            const login = await loginWithAuthCode(body.authCode.trim())
            networkName = login.networkName
            const apiKey = await tryCreateApiKey(login.jwt)
            if (apiKey) {
              token = apiKey
              tokenType = 'api_key'
            } else {
              token = login.jwt
              tokenType = 'jwt'
            }
          } else {
            throw new Error('Provide either an API key (urn_...) or an Auth Code')
          }

          // Verify token by fetching provider locations
          const locations = await fetchProviderLocations(token)
          locationsCache = { fetchedAt: Date.now(), items: locations }

          auth = { token, tokenType, networkName }
          await saveAuth()

          const bridgeInfo = await bridgeControlRequest('/status', { method: 'GET' })
          return { ...publicStatus(bridgeInfo), locationsCount: locations.length }
        })
        sendJson(res, 200, result)
      } catch (err) {
        sendJson(res, 400, { ok: false, error: String(err?.message || err) })
      }
    },
  })

  registerRoute({
    kind: 'exact',
    path: '/api/dsh-urnetwork-proxy/locations',
    handler: async (req, res) => {
      if (req.method !== 'GET') {
        return sendJson(res, 405, { ok: false, error: 'method not allowed' })
      }
      if (!admit(req, res)) return
      await initPromise
      if (!auth.token) {
        return sendJson(res, 401, { ok: false, error: 'Not authenticated' })
      }
      try {
        const url = new URL(req.url, 'http://127.0.0.1')
        const refresh = url.searchParams.get('refresh') === '1'
        if (refresh || !locationsCache.items.length || Date.now() - locationsCache.fetchedAt > LOCATIONS_CACHE_MS) {
          const items = await fetchProviderLocations(auth.token)
          locationsCache = { fetchedAt: Date.now(), items }
        }
        sendJson(res, 200, { ok: true, locations: locationsCache.items })
      } catch (err) {
        sendJson(res, 502, { ok: false, error: String(err?.message || err) })
      }
    },
  })

  registerRoute({
    kind: 'exact',
    path: '/api/dsh-urnetwork-proxy/connect',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        return sendJson(res, 405, { ok: false, error: 'method not allowed' })
      }
      if (!admit(req, res)) return
      await initPromise
      if (!auth.token) {
        return sendJson(res, 401, { ok: false, error: 'Sign in with a URnetwork API key or Auth Code first' })
      }
      try {
        const body = await readJsonBody(req)
        const result = await withLock(async () => {
          const targetLocation = body.location && typeof body.location === 'object'
            ? {
                key: String(body.location.key || 'best_available'),
                kind: String(body.location.kind || 'best_available'),
                id: String(body.location.id || ''),
                name: String(body.location.name || 'Best Available'),
                countryCode: String(body.location.countryCode || ''),
                type: String(body.location.type || 'auto'),
                providerCount: Number(body.location.providerCount) || 0,
              }
            : (state.location || BEST_AVAILABLE_LOCATION)

          const forceNew = Boolean(body.forceNew)
          const canReuse =
            !forceNew
            && sameLocation(state.location, targetLocation)
            && state.activeClient
            && !isClientExpired(state.activeClient)

          if (canReuse) {
            state.enabled = true
            await saveState()
            const bridgeInfo = await pushStateToBridge()
            return publicStatus(bridgeInfo)
          }

          const previousClient = state.activeClient
          let nextClient
          let releasedPrevious = false

          try {
            // Pro-friendly order: provision new client first for zero-downtime switch.
            nextClient = await provisionHostedProxy(auth.token, targetLocation)
          } catch (err) {
            // Free plan allows 1 active hosted proxy: release old client and retry once.
            if (err?.clientLimit && previousClient?.clientId) {
              await removeHostedClient(auth.token, previousClient.clientId)
              releasedPrevious = true
              nextClient = await provisionHostedProxy(auth.token, targetLocation)
            } else {
              throw err
            }
          }

          state = {
            enabled: true,
            location: targetLocation,
            activeClient: nextClient,
          }
          await saveState()
          const bridgeInfo = await pushStateToBridge()

          if (!releasedPrevious && previousClient?.clientId && previousClient.clientId !== nextClient.clientId) {
            void removeHostedClient(auth.token, previousClient.clientId)
          }

          return publicStatus(bridgeInfo)
        })
        sendJson(res, 200, result)
      } catch (err) {
        sendJson(res, 502, { ok: false, error: String(err?.message || err) })
      }
    },
  })

  registerRoute({
    kind: 'exact',
    path: '/api/dsh-urnetwork-proxy/disconnect',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        return sendJson(res, 405, { ok: false, error: 'method not allowed' })
      }
      if (!admit(req, res)) return
      await initPromise
      try {
        const result = await withLock(async () => {
          // Keep activeClient cached so re-enabling does not consume Free create quota.
          state.enabled = false
          await saveState()
          const bridgeInfo = await pushStateToBridge()
          return publicStatus(bridgeInfo)
        })
        sendJson(res, 200, result)
      } catch (err) {
        sendJson(res, 500, { ok: false, error: String(err?.message || err) })
      }
    },
  })

  registerRoute({
    kind: 'exact',
    path: '/api/dsh-urnetwork-proxy/logout',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        return sendJson(res, 405, { ok: false, error: 'method not allowed' })
      }
      if (!admit(req, res)) return
      await initPromise
      try {
        const result = await withLock(async () => {
          const oldToken = auth.token
          const oldClientId = state.activeClient?.clientId
          state = { enabled: false, location: BEST_AVAILABLE_LOCATION, activeClient: null }
          auth = { token: '', tokenType: '', networkName: '' }
          locationsCache = { fetchedAt: 0, items: [] }
          const bridgeInfo = await pushStateToBridge()
          await rm(AUTH_FILE, { force: true })
          await rm(STATE_FILE, { force: true })
          if (oldToken && oldClientId) {
            void removeHostedClient(oldToken, oldClientId)
          }
          return publicStatus(bridgeInfo)
        })
        sendJson(res, 200, result)
      } catch (err) {
        sendJson(res, 500, { ok: false, error: String(err?.message || err) })
      }
    },
  })

  registerRoute({
    kind: 'exact',
    path: '/api/dsh-urnetwork-proxy/ip',
    handler: async (req, res) => {
      if (req.method !== 'GET') {
        return sendJson(res, 405, { ok: false, error: 'method not allowed' })
      }
      if (!admit(req, res)) return
      await initPromise
      try {
        const bridgeUrl = (process.env.DSH_URNETWORK_BRIDGE_URL || process.env.HTTPS_PROXY || '').trim()
        const info = await probeExitIpViaBridge(bridgeUrl || null)
        sendJson(res, 200, { ok: true, ...info })
      } catch (err) {
        sendJson(res, 502, { ok: false, error: String(err?.message || err) })
      }
    },
  })
}
