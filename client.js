window.__ModuleLoader__.load({
  id: 'dsh-urnetwork-proxy',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const PANEL_ID = 'dsh-urnetwork-proxy'
    const API_BASE = '/api/dsh-urnetwork-proxy'

    const BEST_AVAILABLE = {
      key: 'best_available',
      kind: 'best_available',
      id: '',
      name: 'Best Available',
      countryCode: '',
      type: 'auto',
      providerCount: 0,
    }

    const subscribers = new Set()
    let sharedStatus = null

    function setSharedStatus(next) {
      sharedStatus = next
      for (const fn of subscribers) fn(next)
    }

    async function apiFetch(path, opts = {}) {
      const res = await fetch(`${API_BASE}${path}`, {
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          ...(opts.headers || {}),
        },
        ...opts,
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || data?.ok === false) {
        throw new Error(data?.error || `HTTP ${res.status}`)
      }
      return data
    }

    function formatBytes(n) {
      const v = Number(n) || 0
      if (v < 1024) return `${v} B`
      if (v < 1024 ** 2) return `${(v / 1024).toFixed(1)} KB`
      if (v < 1024 ** 3) return `${(v / 1024 ** 2).toFixed(1)} MB`
      return `${(v / 1024 ** 3).toFixed(2)} GB`
    }

    function formatDuration(sinceMs, nowMs) {
      if (!sinceMs) return '—'
      const sec = Math.max(0, Math.floor((nowMs - sinceMs) / 1000))
      const hrs = Math.floor(sec / 3600)
      const mins = Math.floor((sec % 3600) / 60)
      const s = sec % 60
      const pad = (x) => String(x).padStart(2, '0')
      return `${pad(hrs)}:${pad(mins)}:${pad(s)}`
    }

    function countryNameFromCode(code) {
      if (!code) return ''
      try {
        const display = new Intl.DisplayNames([navigator.language || 'en'], { type: 'region' })
        return display.of(code.toUpperCase()) || code.toUpperCase()
      } catch {
        return code.toUpperCase()
      }
    }

    function formatExitLocation(info) {
      if (!info) return ''
      const country = info.country || countryNameFromCode(info.countryCode)
      const code = info.countryCode ? ` (${info.countryCode})` : ''
      const parts = [info.city, country ? `${country}${code}` : ''].filter(Boolean)
      return parts.join(', ')
    }

    function detectDarkTheme() {
      try {
        const root = document.documentElement
        const attr = (root?.getAttribute('data-theme') || document.body?.getAttribute('data-theme') || '').toLowerCase()
        if (attr === 'dark') return true
        if (attr === 'light') return false
        if (root?.classList?.contains('dark') || document.body?.classList?.contains('dark')) return true
        if (root?.classList?.contains('light') || document.body?.classList?.contains('light')) return false
        const bg = getComputedStyle(document.body || root).backgroundColor || ''
        const m = bg.match(/rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)/)
        if (m) {
          const lum = 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])
          return lum < 128
        }
        return Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)
      } catch {
        return true
      }
    }

    function getPurityPalette(isDark) {
      if (isDark) {
        return {
          pristine: { bg: 'rgba(34,197,94,0.18)', border: 'rgba(74,222,128,0.45)', fg: '#86efac', icon: '✓' },
          clean: { bg: 'rgba(34,197,94,0.15)', border: 'rgba(74,222,128,0.38)', fg: '#bbf7d0', icon: '✓' },
          usable: { bg: 'rgba(234,179,8,0.18)', border: 'rgba(250,204,21,0.45)', fg: '#fde047', icon: '~' },
          risky: { bg: 'rgba(249,115,22,0.2)', border: 'rgba(251,146,60,0.48)', fg: '#fdba74', icon: '⚠' },
          unknown: { bg: 'rgba(148,163,184,0.16)', border: 'rgba(148,163,184,0.38)', fg: '#cbd5e1', icon: '?' },
        }
      }
      return {
        pristine: { bg: 'rgba(22,163,74,0.14)', border: 'rgba(22,163,74,0.38)', fg: '#166534', icon: '✓' },
        clean: { bg: 'rgba(34,197,94,0.14)', border: 'rgba(34,197,94,0.38)', fg: '#15803d', icon: '✓' },
        usable: { bg: 'rgba(234,179,8,0.16)', border: 'rgba(202,138,4,0.42)', fg: '#854d0e', icon: '~' },
        risky: { bg: 'rgba(234,88,12,0.14)', border: 'rgba(234,88,12,0.42)', fg: '#9a3412', icon: '⚠' },
        unknown: { bg: 'rgba(148,163,184,0.18)', border: 'rgba(148,163,184,0.4)', fg: '#475569', icon: '?' },
      }
    }

    function GlobeIcon({ size = 18, dotColor = null }) {
      return h('span', {
        style: {
          position: 'relative',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: `${size}px`,
          height: `${size}px`,
        },
      },
        h('svg', {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        },
          h('circle', { cx: 12, cy: 12, r: 9 }),
          h('path', { d: 'M3.6 9h16.8M3.6 15h16.8' }),
          h('path', { d: 'M12 3a13.5 13.5 0 0 1 0 18M12 3a13.5 13.5 0 0 0 0 18' }),
        ),
        dotColor
          ? h('span', {
              style: {
                position: 'absolute',
                right: '-1px',
                bottom: '-1px',
                width: '7px',
                height: '7px',
                borderRadius: '50%',
                backgroundColor: dotColor,
                border: '1.5px solid var(--bg-primary, #111)',
              },
            })
          : null,
      )
    }

    function SidebarIcon() {
      const [status, setStatus] = React.useState(sharedStatus)

      React.useEffect(() => {
        subscribers.add(setStatus)
        if (!sharedStatus) {
          apiFetch('/status').then(setSharedStatus).catch(() => {})
        }
        return () => subscribers.delete(setStatus)
      }, [])

      let dotColor = null
      if (status?.enabled) {
        dotColor = status.bridge?.available && status.bridge?.hasUpstream ? '#22c55e' : '#ef4444'
      }
      return h(GlobeIcon, { size: 18, dotColor })
    }

    function cardStyle(extra = {}) {
      return {
        border: '1px solid var(--border-color, rgba(127,127,127,0.24))',
        borderRadius: '10px',
        padding: '12px 14px',
        background: 'var(--bg-secondary, rgba(127,127,127,0.05))',
        marginBottom: '10px',
        ...extra,
      }
    }

    function buttonStyle(variant = 'default', disabled = false) {
      const base = {
        padding: '5px 11px',
        borderRadius: '7px',
        fontSize: '12px',
        fontWeight: 500,
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.55 : 1,
        border: '1px solid var(--border-color, rgba(127,127,127,0.3))',
        background: 'transparent',
        color: 'inherit',
        whiteSpace: 'nowrap',
      }
      if (variant === 'primary') {
        return {
          ...base,
          background: '#2563eb',
          borderColor: '#2563eb',
          color: '#ffffff',
        }
      }
      if (variant === 'danger') {
        return {
          ...base,
          borderColor: 'rgba(239,68,68,0.5)',
          color: '#ef4444',
        }
      }
      return base
    }

    function inputStyle() {
      return {
        width: '100%',
        boxSizing: 'border-box',
        padding: '6px 10px',
        borderRadius: '7px',
        border: '1px solid var(--border-color, rgba(127,127,127,0.32))',
        background: 'var(--bg-primary, transparent)',
        color: 'inherit',
        fontSize: '12.5px',
      }
    }

    function statTile(label, value, sub = null, accent = null) {
      return h('div', {
        style: {
          padding: '7px 10px',
          borderRadius: '8px',
          border: '1px solid var(--border-color, rgba(127,127,127,0.18))',
          background: 'var(--bg-primary, rgba(127,127,127,0.04))',
          minWidth: 0,
        },
      },
        h('div', { style: { fontSize: '10.5px', opacity: 0.65, marginBottom: '2px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, label),
        h('div', {
          style: {
            fontSize: '12.5px',
            fontWeight: 600,
            color: accent || 'inherit',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          },
        }, value),
        sub ? h('div', { style: { fontSize: '10.5px', opacity: 0.6, marginTop: '1px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, sub) : null,
      )
    }

    function URnetworkPanel() {
      const [status, setStatus] = React.useState(sharedStatus)
      const [locations, setLocations] = React.useState([])
      const [search, setSearch] = React.useState('')
      const [credential, setCredential] = React.useState('')
      const [busy, setBusy] = React.useState('')
      const [error, setError] = React.useState('')
      const [notice, setNotice] = React.useState('')
      const [exitIp, setExitIp] = React.useState(null)
      const [nowMs, setNowMs] = React.useState(Date.now())

      const loadStatus = React.useCallback(async (refresh = false) => {
        try {
          const s = await apiFetch(`/status${refresh ? '?refresh=1' : ''}`)
          setStatus(s)
          setSharedStatus(s)
          return s
        } catch (err) {
          setError(err.message)
          return null
        }
      }, [])

      const loadLocations = React.useCallback(async (refresh = false) => {
        try {
          const data = await apiFetch(`/locations${refresh ? '?refresh=1' : ''}`)
          setLocations(Array.isArray(data.locations) ? data.locations : [])
        } catch (err) {
          setError(err.message)
        }
      }, [])

      const probeExitIpSilent = React.useCallback(async () => {
        try {
          const info = await apiFetch('/ip')
          setExitIp(info)
        } catch {
          // Leave exitIp unchanged on background probe failure
        }
      }, [])

      React.useEffect(() => {
        let mounted = true
        loadStatus(false).then((s) => {
          if (mounted && s?.authenticated) loadLocations(false)
        })
        const pollId = setInterval(() => {
          if (mounted) loadStatus(false)
        }, 5000)
        return () => {
          mounted = false
          clearInterval(pollId)
        }
      }, [loadStatus, loadLocations])

      React.useEffect(() => {
        if (!status?.bridge?.stats?.connectedSince) return undefined
        const id = setInterval(() => setNowMs(Date.now()), 1000)
        return () => clearInterval(id)
      }, [status?.bridge?.stats?.connectedSince])

      const handleAuth = async (e) => {
        e.preventDefault()
        if (!credential.trim() || busy) return
        setBusy('auth')
        setError('')
        setNotice('')
        try {
          const trimmed = credential.trim()
          const body = trimmed.startsWith('urn_')
            ? { apiKey: trimmed }
            : { authCode: trimmed }
          const next = await apiFetch('/auth', { method: 'POST', body: JSON.stringify(body) })
          setStatus(next)
          setSharedStatus(next)
          setCredential('')
          setNotice(`Signed in (${next.tokenType === 'api_key' ? 'API key' : 'session JWT'})`)
          await loadLocations(false)
        } catch (err) {
          setError(err.message)
        } finally {
          setBusy('')
        }
      }

      const handleConnect = async (location, forceNew = false) => {
        if (busy) return
        setBusy(forceNew ? 'rotate' : 'connect')
        setError('')
        setNotice('')
        try {
          const next = await apiFetch('/connect', {
            method: 'POST',
            body: JSON.stringify({ location, forceNew }),
          })
          setStatus(next)
          setSharedStatus(next)
          setExitIp(null)
          setNotice(
            forceNew
              ? `Rotated IP: ${next.location?.name || 'Best Available'}`
              : `Connected: ${next.location?.name || 'Best Available'}`,
          )
          void probeExitIpSilent()
        } catch (err) {
          setError(err.message)
          void loadStatus(false)
        } finally {
          setBusy('')
        }
      }

      const handleDisconnect = async () => {
        if (busy) return
        setBusy('disconnect')
        setError('')
        setNotice('')
        try {
          const next = await apiFetch('/disconnect', { method: 'POST', body: '{}' })
          setStatus(next)
          setSharedStatus(next)
          setExitIp(null)
          setNotice('Proxy disabled (Direct mode)')
        } catch (err) {
          setError(err.message)
        } finally {
          setBusy('')
        }
      }

      const handleToggleFavorite = async (e, loc) => {
        e.stopPropagation()
        if (busy) return
        try {
          const next = await apiFetch('/favorites', {
            method: 'POST',
            body: JSON.stringify({ location: loc }),
          })
          setStatus(next)
          setSharedStatus(next)
        } catch (err) {
          setError(err.message)
        }
      }

      const handleResetStats = async () => {
        if (busy) return
        try {
          const next = await apiFetch('/stats/reset', { method: 'POST', body: '{}' })
          setStatus(next)
          setSharedStatus(next)
        } catch (err) {
          setError(err.message)
        }
      }

      const handleLogout = async () => {
        if (busy) return
        setBusy('logout')
        setError('')
        setNotice('')
        try {
          const next = await apiFetch('/logout', { method: 'POST', body: '{}' })
          setStatus(next)
          setSharedStatus(next)
          setLocations([])
          setExitIp(null)
          setNotice('Signed out and released proxy client')
        } catch (err) {
          setError(err.message)
        } finally {
          setBusy('')
        }
      }

      const handleCheckIp = async () => {
        if (busy) return
        setBusy('ip')
        setError('')
        try {
          const info = await apiFetch('/ip')
          setExitIp(info)
        } catch (err) {
          setError(err.message)
          void loadStatus(false)
        } finally {
          setBusy('')
        }
      }

      const [cleanLog, setCleanLog] = React.useState(null)
      const [showCleanLog, setShowCleanLog] = React.useState(false)

      const handleCleanRotate = async () => {
        if (busy) return
        setBusy('clean')
        setError('')
        setNotice('')
        try {
          const isPro = Boolean(status?.balance?.pro)
          const res = await apiFetch('/clean-rotate', {
            method: 'POST',
            body: JSON.stringify({
              location: status?.location || BEST_AVAILABLE,
              maxScore: status?.autoHealMaxScore ?? 20,
              maxAttempts: isPro ? 6 : 3,
              requireResidential: true,
            }),
          })
          if (res?.status) {
            setStatus(res.status)
            setSharedStatus(res.status)
          }
          if (res?.exitIp) setExitIp(res.exitIp)
          if (Array.isArray(res?.attempts)) {
            setCleanLog({
              at: new Date().toISOString(),
              maxScore: res.maxScore ?? 20,
              passed: Boolean(res.passed),
              attempts: res.attempts,
            })
            setShowCleanLog(true)
          }
          const tried = Array.isArray(res?.attempts) ? res.attempts.length : 1
          const provUsed = typeof res?.provisionsUsed === 'number' ? res.provisionsUsed : tried
          const provTxt = provUsed === 0 ? '0 proxy rotations' : `${provUsed} new ${provUsed === 1 ? 'proxy' : 'proxies'}`
          const scoreTxt = res?.exitIp?.purity?.score !== null && res?.exitIp?.purity?.score !== undefined
            ? `Risk ${res.exitIp.purity.score}/100`
            : 'Risk N/A'
          const labelTxt = res?.exitIp?.purity?.label || 'Unknown'
          if (res?.passed && provUsed === 0) {
            setNotice(`Current exit is already clean residential (${scoreTxt} · ${labelTxt} · 0 quota used)`)
          } else if (res?.passed) {
            setNotice(`Clean residential IP found on check ${tried} (${provTxt} · ${scoreTxt} · ${labelTxt})`)
          } else if (res?.rateLimited) {
            setNotice(`Checked ${tried} exit(s) (${provTxt}) before hitting URnetwork create rate limit (Free: 5/min — wait ~60s); kept active exit: ${scoreTxt} · ${labelTxt}`)
          } else {
            setNotice(`Checked ${tried} exit(s) (${provTxt}) without hitting Risk <=${res?.maxScore ?? 20}/100; active exit: ${scoreTxt} · ${labelTxt}`)
          }
        } catch (err) {
          setError(err.message)
          void loadStatus(false)
        } finally {
          setBusy('')
        }
      }

      const handleToggleAutoHeal = async () => {
        if (busy) return
        setBusy('heal')
        setError('')
        try {
          const nextEnabled = !Boolean(status?.autoHeal)
          const next = await apiFetch('/auto-heal', {
            method: 'POST',
            body: JSON.stringify({ enabled: nextEnabled, maxScore: status?.autoHealMaxScore ?? 20 }),
          })
          setStatus(next)
          setSharedStatus(next)
          setNotice(nextEnabled ? 'Auto-Heal enabled (checks every 5m, rotates after 2 failed probes)' : 'Auto-Heal disabled')
        } catch (err) {
          setError(err.message)
        } finally {
          setBusy('')
        }
      }

      const [isDarkTheme, setIsDarkTheme] = React.useState(detectDarkTheme)
      React.useEffect(() => {
        const update = () => setIsDarkTheme(detectDarkTheme())
        update()
        const obs = typeof MutationObserver !== 'undefined'
          ? new MutationObserver(update)
          : null
        if (obs && document.documentElement) {
          obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class'] })
        }
        if (obs && document.body) {
          obs.observe(document.body, { attributes: true, attributeFilter: ['data-theme', 'class'] })
        }
        const mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null
        if (mq && mq.addEventListener) mq.addEventListener('change', update)
        return () => {
          if (obs) obs.disconnect()
          if (mq && mq.removeEventListener) mq.removeEventListener('change', update)
        }
      }, [])

      const purityPalette = React.useMemo(() => getPurityPalette(isDarkTheme), [isDarkTheme])

      const renderPurityBadge = (info) => {
        const purity = info?.purity
        if (!purity) return null
        const st = purityPalette[purity.tier] || purityPalette.unknown
        const typeText = purity.datacenter ? 'Datacenter' : (purity.residential === true ? 'Residential' : 'IP')
        const scoreText = purity.score !== null && purity.score !== undefined ? `Risk ${purity.score}/100` : 'Unscored'
        const labelText = purity.label || 'Unknown'
        const parts = [typeText, scoreText]
        if (labelText.toLowerCase() !== typeText.toLowerCase()) parts.push(labelText)
        return h('span', {
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: '4px',
            padding: '2px 9px',
            borderRadius: '999px',
            fontSize: '11px',
            fontWeight: 600,
            whiteSpace: 'nowrap',
            color: st.fg,
            background: st.bg,
            border: `1px solid ${st.border}`,
          },
          title: 'IPPure Fraud Risk (lower is cleaner): 0–10 Pristine · 11–20 Clean · 21–35 Usable · >35 or Datacenter Risky',
        }, `${st.icon} ${parts.join(' · ')}`)
      }

      const favoriteKeys = React.useMemo(
        () => new Set((status?.favorites || []).map((f) => f.key)),
        [status?.favorites],
      )

      const quickChips = React.useMemo(() => {
        const favs = (status?.favorites || []).map((loc) => ({ loc, kind: 'favorite' }))
        const recents = (status?.recentLocations || [])
          .filter((loc) => !favoriteKeys.has(loc.key))
          .map((loc) => ({ loc, kind: 'recent' }))
        return [...favs, ...recents]
      }, [status?.favorites, status?.recentLocations, favoriteKeys])

      const filteredLocations = React.useMemo(() => {
        const q = search.trim().toLowerCase()
        if (!q) return locations.slice(0, 80)
        return locations
          .filter((item) =>
            item.name.toLowerCase().includes(q)
            || (item.countryCode && item.countryCode.toLowerCase().includes(q)),
          )
          .slice(0, 80)
      }, [locations, search])

      const isEnabled = Boolean(status?.enabled)
      const bridgeOk = Boolean(status?.bridge?.available)
      const activeKey = status?.location?.key || 'best_available'
      const stats = status?.bridge?.stats || null
      const balance = status?.balance || null
      const effectiveExitIp = exitIp || (isEnabled ? status?.lastReputation : null) || null
      const exitLocationLabel = formatExitLocation(effectiveExitIp)

      const badgeColor = !isEnabled
        ? '#64748b'
        : (bridgeOk && status?.bridge?.hasUpstream ? '#16a34a' : '#dc2626')
      const badgeLabel = !isEnabled
        ? 'Direct (Off)'
        : (bridgeOk && status?.bridge?.hasUpstream
            ? `Active · ${status?.location?.name || 'Best Available'}`
            : 'Fail-Closed (Error)')

      return h('div', {
        style: {
          maxWidth: '920px',
          margin: '0 auto',
          padding: '14px 18px',
          fontFamily: 'inherit',
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          boxSizing: 'border-box',
          overflow: 'hidden',
        },
      },
        // Compact Top Header + Action Controls
        h('div', {
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '10px',
            marginBottom: '10px',
            flexWrap: 'wrap',
            flexShrink: 0,
          },
        },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '9px' } },
            h(GlobeIcon, { size: 20 }),
            h('div', null,
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
                h('h2', { style: { margin: 0, fontSize: '16px', fontWeight: 600 } }, 'URnetwork Proxy'),
                h('span', {
                  style: {
                    padding: '2px 9px',
                    borderRadius: '999px',
                    fontSize: '11px',
                    fontWeight: 600,
                    color: '#fff',
                    background: badgeColor,
                  },
                }, badgeLabel),
              ),
              h('div', { style: { fontSize: '11.5px', opacity: 0.68, marginTop: '1px' } },
                [
                  status?.bridge?.url ? `Bridge ${status.bridge.url} (fail-closed)` : 'Bridge not detected',
                  status?.authenticated
                    ? `Signed in${status.networkName ? ` · ${status.networkName}` : ''} (${status.tokenType === 'api_key' ? 'API key' : 'JWT'})`
                    : 'Not signed in',
                ].join(' · '),
              ),
            ),
          ),
          h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' } },
            status?.authenticated
              ? (isEnabled
                  ? [
                      h('button', {
                        key: 'clean',
                        type: 'button',
                        style: buttonStyle('primary', Boolean(busy)),
                        disabled: Boolean(busy),
                        onClick: handleCleanRotate,
                        title: `Checks current exit first, then rotates only if needed (IPPure score <= ${status?.autoHealMaxScore ?? 20})`,
                      }, busy === 'clean' ? 'Screening…' : 'Clean IP'),
                      h('button', {
                        key: 'rotate',
                        type: 'button',
                        style: buttonStyle('default', Boolean(busy)),
                        disabled: Boolean(busy),
                        onClick: () => handleConnect(status?.location || BEST_AVAILABLE, true),
                        title: 'Get a new exit IP in the current location',
                      }, busy === 'rotate' ? 'Rotating…' : 'Rotate IP'),
                      h('button', {
                        key: 'heal',
                        type: 'button',
                        style: {
                          ...buttonStyle('default', Boolean(busy)),
                          borderColor: status?.autoHeal ? '#16a34a' : undefined,
                          color: status?.autoHeal ? '#16a34a' : undefined,
                        },
                        disabled: Boolean(busy),
                        onClick: handleToggleAutoHeal,
                        title: status?.lastHeal?.at
                          ? `Auto-Heal: ${status.autoHeal ? 'ON' : 'OFF'} · Last heal: ${status.lastHeal.at}`
                          : 'Automatically detect dead exits (2 failed probes) and rotate to a clean residential IP',
                      }, `Auto-Heal: ${status?.autoHeal ? 'ON' : 'OFF'}`),
                      h('button', {
                        key: 'off',
                        type: 'button',
                        style: buttonStyle('danger', Boolean(busy)),
                        disabled: Boolean(busy),
                        onClick: handleDisconnect,
                      }, busy === 'disconnect' ? 'Stopping…' : 'Turn Off'),
                    ]
                  : h('button', {
                      type: 'button',
                      style: buttonStyle('primary', Boolean(busy)),
                      disabled: Boolean(busy),
                      onClick: () => handleConnect(status?.location || BEST_AVAILABLE, false),
                    }, busy === 'connect' ? 'Connecting…' : 'Turn On'))
              : null,
            h('button', {
              type: 'button',
              style: buttonStyle('default', Boolean(busy)),
              disabled: Boolean(busy),
              onClick: handleCheckIp,
            }, busy === 'ip' ? 'Checking…' : 'Check Exit IP'),
          ),
        ),

        // Inline Error / Notice banners
        error
          ? h('div', {
              style: {
                padding: '7px 11px',
                borderRadius: '7px',
                background: 'rgba(239,68,68,0.12)',
                border: '1px solid rgba(239,68,68,0.4)',
                color: '#ef4444',
                fontSize: '12px',
                marginBottom: '8px',
                flexShrink: 0,
              },
            }, error)
          : null,
        notice
          ? h('div', {
              style: {
                padding: '7px 11px',
                borderRadius: '7px',
                background: 'rgba(34,197,94,0.12)',
                border: '1px solid rgba(34,197,94,0.4)',
                color: '#22c55e',
                fontSize: '12px',
                marginBottom: '8px',
                flexShrink: 0,
              },
            }, notice)
          : null,

        // Single-Row Telemetry & Exit IP Card
        (stats || effectiveExitIp)
          ? h('div', { style: cardStyle({ flexShrink: 0 }) },
              stats
                ? h('div', {
                    style: {
                      display: 'grid',
                      gridTemplateColumns: balance ? 'repeat(4, minmax(0, 1fr))' : 'repeat(3, minmax(0, 1fr))',
                      gap: '8px',
                    },
                  },
                    statTile(
                      'Traffic (Proxied)',
                      `↓ ${formatBytes(stats.bytesDown)} · ↑ ${formatBytes(stats.bytesUp)}`,
                      `Today: ${formatBytes((stats.todayBytesDown || 0) + (stats.todayBytesUp || 0))}`,
                    ),
                    statTile(
                      'Connections',
                      isEnabled
                        ? `${stats.activeProxied ?? stats.activeConnections} active · ${stats.requestsProxied} req`
                        : `${stats.activeProxied ?? 0} proxied · ${stats.activeDirect ?? stats.activeConnections} direct`,
                      stats.errors502 > 0 ? `502 errors: ${stats.errors502}` : `Proxied: ${stats.requestsProxied} · Direct: ${stats.requestsDirect}`,
                      stats.errors502 > 0 ? '#ef4444' : null,
                    ),
                    statTile(
                      'Uptime',
                      formatDuration(stats.connectedSince, nowMs),
                      isEnabled ? 'Fail-closed' : 'Idle',
                    ),
                    balance
                      ? statTile(
                          `Quota (${balance.pro ? 'Pro' : 'Free'})`,
                          formatBytes(balance.balanceBytes),
                          'Remaining',
                        )
                      : null,
                  )
                : null,

              h('div', {
                style: {
                  marginTop: stats ? '8px' : 0,
                  paddingTop: stats ? '8px' : 0,
                  borderTop: stats ? '1px solid var(--border-color, rgba(127,127,127,0.18))' : 'none',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '10px',
                  flexWrap: 'wrap',
                  fontSize: '12px',
                },
              },
                effectiveExitIp
                  ? h('div', { style: { display: 'flex', gap: '12px', flexWrap: 'wrap', alignItems: 'center' } },
                      h('span', null, h('strong', null, 'IP: '), effectiveExitIp.ip || 'unknown'),
                      renderPurityBadge(effectiveExitIp),
                      exitLocationLabel
                        ? h('span', null, h('strong', null, 'Location: '), exitLocationLabel)
                        : null,
                      effectiveExitIp.org
                        ? h('span', { style: { opacity: 0.72 } }, effectiveExitIp.org)
                        : null,
                      effectiveExitIp.latencyMs !== undefined && effectiveExitIp.latencyMs !== null
                        ? h('span', null, h('strong', null, 'Latency: '), `${effectiveExitIp.latencyMs} ms`)
                        : null,
                    )
                  : h('span', { style: { opacity: 0.58 } }, 'Click "Check Exit IP" to verify live IP, purity score & country.'),
                stats
                  ? h('button', {
                      type: 'button',
                      onClick: handleResetStats,
                      style: {
                        background: 'none',
                        border: 'none',
                        color: 'inherit',
                        opacity: 0.65,
                        fontSize: '11px',
                        cursor: 'pointer',
                        padding: '2px 4px',
                      },
                    }, 'Reset counters')
                  : null,
              ),

              // Compact Risk scale legend + toggle for Clean IP screening attempts list
              h('div', {
                style: {
                  marginTop: '8px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '8px',
                  flexWrap: 'wrap',
                  fontSize: '11px',
                },
              },
                h('span', {
                  style: {
                    display: 'inline-flex',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: '5px',
                  },
                },
                  h('span', { style: { opacity: 0.72 } }, 'IPPure Fraud Risk (lower = cleaner):'),
                  ...[
                    { key: 'pristine', text: '✓ 0–10 Pristine' },
                    { key: 'clean', text: '✓ 11–20 Clean' },
                    { key: 'usable', text: '~ 21–35 Usable' },
                    { key: 'risky', text: '⚠ 36+ / Datacenter Risky' },
                  ].map((item) => {
                    const st = purityPalette[item.key]
                    return h('span', {
                      key: item.key,
                      style: {
                        display: 'inline-flex',
                        alignItems: 'center',
                        padding: '1px 7px',
                        borderRadius: '999px',
                        fontWeight: 600,
                        whiteSpace: 'nowrap',
                        color: st.fg,
                        background: st.bg,
                        border: `1px solid ${st.border}`,
                      },
                    }, item.text)
                  }),
                ),
                (cleanLog || status?.lastCleanRun)?.attempts?.length
                  ? h('button', {
                      type: 'button',
                      onClick: () => setShowCleanLog((v) => !v),
                      style: {
                        background: 'none',
                        border: '1px solid var(--border-color, rgba(127,127,127,0.3))',
                        borderRadius: '999px',
                        color: 'inherit',
                        fontSize: '11px',
                        cursor: 'pointer',
                        padding: '2px 9px',
                      },
                    }, `${showCleanLog ? '▾' : '▸'} Screening log (${(cleanLog || status.lastCleanRun).attempts.length})`)
                  : null,
              ),

              showCleanLog && (cleanLog || status?.lastCleanRun)?.attempts?.length
                ? h('div', {
                    style: {
                      marginTop: '6px',
                      padding: '6px 8px',
                      borderRadius: '7px',
                      background: 'var(--bg-primary, rgba(127,127,127,0.05))',
                      border: '1px solid var(--border-color, rgba(127,127,127,0.18))',
                      fontSize: '11.5px',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '4px',
                      maxHeight: '150px',
                      overflowY: 'auto',
                    },
                  },
                    ...(cleanLog || status.lastCleanRun).attempts.map((a) => {
                      const actTag = a.action === 'check_current'
                        ? 'Current'
                        : (a.action === 'new_proxy' ? 'New proxy' : '')
                      const scoreColor = a.passed
                        ? purityPalette.pristine.fg
                        : (a.tier === 'usable' ? purityPalette.usable.fg : purityPalette.risky.fg)
                      return h('div', {
                        key: `att-${a.attempt}-${a.ip || 'err'}`,
                        style: {
                          display: 'flex',
                          alignItems: 'center',
                          gap: '8px',
                          flexWrap: 'wrap',
                          padding: '3px 5px',
                          borderRadius: '5px',
                          background: a.passed ? 'rgba(34,197,94,0.16)' : 'transparent',
                        },
                      },
                        h('span', { style: { fontWeight: 600, minWidth: '22px', opacity: 0.7 } }, `#${a.attempt}`),
                        actTag
                          ? h('span', {
                              style: {
                                display: 'inline-flex',
                                alignItems: 'center',
                                fontSize: '10.5px',
                                fontWeight: 600,
                                padding: '1px 7px',
                                borderRadius: '999px',
                                whiteSpace: 'nowrap',
                                background: 'rgba(148,163,184,0.16)',
                                border: '1px solid rgba(148,163,184,0.3)',
                              },
                            }, actTag)
                          : null,
                        h('span', { style: { fontFamily: 'monospace', minWidth: '108px' } }, a.ip || 'probe failed'),
                        h('span', {
                          style: {
                            fontWeight: 600,
                            color: scoreColor,
                            minWidth: '92px',
                          },
                        }, a.score !== null && a.score !== undefined ? `Risk ${a.score}/100` : (a.error ? 'Error' : 'Unscored')),
                        h('span', { style: { opacity: 0.78 } }, a.residential === true ? 'Residential' : (a.residential === false ? 'Datacenter' : 'Unknown')),
                        a.org ? h('span', { style: { opacity: 0.65, flex: '1 1 120px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: a.org }, a.org) : null,
                        a.latencyMs !== null && a.latencyMs !== undefined ? h('span', { style: { opacity: 0.65 } }, `${a.latencyMs} ms`) : null,
                        h('span', {
                          style: {
                            marginLeft: 'auto',
                            fontWeight: 600,
                            color: a.passed ? purityPalette.pristine.fg : purityPalette.risky.fg,
                          },
                        }, a.passed ? '✓ Selected' : '⚠ Skipped'),
                      )
                    }),
                  )
                : null,
            )
          : null,

        // Auth Card (when not signed in)
        !status?.authenticated
          ? h('div', { style: cardStyle({ flexShrink: 0 }) },
              h('div', { style: { fontWeight: 600, fontSize: '13.5px', marginBottom: '8px' } }, 'Connect URnetwork Account'),
              h('form', { onSubmit: handleAuth, style: { display: 'flex', gap: '8px', alignItems: 'center' } },
                h('input', {
                  type: 'password',
                  value: credential,
                  onChange: (e) => setCredential(e.target.value),
                  placeholder: 'Paste Auth Code from ur.io',
                  style: inputStyle(),
                  autoComplete: 'off',
                }),
                h('button', {
                  type: 'submit',
                  style: buttonStyle('primary', Boolean(busy) || !credential.trim()),
                  disabled: Boolean(busy) || !credential.trim(),
                }, busy === 'auth' ? 'Signing in…' : 'Sign In'),
              ),
              h('div', { style: { fontSize: '11.5px', opacity: 0.68, marginTop: '6px' } },
                'Auth Code automatically upgrades to a persistent key (stored 0600 under $DSH_HOME).',
              ),
            )
          : null,

        // Location Picker Card (fills remaining viewport cleanly, internal scroll only)
        status?.authenticated
          ? h('div', {
              style: cardStyle({
                flex: '1 1 auto',
                minHeight: 0,
                marginBottom: 0,
                display: 'flex',
                flexDirection: 'column',
              }),
            },
              h('div', {
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  marginBottom: '8px',
                  gap: '8px',
                  flexWrap: 'wrap',
                  flexShrink: 0,
                },
              },
                h('div', { style: { fontWeight: 600, fontSize: '13.5px' } }, 'Exit Location'),
                h('div', { style: { display: 'flex', gap: '6px', flex: '1 1 220px', maxWidth: '380px' } },
                  h('input', {
                    type: 'search',
                    value: search,
                    onChange: (e) => setSearch(e.target.value),
                    placeholder: 'Search country or city…',
                    style: inputStyle(),
                  }),
                ),
                h('div', { style: { display: 'flex', gap: '6px' } },
                  h('button', {
                    type: 'button',
                    style: buttonStyle('default', Boolean(busy)),
                    disabled: Boolean(busy),
                    onClick: () => { loadLocations(true); loadStatus(true) },
                  }, 'Refresh'),
                  h('button', {
                    type: 'button',
                    style: buttonStyle('danger', Boolean(busy)),
                    disabled: Boolean(busy),
                    onClick: handleLogout,
                  }, busy === 'logout' ? 'Signing out…' : 'Sign Out'),
                ),
              ),

              // Quick Favorites & Recent Chips
              quickChips.length > 0
                ? h('div', {
                    style: {
                      display: 'flex',
                      flexWrap: 'wrap',
                      gap: '6px',
                      marginBottom: '8px',
                      flexShrink: 0,
                    },
                  },
                    ...quickChips.map(({ loc, kind }) => {
                      const active = isEnabled && activeKey === loc.key
                      return h('button', {
                        key: `${kind}:${loc.key}`,
                        type: 'button',
                        disabled: Boolean(busy),
                        onClick: () => handleConnect(loc, active),
                        style: {
                          padding: '3px 9px',
                          borderRadius: '999px',
                          fontSize: '11.5px',
                          fontWeight: 500,
                          cursor: busy ? 'not-allowed' : 'pointer',
                          border: active
                            ? '1px solid #2563eb'
                            : '1px solid var(--border-color, rgba(127,127,127,0.28))',
                          background: active ? 'rgba(37,99,235,0.16)' : 'transparent',
                          color: 'inherit',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '4px',
                        },
                      },
                        h('span', { style: { color: kind === 'favorite' ? '#eab308' : 'inherit', opacity: kind === 'favorite' ? 1 : 0.65 } }, kind === 'favorite' ? '★' : '↺'),
                        h('span', null, loc.name),
                      )
                    }),
                  )
                : null,

              // Compact 2-column scrollable grid of locations
              h('div', {
                style: {
                  flex: '1 1 auto',
                  minHeight: 0,
                  overflowY: 'auto',
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))',
                  gap: '6px',
                  alignContent: 'start',
                },
              },
                // Best Available tile
                h('button', {
                  type: 'button',
                  disabled: Boolean(busy),
                  onClick: () => handleConnect(BEST_AVAILABLE, isEnabled && activeKey === 'best_available'),
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '7px 10px',
                    borderRadius: '7px',
                    border: activeKey === 'best_available'
                      ? '1px solid #2563eb'
                      : '1px solid var(--border-color, rgba(127,127,127,0.22))',
                    background: activeKey === 'best_available' ? 'rgba(37,99,235,0.12)' : 'transparent',
                    color: 'inherit',
                    cursor: busy ? 'not-allowed' : 'pointer',
                    textAlign: 'left',
                    fontSize: '12.5px',
                  },
                },
                  h('span', { style: { fontWeight: 500 } }, 'Best Available (Auto)'),
                  h('span', { style: { fontSize: '11px', opacity: 0.7 } },
                    activeKey === 'best_available' && isEnabled ? 'Active' : 'Auto',
                  ),
                ),

                ...filteredLocations.map((loc) => {
                  const selected = activeKey === loc.key
                  const isFav = favoriteKeys.has(loc.key)
                  return h('div', {
                    key: loc.key,
                    role: 'button',
                    tabIndex: 0,
                    onClick: () => { if (!busy) handleConnect(loc, isEnabled && selected) },
                    onKeyDown: (e) => {
                      if (!busy && (e.key === 'Enter' || e.key === ' ')) {
                        e.preventDefault()
                        handleConnect(loc, isEnabled && selected)
                      }
                    },
                    style: {
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '7px 10px',
                      borderRadius: '7px',
                      border: selected
                        ? '1px solid #2563eb'
                        : '1px solid var(--border-color, rgba(127,127,127,0.22))',
                      background: selected ? 'rgba(37,99,235,0.12)' : 'transparent',
                      color: 'inherit',
                      cursor: busy ? 'not-allowed' : 'pointer',
                      fontSize: '12.5px',
                      minWidth: 0,
                    },
                  },
                    h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px', minWidth: 0, overflow: 'hidden' } },
                      h('button', {
                        type: 'button',
                        onClick: (e) => handleToggleFavorite(e, loc),
                        title: isFav ? 'Remove from favorites' : 'Add to favorites',
                        'aria-label': isFav ? 'Remove from favorites' : 'Add to favorites',
                        style: {
                          background: 'none',
                          border: 'none',
                          padding: '0 2px',
                          cursor: 'pointer',
                          color: isFav ? '#eab308' : 'inherit',
                          opacity: isFav ? 1 : 0.42,
                          fontSize: '13px',
                          lineHeight: 1,
                          flexShrink: 0,
                        },
                      }, isFav ? '★' : '☆'),
                      h('span', { style: { fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, loc.name),
                      loc.countryCode
                        ? h('span', { style: { fontSize: '10.5px', opacity: 0.62, flexShrink: 0 } }, loc.countryCode)
                        : null,
                    ),
                    h('span', { style: { fontSize: '11px', opacity: 0.68, flexShrink: 0, marginLeft: '6px' } },
                      loc.providerCount ? `${loc.providerCount}` : (selected && isEnabled ? 'Active' : ''),
                    ),
                  )
                }),
              ),
            )
          : null,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            { name: 'sidebar.panellist', id: PANEL_ID, order: 9, label: () => 'URnetwork' },
            SidebarIcon,
          ),
        )
        ctx.slots.inject('main', () =>
          ctx.slots.register(
            { name: 'main', key: PANEL_ID },
            URnetworkPanel,
          ),
        )
      },
    }
  },
})
