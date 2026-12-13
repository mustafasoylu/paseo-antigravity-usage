# paseo-antigravity-usage

Automatic, cached Google Antigravity CLI (`agy`) quota reporting plugin for [Paseo](https://paseo.sh).

## Why

Paseo's built-in `antigravity` usage source sets `refresh: "manual"`, so quota stays in `not_fetched` until you manually click Refresh in the Plan usage view (and `list_profiles` receives stale or missing quota data for Antigravity profiles).

This server-only plugin registers an automatic usage source labelled **Antigravity (Auto)** for the `antigravity` provider with:

- **20-minute daemon cache TTL** (`cacheTtlMs`) and zero idle background polling.
- **Fast CLI path**: runs `agy usage --json` and falls back to `agy -p /usage --output-format json` on older `agy` releases (`1.5.1`+) within a single 18-second shared timeout budget. Neither consumes model tokens.
- **In-flight deduplication** so concurrent UI / `list_profiles` checks invoke `agy` once.
- **Rate-limit backoff** (`5m -> 15m -> 30m -> 60m` with jitter) using Paseo's `retryAt` contract.
- **Reload-safe discovery**: honors custom `agents.providers.antigravity` binary/env configuration in `~/.paseo/config.json` and falls back to `PATH` / standard install directories (`~/.local/bin/agy`, `/opt/homebrew/bin/agy`, `/usr/local/bin/agy`), always forwarding the discovered `ANTIGRAVITY_HOME`.
- **Zero client bundle**: Paseo renders the Plan usage card, sidebar pins, mobile UI, and `paseo usage` CLI natively.

## Requirements

- Paseo `>= 0.21.1` with plugins enabled (`pluginsEnabled: true` in `~/.paseo/config.json`)
- Antigravity CLI (`agy >= 1.5.1`) installed and signed in with a Google account on the daemon host (start `agy` or run `agy login` in a desktop session)

## Installation

From GitHub:

```bash
paseo plugin install github:mustafasoylu/paseo-antigravity-usage
```

Or from a local checkout:

```bash
git clone https://github.com/mustafasoylu/paseo-antigravity-usage.git
paseo plugin install /absolute/path/to/paseo-antigravity-usage
```

Verify:

```bash
paseo plugin ls antigravity-usage
paseo usage ls
```

## Seeing quotas in the Paseo UI

1. Open **Plan usage** (click the usage summary at the bottom of the left sidebar, or open Settings).
2. Under **Options (sliders icon) → Host**, select the host where this plugin is installed.
3. The automatic card appears as **Antigravity (Auto)**. Under **Options → Sources**, you can uncheck Paseo's built-in manual **Antigravity** card so only the automatic card is shown.
4. If you have customized sidebar pins before, click **Pin** on `Gemini · Weekly` or `Gemini · 5h` inside the **Antigravity (Auto)** card to show live meters in the bottom-left sidebar.

## Development

```bash
npm install
npm run typecheck
npm test
```

## License

MIT
