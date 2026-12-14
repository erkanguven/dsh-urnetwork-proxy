# dsh-urnetwork-proxy

URnetwork proxy controller plugin for DeepSeek Harness (`DSH 0.3.0+`).

## Features

- Native DSH sidebar panel: **Turn On / Turn Off**, searchable **Exit Location** selector, and live **Exit IP** check (`https://ur.io/ip`).
- Connects directly to `https://api.bringyour.com` bypassing the local proxy bridge (no deadlock).
- Supports `urn_...` API keys (recommended) and one-time Auth Codes (stored `0600` under `$DSH_HOME/data/dsh-urnetwork-proxy/`).
- Free-plan & Pro-plan aware switching: keeps the active hosted proxy client cached on disconnect, and automatically releases the previous client on `client_limit_exceeded` (HTTP 402) when switching countries on Free accounts.
- Designed to pair with the fail-closed local proxy bridge (`127.0.0.1:3089`) in [`erkanguven/deepseek-harness-docker`](https://github.com/erkanguven/deepseek-harness-docker) so DSH, Magpie, Chromium (`dsh-ego-browser`), and shell tools switch countries live without restarting the container.
