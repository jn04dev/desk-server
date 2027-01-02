# Desk Server

Backend daemon and schema package for orchestrating terminal-based AI coding agents, Live Voice sessions, and native iOS/macOS companion clients (`desk-os`) over Tailscale.

## Features

- **Effect-based Node.js backend (`@desk-v2/server`, `@desk-v2/schema`)**: Strongly typed HTTP and WebSocket API backed by SQLite state storage and schema-validated snapshots.
- **Herdr terminal bridge**: Discovers live workspaces, tabs, and agent panes (`agy`, `claude`, `codex`), streams live terminal output, routes chat prompts and permission approvals, and supports one-tap workspace rollover.
- **Works with plain Herdr**: Finds the installed agents, creates, renames and orders Spaces, and hands them over without any helper script. One request stops all agents. See [docs/BACKEND.md](docs/BACKEND.md).
- **Project registry**: One small hand-written file names your real projects, so the File Map groups their folders, skips scratch noise and gives every project a share of the list. See [docs/PROJECTS-REGISTRY.md](docs/PROJECTS-REGISTRY.md).
- **Tiered agent memory**: Searches past Claude Code, Codex and Antigravity sessions and keeps Zstd copies on a drive you choose. Off until you turn it on. See [docs/MEMORY.md](docs/MEMORY.md).
- **Deferred Approvals Queue**: Cancels a command prompt nobody answers within 5 minutes, keeps the exact command for a later one-tap approval, and lets the Space go on. See [docs/APPROVALS.md](docs/APPROVALS.md).
- **Space inbox, calendar and decision threads**: Settle a finished Space out of the inbox without closing it, keep a calendar of the work, and talk with an agent about an open decision before answering it. See [docs/SPACE-INBOX.md](docs/SPACE-INBOX.md).
- **Attendance**: Tells the phone when somebody is at a Mac that runs Desk, so it does not ring for what the Mac already shows. See [docs/ATTENDANCE.md](docs/ATTENDANCE.md).
- **Space groups**: Named groups in the left rail. Desk and agents sort new Spaces into them (`bin/desk-group`), and a choice that a person made always wins. See [docs/SPACE-GROUPS.md](docs/SPACE-GROUPS.md).
- **Gemini Live voice**: `voice.gemini` in `config.json` sets `voiceName` (Aoede, Zephyr, Puck, Kore, Fenrir, Leda, Orus or Charon) and `vad` (`startSensitivity` and `endSensitivity`: `low` or `high`; `prefixPaddingMs`; `silenceDurationMs`). `speakingRate` (`relaxed`, `normal`, `brisk` or `fast`) sets how fast it talks. A client may ask for another of these voices or rates per call. During a call Gemini can propose work for the agent of any public Space (`dispatch_work`) and look up how it is going (`check_space_status`). A proposed task is shown on a card and reaches the agent only after the owner taps Approve within a minute; the server holds the text, so a client can only approve or cancel it. What was said is saved in the feed of the Space, never for a private one.
- **Completion events**: `GET /api/events/completions` is a server-sent event stream (`event: completion`) that tells paired companions when an agent in a public Space finishes work. Missed events are not sent again after a reconnect.
- **Live Voice and CAM++ speaker gate**: Bidirectional audio bridge (`packages/audio-bridge`) with echo guarding, live pane tailing, and local ONNX CAM++ owner speaker verification (`bin/desk-voice-enroll`).
- **Local admin and device pairing UI**: Minimal self-contained HTML admin page served strictly on `127.0.0.1` for generating one-time QR pairing codes, managing paired devices, and inspecting daemon health.
- **ATHENA Fast Index**: Optional local SQLite FTS5 Markdown indexer (`scripts/athena-indexer.py`) with Darwin no-hydration guards (`setiopolicy_np`), bi-temporal fact tracking, and fail-closed privacy filtering.
- **Dual-port Tailscale security model**: Local control plane on `127.0.0.1:8765` and a hardened remote port on `127.0.0.1:8766` designed to sit behind `tailscale serve` HTTPS with paired Bearer device auth and server-side redaction of sealed paths and secrets.

## Requirements

- Node.js `>= 24.0.0`
- pnpm `10+`
- Python `3.9+` (optional, for the ATHENA Markdown indexer and file-size guard)
- macOS with Swift toolchain (optional, for building `packages/audio-bridge` native audio routing)

## Quickstart

```bash
pnpm install --frozen-lockfile
pnpm build
```

Run in demo mode with synthetic fixtures (no live Herdr session required):

```bash
bin/desk-server --port 8765 --demo
```

Run against a live local environment:

```bash
bin/desk-server --port 8765
```

Open `http://127.0.0.1:8765/` on the host machine to inspect status and generate a one-time QR pairing code for your iOS or macOS client.

## Configuration

Desk Server reads configuration from `~/.desk-v2/config.json` (or `DESK_V2_STATE_DIR/config.json`) and environment variables.

| Environment Variable | Purpose | Default |
| --- | --- | --- |
| `DESK_V2_HOST` | Loopback bind address | `127.0.0.1` |
| `DESK_V2_PORT` | Local HTTP/WS port | `8765` |
| `DESK_V2_STATE_DIR` | Runtime state, SQLite DB, and pairing records | `~/.desk-v2` |
| `DESK_SEATS_DIR` | Handover state directory for rollover | `~/.desk-server/seats` |
| `DESK_SCRATCH_DIR` | Scratch artifact directory | `~/scratch` |
| `DESK_VAULT_DIR` | Optional Markdown vault root for ATHENA indexing | unset |
| `DESK_HERDR_BIN` | Path to the `herdr` CLI binary | `herdr` |
| `DESK_FF_BIN_DIR` | Optional helper scripts directory | `~/.local/bin` |
| `DESK_LINEAR_TEAM_KEY` | Personal Linear team key for write-scoped staging | `DESK` |
| `DESK_LINEAR_WATCH_NAMES` | Comma-separated names to watch in shared Linear issues | viewer first name |
| `DESK_LICENSE_ROUTER_DIR` | Optional license router config directory | `~/.config/license-router` |
| `DESK_MAC_RELEASE_DIR` | Local directory for verified macOS update manifests | `<stateDir>/releases/mac` |
| `ATHENA_ENTITIES_JSON` | Optional JSON file defining custom ATHENA vault dirs, cards, and entity rules | built-in generic defaults |
| `ATHENA_EXTRA_DENIED_DIRS` | Comma-separated extra directory names excluded from ATHENA indexing | unset |

`backendMode` in `config.json` (`external` or `embedded`) says whose Herdr Desk uses: see [docs/BACKEND.md](docs/BACKEND.md#which-herdr).

The `approvals` block of `config.json` sets the approval timeout and the guard script: see [docs/APPROVALS.md](docs/APPROVALS.md#config).

### Custom ATHENA Entities (`ATHENA_ENTITIES_JSON`)

List your own vault folders, entity path rules and dossier cards in `~/.desk-v2/athena-entities.json`, or in the file `ATHENA_ENTITIES_JSON` names. The indexer does not run without one: the built-in list holds example names, and an index built from them would stop refreshing your real folders while old results kept coming back.

```json
{
  "curated_vault_dirs": ["00 Command Centre", "02 My Company", "07 Knowledge"],
  "extra_denied_segments": [".private-tokens"],
  "card_specs": [
    { "key": "acme", "display": "Acme Corp", "kind": "entity", "entity": "acme", "aliases": ["acme", "acme corp"] }
  ],
  "entity_path_rules": [
    { "entity": "acme", "prefixes": ["02 acme/"], "contains": ["/acme/"] }
  ]
}
```

`06 Work Projects` is always included. Review rounds, gate runs, build output, `checkpoint-history` and dated backups are skipped, and a folder named `08 Personal` is refused wherever its name appears in a path, both when indexing and when answering.

### Searching with `athena-q`

```bash
clang -O2 -Wall -Wextra -Werror -o athena-q tools/athena-q/athena-q.c tools/athena-q/athena_direct.c -lsqlite3
athena-q "words from the question"          # ranked by any word; five notes
athena-q --full --lane logs,oracles "words" # ten results from other lanes
athena-q --open "<handle from a hit>"
```

Each note is in one lane: `notes` (searched by default), `logs` (project logs, daily notes, transcripts), `oracles`, or `history` (superseded and archived). A reply's `hidden` field counts better-ranked notes in lanes you did not search, and `index_warning` appears when the index is not being refreshed. If Desk Server cannot be reached, `athena-q` reads `~/.athena/index.db` directly and marks the reply `"source":"index-file"`.

## Packages and Scripts

- `packages/schema`: Frozen Effect `Schema` definitions for snapshots, WebSocket frames, Linear roadmaps, and macOS release manifests.
- `packages/server`: Hono + Effect HTTP/WS server, SQLite store, Herdr adapters, privacy guard, and Live Voice hub.
- `packages/audio-bridge`: Swift CoreAudio loopback and capture bridge for macOS Live Voice.
- `scripts/athena-indexer.py` & `scripts/athena_extract.py`: Incremental SQLite FTS5 Markdown indexer with privacy and secret filters.
- `bin/desk-server` & `bin/desk-voice-enroll`: Daemon launcher and local CAM++ speaker enrollment CLI.
- `bin/desk-group`: Lets an agent put its Space into a group.
- `bin/desk-server-pair` & `bin/desk-companion-sync`: Terminal pairing, and optional feed and Agenda sync with an always-on Linux host ([runbook](docs/headless-linux-pi.md)).

## Development and Testing

```bash
pnpm build
pnpm typecheck
pnpm test
```

## Security

See [SECURITY.md](SECURITY.md) for the security architecture and vulnerability reporting instructions.

## License

MIT. See [LICENSE](LICENSE).
