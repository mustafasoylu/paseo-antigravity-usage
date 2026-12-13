Reports Google Antigravity CLI subscription quotas automatically in Paseo, with a 20-minute cache so Plan usage cards, sidebar summaries, and agent profile lookups stay populated without manual refresh clicks.

## How it works

Paseo's built-in Antigravity usage source uses manual refresh and starts in a not-fetched state until you click Refresh. This server-only plugin registers an automatic usage source labelled Antigravity (Auto) that queries your locally installed `agy` CLI on demand, caches each successful result for 20 minutes, deduplicates concurrent fetches, and backs off automatically (5, 15, 30, and 60 minutes with jitter) if the quota endpoint returns a rate limit.

The plugin runs `agy usage --json` first and falls back to `agy -p /usage --output-format json` for older CLI versions within a single shared timeout budget. Both commands consume zero model tokens.

## Setup

Enable plugins on the Paseo daemon (`pluginsEnabled` in Paseo settings). Install the Antigravity CLI (`agy` 1.5.1 or later) on the daemon host and complete sign-in with your Google account by starting `agy` (or running `agy login`) in a normal desktop session rather than over SSH, where `agy` uses a separate token store. Requires Paseo 0.21.1 or later on macOS, Linux, or Windows.

In Paseo's Plan usage view, the card appears as Antigravity (Auto) on hosts where the plugin is installed. You can hide the built-in manual Antigravity card under Plan usage options and pin the Gemini 5h or Weekly windows to the sidebar.

## Data, permissions, and limits

The plugin runs as a daemon-side server plugin only and adds no client UI code. It reads the local Antigravity CLI binary, optional `agents.providers.antigravity` command and environment settings from Paseo's `config.json`, and the Antigravity home directory (`ANTIGRAVITY_HOME` or `~/.gemini/antigravity-cli`) to discover the signed-in installation, then executes `agy` with your existing sign-in. The plugin makes no direct network requests of its own and stores no credentials. Each cache-expired fetch causes `agy` to query Google's Antigravity quota endpoint; no background timer polls when Paseo is idle. API-key sign-ins (`GEMINI_API_KEY`) have no subscription quota and report as unavailable.
