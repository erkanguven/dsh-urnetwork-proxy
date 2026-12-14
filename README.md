# dsh-urnetwork-proxy

URnetwork proxy controller plugin for DeepSeek Harness (`DSH 0.3.0+`), part of the [`erkanguven/deepseek-harness-docker`](https://github.com/erkanguven/deepseek-harness-docker) ecosystem.

## Features

- **Native DSH sidebar panel:** Turn On / Turn Off, **Rotate IP**, searchable **Exit Location** grid with `★` favorites and recent chips, live **Exit IP + country/ISP** check (`https://ipinfo.io/json` with `https://www.cloudflare.com/cdn-cgi/trace` fallback), live traffic/active-connection counters, and remaining URnetwork balance.
- **Zero-restart country switching:** Pairs with the fail-closed local proxy bridge (`127.0.0.1:3089`) in [`erkanguven/deepseek-harness-docker`](https://github.com/erkanguven/deepseek-harness-docker) so DSH, Magpie, Chromium (`dsh-ego-browser`), and shell tools switch countries live without restarting the container, cutting stale tunnels on mode/country switches.
- **Direct control plane:** Connects directly to `https://api.bringyour.com` bypassing the local proxy bridge (no deadlock). All `/api/dsh-urnetwork-proxy/*` routes enforce DSH `webServer` peer admission.
- **Auth & auto-seeding:** Supports `urn_...` API keys (including `DSH_URNETWORK_API_KEY` / `_FILE` container seeding) and one-time Auth Codes (automatically exchanges for a persistent `"dsh-urnetwork-proxy"` API key, stored `0600` under `$DSH_HOME/data/dsh-urnetwork-proxy/`).
- **Free & Pro plan aware:** Keeps the active hosted proxy client cached on disconnect, and automatically cleans up local or orphaned `dsh-urnetwork-proxy` clients on `client_limit_exceeded` (HTTP 402).

## Ecosystem

- **Main Hub:** [`erkanguven/deepseek-harness-docker`](https://github.com/erkanguven/deepseek-harness-docker)

