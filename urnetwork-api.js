import https from 'node:https'
import http from 'node:http'

export const DEFAULT_API_BASE = 'https://api.bringyour.com'
const DEFAULT_TIMEOUT_MS = 20_000

/**
 * Direct HTTPS JSON request to URnetwork API.
 * Uses node:https directly (never global fetch/undici) so control-plane calls
 * never loop through the local HTTP_PROXY bridge.
 */
export function apiRequest(path, { method = 'GET', token = null, body = null, apiBase = DEFAULT_API_BASE, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, apiBase)
    const transport = url.protocol === 'http:' ? http : https
    const payload = body !== null && body !== undefined ? JSON.stringify(body) : null
    const headers = {
      Accept: 'application/json',
      'User-Agent': 'dsh-urnetwork-proxy/0.1.0',
    }
    if (token) headers.Authorization = `Bearer ${token}`
    if (payload !== null) {
      headers['Content-Type'] = 'application/json'
      headers['Content-Length'] = Buffer.byteLength(payload)
    }

    const req = transport.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || (url.protocol === 'http:' ? 80 : 443),
      path: `${url.pathname}${url.search}`,
      method,
      headers,
      timeout: timeoutMs,
    }, (res) => {
      const chunks = []
      let total = 0
      const MAX_BYTES = 4 * 1024 * 1024
      res.on('data', (chunk) => {
        total += chunk.length
        if (total <= MAX_BYTES) chunks.push(chunk)
      })
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        let data = null
        try {
          data = raw ? JSON.parse(raw) : {}
        } catch {
          data = { raw }
        }
        resolve({ status: res.statusCode || 0, data })
      })
    })

    req.on('timeout', () => {
      req.destroy(new Error(`URnetwork API timeout after ${timeoutMs}ms`))
    })
    req.on('error', reject)
    if (payload !== null) req.write(payload)
    req.end()
  })
}

export function extractErrorMessage(data, fallback = 'URnetwork API error') {
  if (!data || typeof data !== 'object') return fallback
  if (typeof data.error === 'string' && data.error.trim()) return data.error.trim()
  if (data.error && typeof data.error === 'object' && typeof data.error.message === 'string' && data.error.message.trim()) {
    return data.error.message.trim()
  }
  if (typeof data.message === 'string' && data.message.trim()) return data.message.trim()
  return fallback
}

export async function loginWithAuthCode(authCode, opts = {}) {
  const code = String(authCode || '').trim()
  if (!code) throw new Error('Auth code is required')
  const { status, data } = await apiRequest('/auth/code-login', {
    method: 'POST',
    body: { auth_code: code },
    ...opts,
  })
  if (status < 200 || status >= 300 || !data?.by_jwt) {
    throw new Error(extractErrorMessage(data, `Auth code login failed (HTTP ${status})`))
  }
  return {
    jwt: data.by_jwt,
    networkName: typeof data.network_name === 'string' ? data.network_name : '',
  }
}

/**
 * Best-effort upgrade from a session JWT to a persistent urn_... API key.
 * Returns null if the endpoint is unavailable or declined on the account.
 */
export async function tryCreateApiKey(jwt, opts = {}) {
  try {
    const { status, data } = await apiRequest('/account/api-key', {
      method: 'POST',
      token: jwt,
      body: { name: 'dsh-urnetwork-proxy' },
      ...opts,
    })
    const key = data?.api_key || data?.key || data?.token
    if (status >= 200 && status < 300 && typeof key === 'string' && key.trim()) {
      return key.trim()
    }
  } catch {
    // Fall back to JWT
  }
  return null
}

export async function fetchProviderLocations(token, opts = {}) {
  const { status, data } = await apiRequest('/network/provider-locations', {
    method: 'GET',
    token,
    ...opts,
  })
  if (status < 200 || status >= 300) {
    throw new Error(extractErrorMessage(data, `Failed to fetch locations (HTTP ${status})`))
  }
  return normalizeLocations(data)
}

export function normalizeLocations(raw) {
  const items = []
  const seen = new Set()

  const addItem = (item) => {
    if (!item || !item.key || seen.has(item.key)) return
    seen.add(item.key)
    items.push(item)
  }

  for (const g of Array.isArray(raw?.groups) ? raw.groups : []) {
    if (!g?.location_group_id || !g?.name) continue
    addItem({
      key: `group:${g.location_group_id}`,
      kind: 'group',
      id: g.location_group_id,
      name: String(g.name),
      countryCode: '',
      type: 'group',
      providerCount: Number(g.provider_count) || 0,
      promoted: Boolean(g.promoted),
    })
  }

  for (const loc of Array.isArray(raw?.locations) ? raw.locations : []) {
    if (!loc?.location_id || !loc?.name) continue
    const type = String(loc.location_type || 'location').toLowerCase()
    const countryCode = typeof loc.country_code === 'string' ? loc.country_code.toUpperCase() : ''
    addItem({
      key: `location:${loc.location_id}`,
      kind: 'location',
      id: loc.location_id,
      name: String(loc.name),
      countryCode,
      type,
      providerCount: Number(loc.provider_count) || 0,
      promoted: false,
    })
  }

  items.sort((a, b) => {
    const rank = (x) => (x.type === 'country' ? 0 : x.type === 'group' ? 1 : 2)
    const dr = rank(a) - rank(b)
    if (dr !== 0) return dr
    if (b.providerCount !== a.providerCount) return b.providerCount - a.providerCount
    return a.name.localeCompare(b.name)
  })

  return items
}

export function buildLocationConfig(location) {
  if (!location || location.kind === 'best_available') {
    return {
      connect_location_id: { best_available: true },
      stable: true,
      strong_privacy: true,
    }
  }
  if (location.kind === 'group' && location.id) {
    return {
      connect_location_id: { location_group_id: location.id },
      stable: true,
      strong_privacy: true,
    }
  }
  if (location.kind === 'location' && location.id) {
    return {
      connect_location_id: { location_id: location.id },
      stable: true,
      strong_privacy: true,
    }
  }
  return {
    connect_location_id: { best_available: true },
    stable: true,
    strong_privacy: true,
  }
}

export async function provisionHostedProxy(token, location, opts = {}) {
  const { status, data } = await apiRequest('/network/auth-client', {
    method: 'POST',
    token,
    body: {
      description: 'dsh-urnetwork-proxy',
      device_spec: 'linux',
      proxy_config: {
        lock_caller_ip: false,
        lock_ip_list: [],
        enable_socks: false,
        enable_http: true,
        http_require_auth: false,
        https_require_auth: false,
        enable_wg: false,
        initial_device_state: {
          location: buildLocationConfig(location),
        },
      },
    },
    ...opts,
  })

  const apiErr = data?.error
  const errMsg = extractErrorMessage(data, '')
  const errLow = errMsg.toLowerCase()
  const rateLimit =
    errLow.includes('a minute')
    || errLow.includes('per minute')
    || errLow.includes('new proxies')
    || errLow.includes('rate limit')
    || errLow.includes('try again in')
  const clientLimit = !rateLimit && (
    status === 402
    || Boolean(apiErr && typeof apiErr === 'object' && (apiErr.client_limit_exceeded || apiErr.upgrade_required))
    || /client[_ ]limit|active proxy|upgrade[_ ]required/i.test(errMsg)
  )

  if (status < 200 || status >= 300 || apiErr) {
    const err = new Error(extractErrorMessage(data, `Failed to provision proxy (HTTP ${status})`))
    err.status = status
    err.clientLimit = clientLimit
    err.rateLimit = rateLimit
    throw err
  }

  const pr = data?.proxy_config_result
  if (!pr || typeof pr !== 'object') {
    throw new Error('URnetwork returned an incomplete proxy configuration')
  }

  const httpsUrl = typeof pr.https_proxy_url === 'string' ? pr.https_proxy_url.trim() : ''
  let scheme = ''
  let host = ''
  let port = 0
  let proxyHost = ''
  if (pr.proxy_host && pr.https_proxy_port && pr.auth_token) {
    scheme = 'https'
    host = `${pr.auth_token}.${pr.proxy_host}`
    port = Number(pr.https_proxy_port)
    proxyHost = String(pr.proxy_host)
  } else if (httpsUrl.toLowerCase().startsWith('https://')) {
    const parsedUrl = new URL(httpsUrl)
    scheme = 'https'
    host = parsedUrl.hostname
    port = Number(parsedUrl.port || 443)
    proxyHost = String(pr.proxy_host || host)
  } else if (pr.proxy_host && pr.http_proxy_port) {
    scheme = 'http'
    host = String(pr.proxy_host)
    port = Number(pr.http_proxy_port)
    proxyHost = String(pr.proxy_host)
  }
  if (!host || !port) {
    throw new Error('URnetwork returned an incomplete proxy configuration')
  }

  return {
    clientId: data.client_id || pr.instance_id || '',
    scheme,
    host,
    port,
    proxyHost,
    expirationTime: pr.expiration_time || null,
    keepaliveSeconds: Number(pr.keepalive_seconds) || 0,
  }
}

export async function removeHostedClient(token, clientId, opts = {}) {
  if (!token || !clientId) return false
  try {
    const { status } = await apiRequest('/network/remove-client', {
      method: 'POST',
      token,
      body: { client_id: clientId },
      ...opts,
    })
    return status >= 200 && status < 300
  } catch {
    return false
  }
}

export async function listActiveProxies(token, opts = {}) {
  if (!token) return []
  try {
    const { status, data } = await apiRequest('/network/proxies', {
      method: 'GET',
      token,
      ...opts,
    })
    if (status < 200 || status >= 300 || !data || typeof data !== 'object') return []
    const rawList = Array.isArray(data.clients)
      ? data.clients
      : (Array.isArray(data.proxy_clients)
          ? data.proxy_clients
          : (Array.isArray(data.proxies) ? data.proxies : []))
    return rawList
      .map((c) => {
        const inner = c?.proxy_client && typeof c.proxy_client === 'object' ? c.proxy_client : c
        return {
          clientId: typeof inner?.client_id === 'string'
            ? inner.client_id
            : (typeof c?.client_id === 'string' ? c.client_id : ''),
          description: typeof inner?.description === 'string'
            ? inner.description
            : (typeof c?.description === 'string' ? c.description : ''),
        }
      })
      .filter((c) => c.clientId)
  } catch {
    return []
  }
}

export async function fetchSubscriptionBalance(token, opts = {}) {
  if (!token) return null
  try {
    const { status, data } = await apiRequest('/subscription/balance', {
      method: 'GET',
      token,
      ...opts,
    })
    if (status < 200 || status >= 300 || !data || typeof data !== 'object') return null
    const balanceBytes = Number(data.balance_byte_count)
    if (!Number.isFinite(balanceBytes)) return null
    const pro =
      (Array.isArray(data.active_transfer_balances) && data.active_transfer_balances.some((b) => b?.pro === true))
      || (typeof data.current_subscription?.plan === 'string' && data.current_subscription.plan.toLowerCase() === 'supporter')
    return { balanceBytes, pro }
  } catch {
    return null
  }
}
