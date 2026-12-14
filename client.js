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

    function cardStyle() {
      return {
        border: '1px solid var(--border-color, rgba(127,127,127,0.25))',
        borderRadius: '10px',
        padding: '16px',
        background: 'var(--bg-secondary, rgba(127,127,127,0.06))',
        marginBottom: '14px',
      }
    }

    function buttonStyle(variant = 'default', disabled = false) {
      const base = {
        padding: '7px 14px',
        borderRadius: '7px',
        fontSize: '13px',
        fontWeight: 500,
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.55 : 1,
        border: '1px solid var(--border-color, rgba(127,127,127,0.3))',
        background: 'transparent',
        color: 'inherit',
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
        padding: '8px 10px',
        borderRadius: '7px',
        border: '1px solid var(--border-color, rgba(127,127,127,0.32))',
        background: 'var(--bg-primary, transparent)',
        color: 'inherit',
        fontSize: '13px',
      }
    }

    function URnetworkPanel() {
      const [status, setStatus] = React.useState(sharedStatus)
      const [locations, setLocations] = React.useState([])
      const [search, setSearch] = React.useState('')
      const [authMode, setAuthMode] = React.useState('apiKey')
      const [credential, setCredential] = React.useState('')
      const [busy, setBusy] = React.useState('')
      const [error, setError] = React.useState('')
      const [notice, setNotice] = React.useState('')
      const [exitIp, setExitIp] = React.useState(null)

      const loadStatus = React.useCallback(async () => {
        try {
          const s = await apiFetch('/status')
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

      React.useEffect(() => {
        let mounted = true
        loadStatus().then((s) => {
          if (mounted && s?.authenticated) loadLocations(false)
        })
        return () => { mounted = false }
      }, [loadStatus, loadLocations])

      const handleAuth = async (e) => {
        e.preventDefault()
        if (!credential.trim() || busy) return
        setBusy('auth')
        setError('')
        setNotice('')
        try {
          const body = authMode === 'apiKey'
            ? { apiKey: credential.trim() }
            : { authCode: credential.trim() }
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
        setBusy('connect')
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
          setNotice(`Connected: ${next.location?.name || 'Best Available'}`)
        } catch (err) {
          setError(err.message)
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
        } finally {
          setBusy('')
        }
      }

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

      const badgeColor = !isEnabled
        ? '#64748b'
        : (bridgeOk && status?.bridge?.hasUpstream ? '#16a34a' : '#dc2626')
      const badgeLabel = !isEnabled
        ? 'Direct (Off)'
        : (bridgeOk && status?.bridge?.hasUpstream
            ? `Active · ${status?.location?.name || 'Best Available'}`
            : 'Fail-Closed (Bridge Error)')

      return h('div', {
        style: {
          maxWidth: '720px',
          margin: '0 auto',
          padding: '24px 20px',
          fontFamily: 'inherit',
          overflowY: 'auto',
          height: '100%',
          boxSizing: 'border-box',
        },
      },
        // Header
        h('div', {
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            marginBottom: '16px',
            flexWrap: 'wrap',
          },
        },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px' } },
            h(GlobeIcon, { size: 22 }),
            h('div', null,
              h('h2', { style: { margin: 0, fontSize: '18px', fontWeight: 600 } }, 'URnetwork Proxy'),
              h('div', { style: { fontSize: '12px', opacity: 0.7 } },
                status?.bridge?.url
                  ? `Local bridge: ${status.bridge.url} (fail-closed)`
                  : 'Local bridge not detected',
              ),
            ),
          ),
          h('span', {
            style: {
              padding: '4px 10px',
              borderRadius: '999px',
              fontSize: '12px',
              fontWeight: 600,
              color: '#fff',
              background: badgeColor,
            },
          }, badgeLabel),
        ),

        // Error / Notice banners
        error
          ? h('div', {
              style: {
                padding: '10px 12px',
                borderRadius: '8px',
                background: 'rgba(239,68,68,0.12)',
                border: '1px solid rgba(239,68,68,0.4)',
                color: '#ef4444',
                fontSize: '13px',
                marginBottom: '12px',
              },
            }, error)
          : null,
        notice
          ? h('div', {
              style: {
                padding: '10px 12px',
                borderRadius: '8px',
                background: 'rgba(34,197,94,0.12)',
                border: '1px solid rgba(34,197,94,0.4)',
                color: '#22c55e',
                fontSize: '13px',
                marginBottom: '12px',
              },
            }, notice)
          : null,

        // Status & Controls Card
        h('div', { style: cardStyle() },
          h('div', {
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '10px',
              flexWrap: 'wrap',
            },
          },
            h('div', null,
              h('div', { style: { fontWeight: 600, fontSize: '14px' } },
                isEnabled ? 'Routing through URnetwork' : 'Direct Internet Connection',
              ),
              h('div', { style: { fontSize: '12px', opacity: 0.72, marginTop: '2px' } },
                status?.authenticated
                  ? `Signed in${status.networkName ? ` · ${status.networkName}` : ''} (${status.tokenType === 'api_key' ? 'API key' : 'JWT'})`
                  : 'Not signed in',
              ),
            ),
            h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
              status?.authenticated
                ? (isEnabled
                    ? h('button', {
                        type: 'button',
                        style: buttonStyle('danger', Boolean(busy)),
                        disabled: Boolean(busy),
                        onClick: handleDisconnect,
                      }, busy === 'disconnect' ? 'Disconnecting…' : 'Turn Off')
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

          exitIp
            ? h('div', {
                style: {
                  marginTop: '12px',
                  paddingTop: '10px',
                  borderTop: '1px solid var(--border-color, rgba(127,127,127,0.2))',
                  fontSize: '13px',
                  display: 'flex',
                  gap: '16px',
                  flexWrap: 'wrap',
                },
              },
                h('span', null, h('strong', null, 'IP: '), exitIp.ip || 'unknown'),
                exitIp.country || exitIp.countryCode
                  ? h('span', null, h('strong', null, 'Location: '), [exitIp.city, exitIp.country || exitIp.countryCode].filter(Boolean).join(', '))
                  : null,
                h('span', null, h('strong', null, 'Latency: '), `${exitIp.latencyMs} ms`),
              )
            : null,
        ),

        // Auth Card (when not signed in)
        !status?.authenticated
          ? h('div', { style: cardStyle() },
              h('div', { style: { fontWeight: 600, fontSize: '14px', marginBottom: '10px' } }, 'Connect URnetwork Account'),
              h('div', { style: { display: 'flex', gap: '8px', marginBottom: '10px' } },
                h('button', {
                  type: 'button',
                  style: buttonStyle(authMode === 'apiKey' ? 'primary' : 'default'),
                  onClick: () => setAuthMode('apiKey'),
                }, 'API Key (Recommended)'),
                h('button', {
                  type: 'button',
                  style: buttonStyle(authMode === 'authCode' ? 'primary' : 'default'),
                  onClick: () => setAuthMode('authCode'),
                }, 'Auth Code'),
              ),
              h('form', { onSubmit: handleAuth, style: { display: 'flex', gap: '8px', alignItems: 'center' } },
                h('input', {
                  type: 'password',
                  value: credential,
                  onChange: (e) => setCredential(e.target.value),
                  placeholder: authMode === 'apiKey' ? 'Paste urn_... API key from ur.io' : 'Paste one-time Auth Code from ur.io',
                  style: inputStyle(),
                  autoComplete: 'off',
                }),
                h('button', {
                  type: 'submit',
                  style: buttonStyle('primary', Boolean(busy) || !credential.trim()),
                  disabled: Boolean(busy) || !credential.trim(),
                }, busy === 'auth' ? 'Signing in…' : 'Save'),
              ),
              h('div', { style: { fontSize: '12px', opacity: 0.7, marginTop: '8px' } },
                'Credentials are stored with 0600 permissions under $DSH_HOME and never exposed to shell env vars.',
              ),
            )
          : null,

        // Location Picker Card (when signed in)
        status?.authenticated
          ? h('div', { style: cardStyle() },
              h('div', {
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  marginBottom: '10px',
                  gap: '8px',
                  flexWrap: 'wrap',
                },
              },
                h('div', { style: { fontWeight: 600, fontSize: '14px' } }, 'Exit Location'),
                h('div', { style: { display: 'flex', gap: '8px' } },
                  h('button', {
                    type: 'button',
                    style: buttonStyle('default', Boolean(busy)),
                    disabled: Boolean(busy),
                    onClick: () => loadLocations(true),
                  }, 'Refresh'),
                  h('button', {
                    type: 'button',
                    style: buttonStyle('danger', Boolean(busy)),
                    disabled: Boolean(busy),
                    onClick: handleLogout,
                  }, busy === 'logout' ? 'Signing out…' : 'Sign Out'),
                ),
              ),

              h('input', {
                type: 'search',
                value: search,
                onChange: (e) => setSearch(e.target.value),
                placeholder: 'Search country or city (e.g. Germany, US, Netherlands)…',
                style: { ...inputStyle(), marginBottom: '10px' },
              }),

              h('div', {
                style: {
                  maxHeight: '320px',
                  overflowY: 'auto',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '6px',
                },
              },
                // Best Available row
                h('button', {
                  type: 'button',
                  disabled: Boolean(busy),
                  onClick: () => handleConnect(BEST_AVAILABLE, isEnabled && activeKey === 'best_available'),
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '9px 12px',
                    borderRadius: '7px',
                    border: activeKey === 'best_available'
                      ? '1px solid #2563eb'
                      : '1px solid var(--border-color, rgba(127,127,127,0.22))',
                    background: activeKey === 'best_available' ? 'rgba(37,99,235,0.12)' : 'transparent',
                    color: 'inherit',
                    cursor: busy ? 'not-allowed' : 'pointer',
                    textAlign: 'left',
                    fontSize: '13px',
                  },
                },
                  h('span', { style: { fontWeight: 500 } }, 'Best Available (Auto)'),
                  h('span', { style: { fontSize: '12px', opacity: 0.7 } },
                    activeKey === 'best_available' && isEnabled ? 'Active' : 'Select',
                  ),
                ),

                ...filteredLocations.map((loc) => {
                  const selected = activeKey === loc.key
                  return h('button', {
                    key: loc.key,
                    type: 'button',
                    disabled: Boolean(busy),
                    onClick: () => handleConnect(loc, isEnabled && selected),
                    style: {
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '8px 12px',
                      borderRadius: '7px',
                      border: selected
                        ? '1px solid #2563eb'
                        : '1px solid var(--border-color, rgba(127,127,127,0.22))',
                      background: selected ? 'rgba(37,99,235,0.12)' : 'transparent',
                      color: 'inherit',
                      cursor: busy ? 'not-allowed' : 'pointer',
                      textAlign: 'left',
                      fontSize: '13px',
                    },
                  },
                    h('span', null,
                      h('span', { style: { fontWeight: 500 } }, loc.name),
                      loc.countryCode
                        ? h('span', { style: { marginLeft: '6px', fontSize: '11px', opacity: 0.65 } }, loc.countryCode)
                        : null,
                    ),
                    h('span', { style: { fontSize: '12px', opacity: 0.7 } },
                      loc.providerCount ? `${loc.providerCount} providers` : (selected && isEnabled ? 'Active' : ''),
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
