import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  fetchProviderLocations,
  fetchSubscriptionBalance,
  listActiveProxies,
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
const BALANCE_CACHE_MS = 2 * 60 * 1000
const MAX_RECENT_LOCATIONS = 4
const MAX_FAVORITE_LOCATIONS = 12
export const FREE_CREATE_WINDOW_MS = 65_000
export const FREE_CREATE_SOFT_LIMIT = 4

const BEST_AVAILABLE_LOCATION = {
  key: 'best_available',
  kind: 'best_available',
  id: '',
  name: 'Best Available',
  countryCode: '',
  type: 'auto',
  providerCount: 0,
}

export function sanitizeLocation(loc) {
  if (!loc || typeof loc !== 'object') return BEST_AVAILABLE_LOCATION
  const key = String(loc.key || 'best_available').trim()
  if (!key || key === 'best_available') return BEST_AVAILABLE_LOCATION
  return {
    key,
    kind: String(loc.kind || 'location'),
    id: String(loc.id || ''),
    name: String(loc.name || key),
    countryCode: String(loc.countryCode || '').toUpperCase(),
    type: String(loc.type || 'location'),
    providerCount: Number(loc.providerCount) || 0,
  }
}

export function pushRecentLocation(list, loc, max = MAX_RECENT_LOCATIONS) {
  const clean = sanitizeLocation(loc)
  if (clean.key === 'best_available') return Array.isArray(list) ? list.slice(0, max) : []
  const prev = Array.isArray(list) ? list : []
  return [clean, ...prev.filter((item) => item && item.key !== clean.key)].slice(0, max)
}

export function toggleFavoriteLocation(list, loc, max = MAX_FAVORITE_LOCATIONS) {
  const clean = sanitizeLocation(loc)
  if (clean.key === 'best_available') return Array.isArray(list) ? list.slice(0, max) : []
  const prev = Array.isArray(list) ? list : []
  const exists = prev.some((item) => item && item.key === clean.key)
  if (exists) return prev.filter((item) => item && item.key !== clean.key)
  return [...prev, clean].slice(0, max)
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

export function parseIpInfoJson(body) {
  const parsed = JSON.parse(body)
  if (!parsed || typeof parsed !== 'object' || !parsed.ip) return null
  return {
    ip: String(parsed.ip),
    city: typeof parsed.city === 'string' ? parsed.city : '',
    region: typeof parsed.region === 'string' ? parsed.region : '',
    countryCode: typeof parsed.country === 'string' ? parsed.country.toUpperCase() : '',
    org: typeof parsed.org === 'string' ? parsed.org : '',
    source: 'ipinfo.io',
  }
}

export function parseCloudflareTrace(body) {
  const map = {}
  for (const line of String(body || '').split('\n')) {
    const eq = line.indexOf('=')
    if (eq > 0) map[line.slice(0, eq).trim()] = line.slice(eq + 1).trim()
  }
  if (!map.ip) return null
  return {
    ip: map.ip,
    city: '',
    region: '',
    countryCode: map.loc && map.loc !== 'XX' ? map.loc.toUpperCase() : '',
    org: '',
    source: 'cloudflare',
  }
}

function httpsGetViaBridge(bridgeUrlStr, { host, port = 443, path, accept = '*/*' }, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const bridge = bridgeUrlStr ? new URL(bridgeUrlStr) : null
    let settled = false
    const done = (err, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(value)
    }

    const timer = setTimeout(() => {
      done(new Error(`Request to ${host}${path} timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    const runTlsGet = (socket) => {
      const tlsSock = tls.connect({ socket, servername: host }, () => {
        const reqLines = [
          `GET ${path} HTTP/1.1`,
          `Host: ${host}`,
          `Accept: ${accept}`,
          'User-Agent: dsh-urnetwork-proxy/0.2.0',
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
        if (sep === -1) return done(new Error(`Malformed HTTP response from ${host}`))
        const head = raw.slice(0, sep)
        const body = raw.slice(sep + 4).trim()
        const statusMatch = /^HTTP\/\d+\.\d+\s+(\d+)/.exec(head)
        const statusCode = statusMatch ? Number(statusMatch[1]) : 0
        if (statusCode < 200 || statusCode >= 300) {
          return done(new Error(`${host} returned HTTP ${statusCode}`))
        }
        done(null, body)
      })
      tlsSock.on('error', (err) => done(err))
    }

    if (!bridge) {
      const direct = net.connect({ host, port }, () => runTlsGet(direct))
      direct.on('error', (err) => done(err))
      return
    }

    const sock = net.connect({
      host: bridge.hostname,
      port: Number(bridge.port) || 80,
    }, () => {
      sock.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`)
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

/**
 * Probes exit IP + country/city explicitly through the local HTTP proxy bridge.
 * Primary: https://ipinfo.io/json (IP + city + country + org)
 * Fallback: https://www.cloudflare.com/cdn-cgi/trace (IP + country, no rate limit)
 */
export async function probeExitIpViaBridge(bridgeUrlStr, timeoutMs = 12_000) {
  const startedAt = Date.now()
  try {
    const body = await httpsGetViaBridge(
      bridgeUrlStr,
      { host: 'ipinfo.io', path: '/json', accept: 'application/json' },
      timeoutMs,
    )
    const info = parseIpInfoJson(body)
    if (info) return { ...info, latencyMs: Date.now() - startedAt }
  } catch (primaryErr) {
    // If the local bridge itself failed closed (502), surface immediately.
    if (/Proxy bridge returned HTTP 502/i.test(String(primaryErr?.message || ''))) {
      throw primaryErr
    }
  }

  const cfStarted = Date.now()
  const traceBody = await httpsGetViaBridge(
    bridgeUrlStr,
    { host: 'www.cloudflare.com', path: '/cdn-cgi/trace', accept: 'text/plain' },
    timeoutMs,
  )
  const cfInfo = parseCloudflareTrace(traceBody)
  if (!cfInfo) throw new Error('Could not determine exit IP from ipinfo.io or Cloudflare trace')
  return { ...cfInfo, latencyMs: Date.now() - cfStarted }
}

/**
 * Parses JSON from https://my.ippure.com/v1/info.
 * @param {string} body
 */
export function parseIpPureJson(body) {
  try {
    const data = JSON.parse(body)
    if (!data || typeof data !== 'object' || typeof data.ip !== 'string' || !data.ip) return null
    const fraudScore = typeof data.fraudScore === 'number' && Number.isFinite(data.fraudScore)
      ? Math.max(0, Math.min(100, Math.round(data.fraudScore)))
      : null
    const isResidential = typeof data.isResidential === 'boolean' ? data.isResidential : null
    const isBroadcast = typeof data.isBroadcast === 'boolean' ? data.isBroadcast : null
    const asnPart = data.asn ? `AS${data.asn}` : ''
    const orgPart = typeof data.asOrganization === 'string' ? data.asOrganization.trim() : ''
    const org = [asnPart, orgPart].filter(Boolean).join(' ')
    return {
      ip: data.ip,
      country: typeof data.countryCode === 'string' ? data.countryCode.toUpperCase() : '',
      city: typeof data.city === 'string' ? data.city : '',
      region: typeof data.region === 'string' ? data.region : '',
      org,
      fraudScore,
      isResidential,
      isBroadcast,
      source: 'ippure',
    }
  } catch {
    return null
  }
}

/**
 * Classifies an exit IP into a purity tier (inspired by free-home-line's 4-tier gate):
 *  - pristine: residential & score <= 10
 *  - clean:    residential & score <= 20
 *  - usable:   residential & score <= 35
 *  - risky:    datacenter/hosting/proxy OR score > 35
 *  - unknown:  reputation measurement unavailable (never treated as clean)
 */
export function classifyIpPurity(info = {}) {
  const score = typeof info?.fraudScore === 'number' && Number.isFinite(info.fraudScore)
    ? Math.max(0, Math.min(100, Math.round(info.fraudScore)))
    : null
  const residential = typeof info?.isResidential === 'boolean' ? info.isResidential : null
  const datacenter = residential === false || info?.hosting === true || info?.proxy === true
  if (datacenter) {
    return { tier: 'risky', label: 'Datacenter', residential: false, datacenter: true, score }
  }
  if (score === null) {
    return { tier: 'unknown', label: 'Unknown', residential, datacenter: false, score: null }
  }
  if (score <= 10) return { tier: 'pristine', label: 'Pristine', residential: residential !== false, datacenter: false, score }
  if (score <= 20) return { tier: 'clean', label: 'Clean', residential: residential !== false, datacenter: false, score }
  if (score <= 35) return { tier: 'usable', label: 'Usable', residential: residential !== false, datacenter: false, score }
  return { tier: 'risky', label: 'Risky', residential, datacenter: false, score }
}

/**
 * Strict gate check: unknown/unreachable measurements never silently pass.
 */
export function meetsPurityGate(info, options = {}) {
  const maxScore = typeof options.maxScore === 'number' && Number.isFinite(options.maxScore)
    ? Math.max(0, Math.min(100, options.maxScore))
    : 20
  const requireResidential = options.requireResidential !== false
  const purity = info?.purity || classifyIpPurity(info)
  if (purity.datacenter) return false
  if (requireResidential && purity.residential !== true) return false
  if (purity.score === null) return false
  return purity.score <= maxScore
}

/**
 * Probes exit IP + residential purity reputation through the local HTTP proxy bridge.
 * Primary: https://my.ippure.com/v1/info (single fast JSON call with fraudScore + isResidential).
 * Fallback: probeExitIpViaBridge (ipinfo.io / Cloudflare trace) with `tier: 'unknown'`.
 */
export async function probeExitReputationViaBridge(bridgeUrlStr, timeoutMs = 12_000) {
  const startedAt = Date.now()
  try {
    const body = await httpsGetViaBridge(
      bridgeUrlStr,
      { host: 'my.ippure.com', path: '/v1/info', accept: 'application/json' },
      timeoutMs,
    )
    const parsed = parseIpPureJson(body)
    if (parsed) {
      const purity = classifyIpPurity(parsed)
      return {
        ...parsed,
        purity,
        latencyMs: Date.now() - startedAt,
      }
    }
  } catch (err) {
    if (/Proxy bridge returned HTTP 502/i.test(String(err?.message || ''))) {
      throw err
    }
  }
  const basic = await probeExitIpViaBridge(bridgeUrlStr, timeoutMs)
  return {
    ...basic,
    fraudScore: null,
    isResidential: null,
    purity: classifyIpPurity({}),
  }
}

function directHttpsGet(host, path, { accept = 'application/json', timeoutMs = 6_000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: host,
      port: 443,
      path,
      method: 'GET',
      headers: {
        Host: host,
        Accept: accept,
        'User-Agent': 'dsh-urnetwork-proxy/0.1.0',
        Connection: 'close',
      },
      timeout: timeoutMs,
    }, (res) => {
      const chunks = []
      let total = 0
      res.on('data', (chunk) => {
        total += chunk.length
        if (total <= 256 * 1024) chunks.push(chunk)
      })
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8').trim()
        const code = res.statusCode || 0
        if (code < 200 || code >= 300) {
          return reject(new Error(`${host} returned HTTP ${code}`))
        }
        resolve(body)
      })
    })
    req.on('timeout', () => req.destroy(new Error(`${host} direct probe timed out after ${timeoutMs}ms`)))
    req.on('error', reject)
    req.end()
  })
}

/**
 * Verifies the measurement oracle directly (bypassing the local proxy bridge)
 * before burning proxy-create quota on failed or unscored Clean IP probes.
 */
export async function probeMeasurementOracleDirect(timeoutMs = 6_000, checkEgress = true) {
  let ippureErr = ''
  try {
    const body = await directHttpsGet('my.ippure.com', '/v1/info', { accept: 'application/json', timeoutMs })
    if (parseIpPureJson(body)) {
      return { ippureOk: true, egressOk: true, error: '' }
    }
    ippureErr = 'IPPure returned invalid JSON'
  } catch (err) {
    ippureErr = String(err?.message || err)
  }

  if (!checkEgress) {
    return { ippureOk: false, egressOk: null, error: ippureErr }
  }

  let egressErr = ''
  try {
    const trace = await directHttpsGet('www.cloudflare.com', '/cdn-cgi/trace', { accept: 'text/plain', timeoutMs })
    if (parseCloudflareTrace(trace)) {
      return { ippureOk: false, egressOk: true, error: ippureErr }
    }
    egressErr = 'Cloudflare trace returned invalid response'
  } catch (err) {
    egressErr = String(err?.message || err)
  }

  return {
    ippureOk: false,
    egressOk: false,
    error: [ippureErr, egressErr].filter(Boolean).join('; '),
  }
}

/**
 * Three-stage quota-saving Clean IP screener with measurement-path health gate:
 *   Stage 1 (check_current, 0 quota): probe existing live proxy first.
 *   Stage 2 (reprobe_existing, 0 quota): re-probe over up to 2 fresh TCP/CONNECT
 *     tunnels on the same proxy; exit early if exit stays sticky on the same IP.
 *   Stage 3 (new_proxy): provision fresh proxy exits only when needed and oracle is up.
 */
export async function runSmartCleanScreen({
  maxScore = 20,
  attemptsLimit = 3,
  requireResidential = true,
  canProbeCurrent = false,
  reuseProbes = 2,
  ensureCurrentEnabled = async () => null,
  probeReputation,
  probeOracleDirect = probeMeasurementOracleDirect,
  provisionFreshExit,
  hasActiveClient = () => false,
}) {
  const attempts = []
  let lastBridgeInfo = null
  let lastRep = null
  let passed = false
  let rateLimited = false
  let rateLimitError = ''
  let measurementDown = false
  let measurementError = ''
  let provisionsUsed = 0

  const probeOnce = async (actionName) => {
    let rep = null
    let probeErr = ''
    try {
      rep = await probeReputation()
    } catch (err) {
      probeErr = String(err?.message || err)
    }
    const okGate = rep !== null && meetsPurityGate(rep, { maxScore, requireResidential })
    attempts.push({
      attempt: attempts.length + 1,
      action: actionName,
      ip: rep?.ip || null,
      country: rep?.country || '',
      city: rep?.city || '',
      org: rep?.org || '',
      score: rep?.purity?.score ?? null,
      tier: rep?.purity?.tier || (probeErr ? 'error' : 'unknown'),
      residential: rep?.purity?.residential ?? null,
      latencyMs: rep?.latencyMs ?? null,
      passed: okGate,
      error: probeErr || undefined,
    })
    return { rep, okGate, probeErr }
  }

  const isMeasurementFailure = (rep, probeErr) => Boolean(probeErr) || Boolean(rep && rep?.purity?.tier === 'unknown')

  const checkOracleDown = async (rep, probeErr) => {
    if (rep && !probeErr && rep?.purity?.tier === 'unknown') {
      const oracle = await probeOracleDirect(6_000, false)
      if (!oracle?.ippureOk) {
        return {
          down: true,
          reason: `Measurement oracle (IPPure) is unreachable (${oracle?.error || 'no score'}); kept active proxy without rotating.`,
        }
      }
      return { down: false, reason: '' }
    }
    if (probeErr) {
      const oracle = await probeOracleDirect(6_000, true)
      if (!oracle?.ippureOk && !oracle?.egressOk) {
        return {
          down: true,
          reason: `Measurement path is unreachable directly (IPPure & Cloudflare failed: ${oracle?.error || probeErr}); kept active proxy without rotating.`,
        }
      }
      return { down: false, reason: '' }
    }
    return { down: false, reason: '' }
  }

  if (canProbeCurrent) {
    lastBridgeInfo = await ensureCurrentEnabled()
    const { rep: rep0, okGate: ok0, probeErr: err0 } = await probeOnce('check_current')
    if (rep0) lastRep = rep0
    if (ok0) {
      passed = true
    } else {
      const oracleCheck = await checkOracleDown(rep0, err0)
      if (oracleCheck.down) {
        measurementDown = true
        measurementError = oracleCheck.reason
      } else if (rep0 && !err0 && reuseProbes > 0) {
        const firstIp = rep0.ip || null
        for (let r = 0; r < reuseProbes; r += 1) {
          const { rep: repR, okGate: okR, probeErr: errR } = await probeOnce('reprobe_existing')
          if (repR) lastRep = repR
          if (okR) {
            passed = true
            break
          }
          if (isMeasurementFailure(repR, errR)) {
            const oCheck = await checkOracleDown(repR, errR)
            if (oCheck.down) {
              measurementDown = true
              measurementError = oCheck.reason
            }
            break
          }
          if (firstIp && repR?.ip === firstIp) {
            break
          }
        }
      }
    }
  }

  if (!passed && !measurementDown) {
    let consecutiveMeasFailures = 0
    for (let i = 0; i < attemptsLimit; i += 1) {
      try {
        lastBridgeInfo = await provisionFreshExit()
      } catch (err) {
        if (err?.rateLimit) {
          rateLimited = true
          rateLimitError = String(err?.message || err)
          if (!attempts.length && !hasActiveClient()) throw err
          break
        }
        if (attempts.length && hasActiveClient()) {
          rateLimitError = String(err?.message || err)
          break
        }
        throw err
      }
      provisionsUsed += 1
      const { rep: repN, okGate: okN, probeErr: errN } = await probeOnce('new_proxy')
      if (repN) lastRep = repN
      if (okN) {
        passed = true
        break
      }
      if (isMeasurementFailure(repN, errN)) {
        consecutiveMeasFailures += 1
        const oCheck = await checkOracleDown(repN, errN)
        if (oCheck.down) {
          measurementDown = true
          measurementError = oCheck.reason
          break
        }
        if (consecutiveMeasFailures >= 2) {
          measurementDown = true
          measurementError = `Measurement probes failed on ${consecutiveMeasFailures} consecutive exits (${errN || 'unscored'}); stopped rotating to preserve quota.`
          break
        }
      } else {
        consecutiveMeasFailures = 0
      }
    }
  }

  return {
    attempts,
    lastBridgeInfo,
    lastRep,
    passed,
    rateLimited,
    rateLimitError,
    measurementDown,
    measurementError,
    provisionsUsed,
  }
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

export function apply(ctx) {
  let auth = { token: '', tokenType: '', networkName: '' }
  let state = {
    enabled: false,
    location: BEST_AVAILABLE_LOCATION,
    activeClient: null,
    favorites: [],
    recentLocations: [],
    autoHeal: false,
    autoHealMaxScore: 20,
    lastHeal: null,
    lastReputation: null,
    lastCleanRun: null,
  }
  let locationsCache = { fetchedAt: 0, items: [] }
  let balanceCache = { fetchedAt: 0, value: null }
  let createTimestamps = []
  let busy = Promise.resolve()
  let lockActive = false

  const recentCreateCount = () => {
    const cutoff = Date.now() - FREE_CREATE_WINDOW_MS
    createTimestamps = createTimestamps.filter((t) => t >= cutoff)
    return createTimestamps.length
  }

  const recordCreateAttempt = () => {
    const now = Date.now()
    const cutoff = now - FREE_CREATE_WINDOW_MS
    createTimestamps = createTimestamps.filter((t) => t >= cutoff)
    createTimestamps.push(now)
  }

  const withLock = (fn) => {
    const next = busy.then(async () => {
      lockActive = true
      try {
        return await fn()
      } finally {
        lockActive = false
      }
    })
    busy = next.then(() => {}, () => {})
    return next
  }

  async function loadAll() {
    auth = await readJsonSafe(AUTH_FILE, { token: '', tokenType: '', networkName: '' })
    const loaded = await readJsonSafe(STATE_FILE, null)
    if (loaded) {
      state = {
        enabled: Boolean(loaded.enabled),
        location: sanitizeLocation(loaded.location),
        activeClient: loaded.activeClient && typeof loaded.activeClient === 'object'
          ? loaded.activeClient
          : null,
        favorites: Array.isArray(loaded.favorites)
          ? loaded.favorites.map(sanitizeLocation).filter((l) => l.key !== 'best_available')
          : [],
        recentLocations: Array.isArray(loaded.recentLocations)
          ? loaded.recentLocations.map(sanitizeLocation).filter((l) => l.key !== 'best_available').slice(0, MAX_RECENT_LOCATIONS)
          : [],
        autoHeal: Boolean(loaded.autoHeal),
        autoHealMaxScore: typeof loaded.autoHealMaxScore === 'number' && Number.isFinite(loaded.autoHealMaxScore)
          ? Math.max(5, Math.min(50, Math.round(loaded.autoHealMaxScore)))
          : 20,
        lastHeal: loaded.lastHeal && typeof loaded.lastHeal === 'object' ? loaded.lastHeal : null,
        lastReputation: loaded.lastReputation && typeof loaded.lastReputation === 'object' ? loaded.lastReputation : null,
        lastCleanRun: loaded.lastCleanRun && typeof loaded.lastCleanRun === 'object' ? loaded.lastCleanRun : null,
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

  async function getBalance(forceRefresh = false) {
    if (!auth.token) return null
    if (!forceRefresh && balanceCache.fetchedAt && Date.now() - balanceCache.fetchedAt < BALANCE_CACHE_MS) {
      return balanceCache.value
    }
    const reading = await fetchSubscriptionBalance(auth.token)
    balanceCache = { fetchedAt: Date.now(), value: reading }
    return reading
  }

  function publicStatus(bridgeInfo, balance = balanceCache.value) {
    return {
      ok: true,
      authenticated: Boolean(auth.token),
      tokenType: auth.tokenType || '',
      networkName: auth.networkName || '',
      enabled: Boolean(state.enabled),
      location: state.location || BEST_AVAILABLE_LOCATION,
      favorites: state.favorites || [],
      recentLocations: state.recentLocations || [],
      autoHeal: Boolean(state.autoHeal),
      autoHealMaxScore: state.autoHealMaxScore ?? 20,
      lastHeal: state.lastHeal || null,
      lastReputation: state.lastReputation || null,
      lastCleanRun: state.lastCleanRun || null,
      balance: balance || null,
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
        stats: bridgeInfo?.stats || null,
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
      const url = new URL(req.url, 'http://127.0.0.1')
      const refreshBalance = url.searchParams.get('refresh') === '1'
      const [bridgeInfo, balance] = await Promise.all([
        bridgeControlRequest('/status', { method: 'GET' }),
        getBalance(refreshBalance),
      ])
      sendJson(res, 200, publicStatus(bridgeInfo, balance))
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

          const [bridgeInfo, balance] = await Promise.all([
            bridgeControlRequest('/status', { method: 'GET' }),
            getBalance(true),
          ])
          return { ...publicStatus(bridgeInfo, balance), locationsCount: locations.length }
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
    path: '/api/dsh-urnetwork-proxy/favorites',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        return sendJson(res, 405, { ok: false, error: 'method not allowed' })
      }
      if (!admit(req, res)) return
      await initPromise
      try {
        const body = await readJsonBody(req)
        const result = await withLock(async () => {
          state.favorites = toggleFavoriteLocation(state.favorites, body.location)
          await saveState()
          const bridgeInfo = await bridgeControlRequest('/status', { method: 'GET' })
          return publicStatus(bridgeInfo)
        })
        sendJson(res, 200, result)
      } catch (err) {
        sendJson(res, 400, { ok: false, error: String(err?.message || err) })
      }
    },
  })

  registerRoute({
    kind: 'exact',
    path: '/api/dsh-urnetwork-proxy/stats/reset',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        return sendJson(res, 405, { ok: false, error: 'method not allowed' })
      }
      if (!admit(req, res)) return
      await initPromise
      const resetRes = await bridgeControlRequest('/stats/reset', { method: 'POST', body: {} })
      const bridgeInfo = await bridgeControlRequest('/status', { method: 'GET' })
      sendJson(res, 200, { ...publicStatus(bridgeInfo), resetOk: Boolean(resetRes?.ok) })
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
            ? sanitizeLocation(body.location)
            : (state.location || BEST_AVAILABLE_LOCATION)

          const forceNew = Boolean(body.forceNew)
          const canReuse =
            !forceNew
            && sameLocation(state.location, targetLocation)
            && state.activeClient
            && !isClientExpired(state.activeClient)

          if (canReuse) {
            state.enabled = true
            state.recentLocations = pushRecentLocation(state.recentLocations, targetLocation)
            await saveState()
            const bridgeInfo = await pushStateToBridge()
            return publicStatus(bridgeInfo)
          }

          const bridgeInfo = await provisionFreshExit(targetLocation)
          const balance = await getBalance(true).catch(() => balanceCache.value)
          return publicStatus(bridgeInfo, balance)
        })
        sendJson(res, 200, result)
      } catch (err) {
        const code = err?.rateLimit ? 429 : (err?.status && [400, 401, 403, 404, 429].includes(err.status) ? err.status : 502)
        sendJson(res, code, { ok: false, error: String(err?.message || err) })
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
        const { bridgeInfo, status } = await withLock(async () => {
          // Keep activeClient cached so re-enabling does not consume Free create quota.
          state.enabled = false
          await saveState()
          const info = await pushStateToBridge()
          return { bridgeInfo: info, status: publicStatus(info) }
        })
        if (!bridgeInfo?.available || bridgeInfo?.ok === false) {
          return sendJson(res, 502, {
            ...status,
            ok: false,
            error: bridgeInfo?.error || 'Local proxy bridge did not confirm disconnect',
          })
        }
        sendJson(res, 200, status)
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
          state = {
            enabled: false,
            location: BEST_AVAILABLE_LOCATION,
            activeClient: null,
            favorites: [],
            recentLocations: [],
          }
          auth = { token: '', tokenType: '', networkName: '' }
          locationsCache = { fetchedAt: 0, items: [] }
          balanceCache = { fetchedAt: 0, value: null }
          createTimestamps = []
          const bridgeInfo = await pushStateToBridge()
          await rm(AUTH_FILE, { force: true })
          await rm(STATE_FILE, { force: true })
          if (oldToken && oldClientId) {
            void removeHostedClient(oldToken, oldClientId)
          }
          return publicStatus(bridgeInfo, null)
        })
        sendJson(res, 200, result)
      } catch (err) {
        sendJson(res, 500, { ok: false, error: String(err?.message || err) })
      }
    },
  })

  async function clearBrokenClient() {
    state = {
      ...state,
      activeClient: null,
      enabled: false,
    }
    await saveState()
    await pushStateToBridge()
  }

  async function provisionFreshExit(targetLocation) {
    const previousClient = state.activeClient
    let nextClient
    let releasedPrevious = false
    const isPro = Boolean(balanceCache?.value?.pro)
    const hasLivePrevious = Boolean(previousClient?.clientId && !isClientExpired(previousClient))

    // Protect a live working proxy on Free plan before deleting it when approaching
    // URnetwork's 5 new proxies / minute hard rate limit.
    if (!isPro && hasLivePrevious && recentCreateCount() >= FREE_CREATE_SOFT_LIMIT) {
      const err = new Error(
        'Approaching URnetwork Free plan rate limit (5 new proxies/min); '
        + 'kept your current active proxy. Wait ~60s and try again.',
      )
      err.status = 429
      err.rateLimit = true
      throw err
    }

    // URnetwork counts refused create attempts against the Free plan's 5/min quota.
    // On Free (1 active proxy cap), release the previous client first (1 create/rotation).
    if (!isPro && previousClient?.clientId) {
      await removeHostedClient(auth.token, previousClient.clientId)
      releasedPrevious = true
    }

    try {
      recordCreateAttempt()
      nextClient = await provisionHostedProxy(auth.token, targetLocation)
    } catch (err) {
      if (err?.rateLimit) {
        if (releasedPrevious) await clearBrokenClient()
        throw err
      }
      if (err?.clientLimit) {
        try {
          if (!releasedPrevious && previousClient?.clientId) {
            await removeHostedClient(auth.token, previousClient.clientId)
            releasedPrevious = true
            recordCreateAttempt()
            nextClient = await provisionHostedProxy(auth.token, targetLocation)
          } else {
            const active = await listActiveProxies(auth.token)
            const orphaned = active.filter((c) => c.description === 'dsh-urnetwork-proxy')
            if (orphaned.length > 0) {
              for (const item of orphaned) {
                await removeHostedClient(auth.token, item.clientId)
              }
              recordCreateAttempt()
              nextClient = await provisionHostedProxy(auth.token, targetLocation)
            } else if (releasedPrevious) {
              await new Promise((r) => setTimeout(r, 500))
              recordCreateAttempt()
              nextClient = await provisionHostedProxy(auth.token, targetLocation)
            } else {
              throw err
            }
          }
        } catch (retryErr) {
          if (releasedPrevious) await clearBrokenClient()
          throw retryErr
        }
      } else {
        if (releasedPrevious) await clearBrokenClient()
        throw err
      }
    }

    state = {
      ...state,
      enabled: true,
      location: targetLocation,
      activeClient: nextClient,
      recentLocations: pushRecentLocation(state.recentLocations, targetLocation),
    }
    await saveState()
    const bridgeInfo = await pushStateToBridge()

    if (!releasedPrevious && previousClient?.clientId && previousClient.clientId !== nextClient.clientId) {
      void removeHostedClient(auth.token, previousClient.clientId)
    }
    return bridgeInfo
  }

  async function cleanRotateLocked(targetLocation, options = {}) {
    const maxScore = typeof options.maxScore === 'number' && Number.isFinite(options.maxScore)
      ? Math.max(5, Math.min(50, Math.round(options.maxScore)))
      : (state.autoHealMaxScore ?? 20)
    const isPro = Boolean(balanceCache?.value?.pro)
    const maxCap = isPro ? 10 : 4
    const defaultAttempts = isPro ? 6 : 3
    const attemptsLimit = typeof options.maxAttempts === 'number' && Number.isFinite(options.maxAttempts)
      ? Math.max(1, Math.min(maxCap, Math.round(options.maxAttempts)))
      : defaultAttempts
    const requireResidential = options.requireResidential !== false
    const skipCurrent = Boolean(options.skipCurrent)
    const reuseProbes = typeof options.reuseProbes === 'number' && Number.isFinite(options.reuseProbes)
      ? Math.max(0, Math.min(3, Math.round(options.reuseProbes)))
      : 2
    const bridgeUrl = (process.env.DSH_URNETWORK_BRIDGE_URL || process.env.HTTPS_PROXY || '').trim() || null

    const canProbeCurrent =
      !skipCurrent
      && sameLocation(state.location, targetLocation)
      && Boolean(state.activeClient)
      && !isClientExpired(state.activeClient)

    const screened = await runSmartCleanScreen({
      maxScore,
      attemptsLimit,
      requireResidential,
      canProbeCurrent,
      reuseProbes,
      ensureCurrentEnabled: async () => {
        if (!state.enabled) {
          state.enabled = true
          await saveState()
          return pushStateToBridge()
        }
        return bridgeControlRequest('/status', { method: 'GET' })
      },
      probeReputation: () => probeExitReputationViaBridge(bridgeUrl, 10_000),
      provisionFreshExit: () => provisionFreshExit(targetLocation),
      hasActiveClient: () => Boolean(state.activeClient),
    })

    const lastBridgeInfo = screened.lastBridgeInfo || await bridgeControlRequest('/status', { method: 'GET' })

    state.lastCleanRun = {
      at: new Date().toISOString(),
      location: targetLocation.name || targetLocation.key,
      maxScore,
      passed: screened.passed,
      rateLimited: screened.rateLimited,
      measurementDown: screened.measurementDown,
      provisionsUsed: screened.provisionsUsed,
      attempts: screened.attempts,
    }
    if (screened.lastRep) {
      state.lastReputation = { ...screened.lastRep, checkedAt: new Date().toISOString() }
    }
    await saveState()
    const balance = await getBalance(true).catch(() => balanceCache.value)
    const resObj = {
      ok: true,
      passed: screened.passed,
      rateLimited: screened.rateLimited,
      measurementDown: screened.measurementDown,
      provisionsUsed: screened.provisionsUsed,
      maxScore,
      requireResidential,
      attempts: screened.attempts,
      exitIp: screened.lastRep,
      status: publicStatus(lastBridgeInfo, balance),
    }
    if (screened.rateLimitError) resObj.rateLimitError = screened.rateLimitError
    if (screened.measurementError) resObj.measurementError = screened.measurementError
    return resObj
  }

  registerRoute({
    kind: 'exact',
    path: '/api/dsh-urnetwork-proxy/clean-rotate',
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
        const targetLocation = body.location && typeof body.location === 'object'
          ? sanitizeLocation(body.location)
          : (state.location || BEST_AVAILABLE_LOCATION)
        const result = await withLock(() => cleanRotateLocked(targetLocation, body))
        sendJson(res, 200, result)
      } catch (err) {
        const code = err?.rateLimit ? 429 : (err?.status && [400, 401, 403, 404, 429].includes(err.status) ? err.status : 502)
        sendJson(res, code, { ok: false, error: String(err?.message || err) })
      }
    },
  })

  registerRoute({
    kind: 'exact',
    path: '/api/dsh-urnetwork-proxy/auto-heal',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        return sendJson(res, 405, { ok: false, error: 'method not allowed' })
      }
      if (!admit(req, res)) return
      await initPromise
      try {
        const body = await readJsonBody(req)
        const status = await withLock(async () => {
          state.autoHeal = Boolean(body.enabled)
          if (typeof body.maxScore === 'number' && Number.isFinite(body.maxScore)) {
            state.autoHealMaxScore = Math.max(5, Math.min(50, Math.round(body.maxScore)))
          }
          await saveState()
          const bridgeInfo = await bridgeControlRequest('/status', { method: 'GET' })
          return publicStatus(bridgeInfo)
        })
        sendJson(res, 200, status)
      } catch (err) {
        sendJson(res, 400, { ok: false, error: String(err?.message || err) })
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
        const info = await probeExitReputationViaBridge(bridgeUrl || null)
        state.lastReputation = { ...info, checkedAt: new Date().toISOString() }
        void saveState().catch(() => {})
        sendJson(res, 200, { ok: true, ...info })
      } catch (err) {
        sendJson(res, 502, { ok: false, error: String(err?.message || err) })
      }
    },
  })

  // Background two-strike health patrol: detects dead volunteer residential exits
  // and automatically rotates to a fresh clean exit when `state.autoHeal` is enabled.
  const AUTO_HEAL_INTERVAL_MS = 5 * 60_000
  let healRunning = false
  const runHealthPatrol = async () => {
    if (healRunning || lockActive || !state.enabled || !state.autoHeal || !auth.token) return
    const bridgeUrl = (process.env.DSH_URNETWORK_BRIDGE_URL || process.env.HTTPS_PROXY || '').trim()
    if (!bridgeUrl) return
    healRunning = true
    try {
      const probeOnce = () => httpsGetViaBridge(
        bridgeUrl,
        { host: 'www.cloudflare.com', path: '/cdn-cgi/trace', accept: 'text/plain' },
        8_000,
      )
      try {
        await probeOnce()
        return
      } catch {
        // Two-strike rule: wait 6s and confirm before rotating so a transient blip never triggers a swap.
        await new Promise((r) => setTimeout(r, 6_000))
        if (!state.enabled || !state.autoHeal || lockActive) return
        try {
          await probeOnce()
          return
        } catch (secondErr) {
          const reason = String(secondErr?.message || secondErr)
          ctx.logger?.warn?.(`[dsh-urnetwork-proxy] auto-heal triggered after 2 failed probes: ${reason}`)
          const outcome = await withLock(() => cleanRotateLocked(
            state.location || BEST_AVAILABLE_LOCATION,
            { maxScore: state.autoHealMaxScore ?? 20, maxAttempts: 3, requireResidential: true, skipCurrent: true },
          ))
          state.lastHeal = {
            at: new Date().toISOString(),
            reason,
            ok: true,
            passed: outcome.passed,
            ip: outcome.exitIp?.ip || null,
            tier: outcome.exitIp?.purity?.tier || 'unknown',
          }
          await saveState()
        }
      }
    } catch (err) {
      ctx.logger?.warn?.(`[dsh-urnetwork-proxy] auto-heal failed: ${String(err?.message || err)}`)
    } finally {
      healRunning = false
    }
  }

  const patrolTimer = setInterval(() => { void runHealthPatrol() }, AUTO_HEAL_INTERVAL_MS)
  if (typeof patrolTimer.unref === 'function') patrolTimer.unref()
  disposers.push(() => clearInterval(patrolTimer))
}
