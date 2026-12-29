# Tiered agent memory

Keeps past agent sessions searchable inside a storage budget. It is **off** until turned on in the Desk app's settings.

## Tiers

| Tier | What it is | Where | Default limit |
| --- | --- | --- | --- |
| Hot | The raw transcripts the agent tools wrote themselves. Desk reads them and never changes them. | `~/.claude/projects`, `~/.codex/sessions`, `~/.gemini/antigravity-cli/brain` | 14 days, 10 GB |
| Warm | A SQLite FTS5 index of what you and the model said, plus a short digest of each session. | `<stateDir>/memory/memory.db` | 4 GB |
| Cold | A Zstd copy of each transcript that has left the hot tier. | The folder you choose | 50 GB |

The engine runs every 10 minutes on the local listener. A large first run is split into passes of 256 MB.

## Rules

- **Originals.** Desk never deletes, moves or edits a file of Claude Code, Codex or Antigravity. Hot limits therefore do not free disk space: they decide which sessions are archived.
- **Running sessions.** A session in a pane, or written in the last 30 minutes, is never archived or removed.
- **Archive drive.** Desk creates the archive folder only when you choose it, and marks it. If the drive is unmounted, or the folder or its marker is gone, archiving waits. The folder must be new, empty or already marked, and cannot be in a cloud-synced folder.
- **Warm limit.** The oldest full text is dropped first, and only text that can be read again from the archive or the original. Digests stay, so the session is still found.
- **Cold limit.** Desk removes its own archives only: those whose original still exists first, then the oldest. **A removed archive whose original is already gone cannot be recovered.** Its digest stays searchable.
- **Privacy.** Tool output is not indexed. Credentials are redacted. A session that ran in a sealed folder, or whose tool was given a path inside one, is neither indexed nor archived. That includes a `.env` file inside a sealed folder; a `.env` file anywhere else does not seal a session, unless one of your own privacy patterns names it. Paths are checked with `..` resolved and links followed, and one that cannot be followed counts as sealed. A Codex patch counts too: the files its headers name, and the files Codex records as changed. Where a patch is inside a script and it is unclear what it touches, the session counts as sealed. Other paths written inside a shell command are not read. A folder named like a sealed one (`health`, `tax`, `payroll`) counts anywhere, inside a code project too. When the privacy rules change, stored sessions are hidden until they have been checked again, from the original, or from an archived copy of the same version that was indexed. A session with any file that cannot be checked that way, or that has a new or changed file not yet read, stays hidden and is not archived. A file is first seen on the next pass, about every 10 minutes.
- **Turning it off** stops indexing. What was indexed and archived stays.

## Limits

- Antigravity keeps most of a conversation's bulk in `conversations/*.db`, step output, logs and media. Only its transcript is indexed and archived.
- Claude subagent transcripts are archived but not indexed.
- Archived transcripts are not opened from the app: search shows where each one is.

## API

| Endpoint | Purpose |
| --- | --- |
| `GET /api/memory/stats` | Size, session count and limit of each tier; archive folder state |
| `GET /api/memory/search?q=&provider=&limit=` | Search; `provider` is `claude`, `codex` or `agy` |
| `GET /api/memory/settings` | Settings |
| `PATCH /api/memory/settings` | `enabled`, `hotDays`, `hotCapMb`, `warmCapMb`, `coldCapMb`, `coldRoot` (local port only) |

A remote caller needs a paired device with local access unlocked.
