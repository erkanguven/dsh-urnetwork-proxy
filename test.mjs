import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import {
  buildLocationConfig,
  fetchProviderLocations,
  fetchSubscriptionBalance,
  listActiveProxies,
  loginWithAuthCode,
  normalizeLocations,
  provisionHostedProxy,
  removeHostedClient,
} from './urnetwork-api.js'
import {
  classifyIpPurity,
  isClientExpired,
  meetsPurityGate,
  parseCloudflareTrace,
  parseIpInfoJson,
  parseIpPureJson,
  pushRecentLocation,
  runSmartCleanScreen,
  toggleFavoriteLocation,
} from './index.js'

test('parseIpInfoJson and parseCloudflareTrace parse country and city cleanly', () => {
  const ipinfo = parseIpInfoJson(JSON.stringify({
    ip: '173.255.209.53',
    city: 'Newark',
    region: 'New Jersey',
    country: 'us',
    org: 'AS63949 Akamai Connected Cloud',
  }))
  assert.equal(ipinfo.ip, '173.255.209.53')
  assert.equal(ipinfo.city, 'Newark')
  assert.equal(ipinfo.countryCode, 'US')
  assert.equal(ipinfo.org, 'AS63949 Akamai Connected Cloud')

  const cf = parseCloudflareTrace('fl=12f\nip=194.163.145.56\nloc=fr\ntls=TLSv1.3\n')
  assert.equal(cf.ip, '194.163.145.56')
  assert.equal(cf.countryCode, 'FR')
})

test('pushRecentLocation deduplicates and caps list length', () => {
  const tr = { key: 'location:tr', kind: 'location', id: 'tr', name: 'Türkiye', countryCode: 'TR' }
  const fr = { key: 'location:fr', kind: 'location', id: 'fr', name: 'France', countryCode: 'FR' }
  const de = { key: 'location:de', kind: 'location', id: 'de', name: 'Germany', countryCode: 'DE' }
  let list = pushRecentLocation([], tr, 2)
  list = pushRecentLocation(list, fr, 2)
  list = pushRecentLocation(list, de, 2)
  assert.deepEqual(list.map((x) => x.key), ['location:de', 'location:fr'])
  list = pushRecentLocation(list, fr, 2)
  assert.deepEqual(list.map((x) => x.key), ['location:fr', 'location:de'])
})

test('toggleFavoriteLocation adds and removes locations cleanly', () => {
  const tr = { key: 'location:tr', kind: 'location', id: 'tr', name: 'Türkiye', countryCode: 'TR' }
  let favs = toggleFavoriteLocation([], tr)
  assert.equal(favs.length, 1)
  assert.equal(favs[0].key, 'location:tr')
  favs = toggleFavoriteLocation(favs, tr)
  assert.equal(favs.length, 0)
})

test('normalizeLocations sorts countries before groups and cities by provider count', () => {
  const items = normalizeLocations({
    groups: [
      { location_group_id: 'g1', name: 'Europe', provider_count: 500, promoted: true },
    ],
    locations: [
      { location_id: 'c1', name: 'Berlin', location_type: 'city', country_code: 'de', provider_count: 200 },
      { location_id: 'co1', name: 'Germany', location_type: 'country', country_code: 'de', provider_count: 300 },
      { location_id: 'co2', name: 'United States', location_type: 'country', country_code: 'us', provider_count: 900 },
    ],
  })
  assert.equal(items.length, 4)
  assert.equal(items[0].name, 'United States')
  assert.equal(items[0].countryCode, 'US')
  assert.equal(items[1].name, 'Germany')
  assert.equal(items[2].name, 'Europe')
  assert.equal(items[3].name, 'Berlin')
})

test('buildLocationConfig handles best_available, location, and group', () => {
  assert.deepEqual(buildLocationConfig(null).connect_location_id, { best_available: true })
  assert.deepEqual(
    buildLocationConfig({ kind: 'location', id: 'loc-1' }).connect_location_id,
    { location_id: 'loc-1' },
  )
  assert.deepEqual(
    buildLocationConfig({ kind: 'group', id: 'grp-1' }).connect_location_id,
    { location_group_id: 'grp-1' },
  )
})

test('isClientExpired checks expirationTime with skew', () => {
  assert.equal(isClientExpired(null), true)
  assert.equal(isClientExpired({ host: 'a.b', port: 443, expirationTime: new Date(Date.now() + 600_000).toISOString() }), false)
  assert.equal(isClientExpired({ host: 'a.b', port: 443, expirationTime: new Date(Date.now() + 30_000).toISOString() }), true)
})

test('URnetwork API client calls login, locations, balance, provision (SNI host), and remove', async () => {
  const seen = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body })
      res.setHeader('Content-Type', 'application/json')
      if (req.url === '/auth/code-login') {
        res.end(JSON.stringify({ by_jwt: 'jwt-test', network_name: 'erkan' }))
      } else if (req.url === '/network/provider-locations') {
        res.end(JSON.stringify({
          locations: [{ location_id: 'de-1', name: 'Germany', location_type: 'country', country_code: 'DE', provider_count: 120 }],
        }))
      } else if (req.url === '/subscription/balance') {
        res.end(JSON.stringify({
          balance_byte_count: 32212254720,
          current_subscription: { plan: 'free' },
        }))
      } else if (req.url === '/network/auth-client') {
        res.end(JSON.stringify({
          client_id: 'cid-1',
          proxy_config_result: {
            auth_token: 'tok123',
            proxy_host: 'proxy.ur.io',
            https_proxy_port: 443,
            expiration_time: new Date(Date.now() + 3_600_000).toISOString(),
          },
        }))
      } else if (req.url === '/network/remove-client') {
        res.end(JSON.stringify({}))
      } else {
        res.statusCode = 404
        res.end(JSON.stringify({ error: 'not found' }))
      }
    })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const apiBase = `http://127.0.0.1:${port}`

  try {
    const login = await loginWithAuthCode('CODE123', { apiBase })
    assert.equal(login.jwt, 'jwt-test')
    assert.equal(login.networkName, 'erkan')

    const locs = await fetchProviderLocations(login.jwt, { apiBase })
    assert.equal(locs.length, 1)
    assert.equal(locs[0].id, 'de-1')

    const bal = await fetchSubscriptionBalance(login.jwt, { apiBase })
    assert.equal(bal.balanceBytes, 32212254720)
    assert.equal(bal.pro, false)

    const client = await provisionHostedProxy(login.jwt, locs[0], { apiBase })
    assert.equal(client.clientId, 'cid-1')
    assert.equal(client.scheme, 'https')
    assert.equal(client.host, 'tok123.proxy.ur.io')
    assert.equal(client.port, 443)

    const removed = await removeHostedClient(login.jwt, 'cid-1', { apiBase })
    assert.equal(removed, true)
    assert.equal(seen.length, 5)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('parseIpPureJson parses IPPure v1 response cleanly', () => {
  const res = parseIpPureJson(JSON.stringify({
    ip: '85.105.12.34',
    fraudScore: 7,
    isResidential: true,
    isBroadcast: false,
    countryCode: 'tr',
    city: 'Istanbul',
    region: 'Istanbul',
    asn: 9121,
    asOrganization: 'Turk Telekom',
  }))
  assert.equal(res.ip, '85.105.12.34')
  assert.equal(res.fraudScore, 7)
  assert.equal(res.isResidential, true)
  assert.equal(res.country, 'TR')
  assert.equal(res.city, 'Istanbul')
  assert.equal(res.org, 'AS9121 Turk Telekom')
  assert.equal(parseIpPureJson('not-json'), null)
})

test('classifyIpPurity and meetsPurityGate enforce residential 4-tier thresholds', () => {
  const pristine = classifyIpPurity({ fraudScore: 6, isResidential: true })
  assert.equal(pristine.tier, 'pristine')
  assert.equal(meetsPurityGate({ purity: pristine }, { maxScore: 20 }), true)

  const clean = classifyIpPurity({ fraudScore: 18, isResidential: true })
  assert.equal(clean.tier, 'clean')
  assert.equal(meetsPurityGate({ purity: clean }, { maxScore: 20 }), true)
  assert.equal(meetsPurityGate({ purity: clean }, { maxScore: 10 }), false)

  const usable = classifyIpPurity({ fraudScore: 30, isResidential: true })
  assert.equal(usable.tier, 'usable')
  assert.equal(meetsPurityGate({ purity: usable }, { maxScore: 20 }), false)
  assert.equal(meetsPurityGate({ purity: usable }, { maxScore: 35 }), true)

  const dc = classifyIpPurity({ fraudScore: 5, isResidential: false })
  assert.equal(dc.tier, 'risky')
  assert.equal(dc.datacenter, true)
  assert.equal(meetsPurityGate({ purity: dc }, { maxScore: 50 }), false)

  // Unknown measurement must never silently pass the purity gate.
  const unknown = classifyIpPurity({})
  assert.equal(unknown.tier, 'unknown')
  assert.equal(meetsPurityGate({ purity: unknown }, { maxScore: 50 }), false)
})

test('provisionHostedProxy distinguishes 5/min rateLimit from active-proxy clientLimit and supports listActiveProxies schemas', async () => {
  let mode = 'rate'
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/network/auth-client') {
      if (mode === 'rate') {
        res.end(JSON.stringify({
          error: {
            client_limit_exceeded: true,
            upgrade_required: true,
            message: 'Your plan allows 5 new proxies a minute. Try again in a minute, or upgrade to UR Pro for more.',
          },
        }))
      } else if (mode === 'cap') {
        res.end(JSON.stringify({
          error: {
            client_limit_exceeded: true,
            upgrade_required: true,
            message: "Your plan's limit of 1 active proxy is reached. Remove proxies you no longer use.",
          },
        }))
      } else {
        res.end(JSON.stringify({
          client_id: 'cid-url',
          proxy_config_result: {
            https_proxy_url: 'https://tok99.proxy.ur.io:8443',
          },
        }))
      }
    } else if (req.url === '/network/proxies') {
      res.end(JSON.stringify({
        proxies: [
          { proxy_client: { client_id: 'cid-a', description: 'dsh-urnetwork-proxy' } },
        ],
      }))
    } else {
      res.statusCode = 404
      res.end('{}')
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const apiBase = `http://127.0.0.1:${server.address().port}`
  try {
    await assert.rejects(
      () => provisionHostedProxy('urn_key', null, { apiBase }),
      (err) => err.rateLimit === true && err.clientLimit === false,
    )
    mode = 'cap'
    await assert.rejects(
      () => provisionHostedProxy('urn_key', null, { apiBase }),
      (err) => err.rateLimit === false && err.clientLimit === true,
    )
    mode = 'url'
    const c = await provisionHostedProxy('urn_key', null, { apiBase })
    assert.equal(c.host, 'tok99.proxy.ur.io')
    assert.equal(c.port, 8443)

    const list = await listActiveProxies('urn_key', { apiBase })
    assert.deepEqual(list, [{ clientId: 'cid-a', description: 'dsh-urnetwork-proxy' }])
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('runSmartCleanScreen covers Stage 1, Stage 2, Stage 3 sticky fallback, rate-limit stop, and measurement-path guards', async () => {
  const mkRep = (ip, score, isResidential) => ({
    ip,
    country: 'DE',
    city: 'Berlin',
    org: 'AS3320 Telekom',
    fraudScore: score,
    isResidential,
    purity: classifyIpPurity({ fraudScore: score, isResidential }),
    latencyMs: 30,
  })

  // Stage 1: current exit already clean -> 0 provisions
  let provisions = 0
  const s1 = await runSmartCleanScreen({
    canProbeCurrent: true,
    probeReputation: async () => mkRep('79.1.2.3', 5, true),
    provisionFreshExit: async () => { provisions += 1; return { available: true } },
    hasActiveClient: () => true,
  })
  assert.equal(s1.passed, true)
  assert.equal(s1.provisionsUsed, 0)
  assert.equal(provisions, 0)
  assert.deepEqual(s1.attempts.map((a) => a.action), ['check_current'])

  // Stage 2: dirty current -> re-probe on existing proxy returns clean -> 0 provisions
  let calls = 0
  const s2 = await runSmartCleanScreen({
    canProbeCurrent: true,
    probeReputation: async () => {
      calls += 1
      return calls === 1 ? mkRep('2.58.84.163', 50, false) : mkRep('84.19.22.10', 8, true)
    },
    provisionFreshExit: async () => { provisions += 1; return { available: true } },
    hasActiveClient: () => true,
  })
  assert.equal(s2.passed, true)
  assert.equal(s2.provisionsUsed, 0)
  assert.deepEqual(s2.attempts.map((a) => a.action), ['check_current', 'reprobe_existing'])

  // Stage 3: sticky IP exits Stage 2 early (1 re-probe), provisions 1 new proxy, stops gracefully on rate limit
  let pCount = 0
  const s3 = await runSmartCleanScreen({
    canProbeCurrent: true,
    attemptsLimit: 3,
    probeReputation: async () => mkRep('2.58.84.163', 50, false),
    provisionFreshExit: async () => {
      pCount += 1
      if (pCount >= 2) {
        const err = new Error('5 new proxies a minute')
        err.status = 429
        err.rateLimit = true
        throw err
      }
      return { available: true }
    },
    hasActiveClient: () => true,
  })
  assert.equal(s3.passed, false)
  assert.equal(s3.rateLimited, true)
  assert.equal(s3.provisionsUsed, 1)
  assert.deepEqual(s3.attempts.map((a) => a.action), ['check_current', 'reprobe_existing', 'new_proxy'])

  // Measurement guard Variant A: unscored fallback (tier=unknown) + direct IPPure down -> 0 provisions
  let maProv = 0
  const ma = await runSmartCleanScreen({
    canProbeCurrent: true,
    probeReputation: async () => ({ ip: '198.51.100.5', purity: classifyIpPurity({}) }),
    probeOracleDirect: async () => ({ ippureOk: false, egressOk: null, error: 'IPPure 503' }),
    provisionFreshExit: async () => { maProv += 1; return { available: true } },
    hasActiveClient: () => true,
  })
  assert.equal(ma.passed, false)
  assert.equal(ma.measurementDown, true)
  assert.equal(ma.provisionsUsed, 0)
  assert.equal(maProv, 0)

  // Measurement guard Variant B1: bridge transport error + direct IPPure & Cloudflare down -> 0 provisions
  let mbProv = 0
  const mb1 = await runSmartCleanScreen({
    canProbeCurrent: true,
    probeReputation: async () => { throw new Error('timed out') },
    probeOracleDirect: async () => ({ ippureOk: false, egressOk: false, error: 'offline' }),
    provisionFreshExit: async () => { mbProv += 1; return { available: true } },
    hasActiveClient: () => true,
  })
  assert.equal(mb1.passed, false)
  assert.equal(mb1.measurementDown, true)
  assert.equal(mb1.provisionsUsed, 0)
  assert.equal(mbProv, 0)

  // Measurement guard Variant B2: dead proxy + healthy direct oracle -> rotates cleanly to new proxy
  let b2Calls = 0
  const mb2 = await runSmartCleanScreen({
    canProbeCurrent: true,
    probeReputation: async () => {
      b2Calls += 1
      if (b2Calls === 1) throw new Error('Proxy bridge returned HTTP 502')
      return mkRep('84.19.22.99', 6, true)
    },
    probeOracleDirect: async () => ({ ippureOk: true, egressOk: true, error: '' }),
    provisionFreshExit: async () => ({ available: true }),
    hasActiveClient: () => true,
  })
  assert.equal(mb2.passed, true)
  assert.equal(mb2.measurementDown, false)
  assert.equal(mb2.provisionsUsed, 1)
  assert.deepEqual(mb2.attempts.map((a) => a.action), ['check_current', 'new_proxy'])
})
