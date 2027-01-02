# tunn-sh-chat

Minimal, Chat-only Web UI and local Bun server for coding agents running inside a [`tunn.sh`](https://tunn.sh)-managed terminal multiplexer.

`tunn-sh-chat` contains **zero multiplexer-specific glue code**. It talks exclusively to `tunn.sh`'s local Unix control socket (`$TUNN_STATE/daemon.sock`) over `/ext/app/v1/muxer/*` (registering liveness and port via `POST /v1/ext`) and reuses [`ovis-sh/ovis`](https://github.com/ovis-sh/ovis)'s MIT-licensed `packages/agents/` and `packages/wire/` parser layer to read local session transcripts directly from disk.

## Install as a `tunn.sh` Extension

`tunn-sh-chat` is published as a single-file `#!/usr/bin/env bun` extension bundle (`tunn-chat`) with an unsigned v2 `manifest.json` on GitHub Releases.

**Prerequisites:**
- [`bun`](https://bun.sh) (`>= 1.4.0`) installed and available on `PATH`
- `tunn-app` installed (`tunn extension install app`) to expose multiplexer tabs over `/ext/app/v1/muxer/*`

```bash
# Install from GitHub Releases
tunn extension install wsxiaoys/tunn-sh-chat

# Upgrade to the latest published release
tunn extension upgrade chat
```

### Local Extension Development

Build the self-contained single-file bundle (`dist/tunn-chat` + `dist/manifest.json`) and install it locally into `tunn`:

```bash
bun install
bun run bundle
tunn extension install ./dist/tunn-chat
```

## Quick Start (Run Directly)

```bash
bun install
bun run build
bun run start
```

By default, the server binds strictly to loopback (`127.0.0.1:7318`), making it reachable across your `tunn.sh` room at `http://<node>.tunn:7318` without extra port forwarding.

### Standalone Compiled Binary

```bash
bun run compile
./dist/tunn-sh-chat --port 7318
```

## CLI Commands, Flags & Environment Variables

| Command / Flag | Env var | Default | Description |
| --- | --- | --- | --- |
| `version`, `--version`, `-v` | — | — | Print `tunn-chat <version>` and exit `0` |
| `--port`, `-p` | `TUNN_CHAT_PORT` | `7318` | Loopback port (`0` for ephemeral port) |
| `--host` | `TUNN_CHAT_HOST` | `127.0.0.1` | Bind address (loopback by default) |
| `--sock` | `TUNN_DAEMON_SOCK` | Auto-discovered | Path to `tunn.sh` `daemon.sock` |
| `-h`, `--help` | — | — | Show CLI usage |

### `daemon.sock` Discovery Order

1. `--sock <path>` or `TUNN_DAEMON_SOCK`
2. `$TUNN_STATE/daemon.sock`
3. `$XDG_STATE_HOME/tunn.sh/daemon.sock` (fallback `~/.local/state/tunn.sh/daemon.sock`)

## Embed Mode

Append `?embed=1` (and optionally `?theme=dark` or `?theme=light`) to any pane URL to hide the sidebar and outer top bar for chromeless embedding (for example, inside `tunn.sh`'s standalone WebView):

```
http://<node>.tunn:7318/pane/<id>?embed=1&theme=dark
```

## Upstream Ovis Parser Sync

Runtime agent/wire parsers live unmodified under `vendor/ovis/packages/{agents,wire}/` with pinned provenance in `vendor/ovis/UPSTREAM.json` and license attribution in `THIRD_PARTY_NOTICES.md`.

To refresh or bump the pinned upstream commit:

```bash
bun run sync:ovis
# or pin a specific commit SHA:
./scripts/sync-ovis.sh <commit-sha>
```

Do not hand-edit files inside `vendor/ovis/` so upstream parser updates stay a clean one-command sync.

## Development

```bash
bun run typecheck   # TypeScript type checking
bun test            # Unit + Unix-socket + transcript + HTTP/SSE + bundle tests
bun run build       # Build minimal React Web UI -> web/dist/
bun run bundle      # Build single-file #!/usr/bin/env bun bundle -> dist/tunn-chat + dist/manifest.json
bun run compile     # Build standalone executable -> dist/tunn-sh-chat
```
