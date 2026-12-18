# Desk Agenda v2 (JND-125)

Agenda v2 replaces the mechanical Today's Agenda (every `~/scratch/*/index.html` from the last 7 days plus flat manual strings) with a two-level, source-agnostic agenda: **Objectives** with **Sub-Tasks**, each with a clickable detail body, links, status, horizon, rank and protection for human edits.

- **Desk owns the hierarchy and live sync.** Items live in the existing `~/.desk-v2/desk-v2.db` SQLite WAL file (table `agenda_items`), loaded once into memory and written through on every change. No extra daemon, file, or polling timer; snapshot refreshes read the agenda with zero disk I/O.
- **One Chief-of-Staff (CoS) Space per user curates it** by calling the stateless `desk-agenda` CLI against the local Desk Server.
- **`NEEDS YOU` stays automatic.** Live Herdr permission prompts, stale `agy` alerts, open `ask-jake` decisions and watched Linear items still come from the review queue in real time.
- **The scratch dashboard scan is off by default.** Set `"features": { "autoScanScratchArtifacts": true }` in `~/.desk-v2/config.json` to turn it back on.

## Data model

| Field | Notes |
|---|---|
| `id` | `agd-<12 hex>` (legacy review-queue tasks keep their `task-...` id) |
| `parentId`, `kind` | `null` / `objective`, or a parent objective id / `subtask`. Maximum depth 1; cycles and orphan parents are refused (409/404). At most 50 sub-tasks per objective. |
| `title` | 1-200 chars, single line, control characters refused, credentials masked, bidi stripped |
| `subtitle` | <= 300 chars, one-line rail preview |
| `detailsMarkdown` | <= 16 KB UTF-8, the clickable detail body. Omitted (`null`, with `hasDetails: true`) inside `DeskSnapshot.agenda`; fetch it from `GET /api/agenda/items/:ref`. |
| `status` | `open`, `in_progress`, `waiting`, `done`, `snoozed` |
| `horizon` | `today`, `this_week`, `later` |
| `priority`, `rank` | `high`/`normal`; integer rank (lower first) within a horizon |
| `owner`, `curator` | `user`/`agent`; curator name (`athena`, `command`, `user`) |
| `spaceId`, `spaceLabel` | workspace id (input accepts Space key, id or label); label resolved live |
| `links` | <= 12 of `{ id, label, kind: file|url|linear|space, target }` |
| `sourceRef` | stable external key (`linear:JND-21`, `vault:creator-strategy`, `meeting:2026-12-18-adyen`), unique, used for idempotent upserts |
| `userEditedAt` | stamped by every human edit |
| `dismissedAt` | tombstone set by a human dismissal |
| `local` | true when explicitly flagged, tied to or linking a sealed Space, or a file link matches `privacy.privatePathPatterns` (computed live) |

`DeskSnapshot.agenda` (optional) is `{ version: 2, openObjectiveCount, openSubtaskCount, items, truncated? }`: active objectives in order, each followed by its sub-tasks (done sub-tasks included), capped at 96 KB. It travels in full snapshots and `snapshot_delta` messages.

## Human edits win

- A **human** mutation (the Desk UI, any remote device, `--as-user`, or an API call with `actor: "user"` or no `actor`) stamps `userEditedAt`; a human dismissal also stamps `dismissedAt` on the item and its sub-tasks.
- An **agent** mutation (`actor: "agent"`, the CLI default, and always for `reconcile`) on a user-edited item never changes `title`, `status`, `priority`, `rank`, `horizon` or `parentId`, and never clears an explicit `local` flag, unless it passes `force: true`. Other fields (`subtitle`, `detailsMarkdown`, `links`, `space`, `curator`) are still updated, and new sub-tasks can still be added. The response says `skippedByUserOverride: true` and lists `protectedFields`, so the CoS sees what the user changed.
- A **tombstoned** `sourceRef` is never resurrected or deleted by an agent, even with `force`; agent upserts report `skippedTombstoned: true`. Only a human can restore (`PATCH {"dismissed": false}`, which also restores sub-tasks dismissed with it) or hard-delete it.
- An agent `remove` hard-deletes its own untouched items (with their sub-tasks) and refuses (409) when the item or a sub-task was user-edited (unless `force`) or tombstoned.

## HTTP API

Mounted on the local port (8765) and the remote Tailscale port (8766) behind the existing guard (local mutations need `Origin: http://127.0.0.1:<port>`; remote calls need a paired device). `:ref` is an item id or a URL-encoded `sourceRef`.

| Route | Purpose |
|---|---|
| `GET /api/agenda[?includeDone=1&includeDismissed=1]` | Ordered tree with details |
| `GET /api/agenda/items/:ref` | One item with details |
| `POST /api/agenda/items` | Create, or idempotent upsert by `id`/`sourceRef`. Body: `AgendaUpsertRequest` (`title`, `sourceRef`, `parent`, `subtitle`, `detailsMarkdown`, `status`, `horizon`, `priority`, `rank`, `space`, `curator`, `links`, `local`, `actor`, `force`). 201 when created. |
| `PATCH /api/agenda/items/:ref` | Edit fields, `parent` (`null` promotes to objective), `dismissed` (human only) |
| `DELETE /api/agenda/items/:ref[?hard=1&actor=agent&force=1]` | Human: dismiss (tombstone) or `hard=1` delete; agent: delete untouched items. Cascades to sub-tasks. |
| `POST /api/agenda/reconcile` | Local port only. Batch CoS sync, see below. |

Every change is published at once to both listeners' snapshots and over the WebSocket (no Herdr poll, no timer). Item bodies are capped at 128 KB, reconcile bodies at 4 MB.

### Reconcile

```json
{
  "curator": "athena",
  "pruneMissingAgentItems": true,
  "items": [
    { "sourceRef": "linear:JND-125", "title": "Ship Agenda v2", "priority": "high", "rank": 1,
      "detailsMarkdown": "...", "links": [{ "kind": "linear", "target": "JND-125" }], "space": "DESK" },
    { "sourceRef": "linear:JND-125#cli", "parentSourceRef": "linear:JND-125", "title": "CLI + docs" }
  ]
}
```

The whole payload is validated first (at most 300 items, unique `sourceRef`s, parents in the payload or already stored, depth 1); an invalid payload writes nothing. Objectives are then upserted before sub-tasks in one SQLite transaction. With `pruneMissingAgentItems`, this curator's agent-owned, never-user-edited, non-tombstoned items missing from the payload are marked `done` (never deleted); an objective is only closed when every active sub-task under it would be pruned too. Response: `{ ok, created, updated, unchanged, skippedUserEdited, skippedTombstoned, skippedConflicts, pruned }`. An item whose hierarchy a human reshaped (its parent is now a sub-task, or it would demote an objective that has sub-tasks) is skipped and counted in `skippedConflicts` rather than aborting the batch. Running the same payload twice reports everything `unchanged`.

## Privacy model

- `file` links pass `normalizePreviewInputPath` and `isDenylistedPreviewPath`: sealed paths (`.ssh`, `Health`, `Tax`, `.env*`, private keys, ...) and `..` traversal are refused with 403. Files matching user `privacy.privatePathPatterns` are accepted but make the item `local`.
- `url` links, and `linear` links that are not a bare issue key (`JND-125`), must be `http://` or `https://` after `sanitizeExternalUrl`; `javascript:`, `file:`, `data:` and the rest are refused.
- `local` is computed live from Spaces and fails closed, like `isSpacePrivateForRemote`: an item tied to or linking a Space that is sealed, or not live right now (closed, Herdr offline, just after a restart), counts as local until that Space is seen live and unsealed.
- An agent writing to a user-edited private item may refresh its `space` and `links` only while the item stays private; a change that would un-hide it is kept back and reported in `protectedFields` (unless `force`).
- `local` is also recomputed live for file links matching `privacy.privatePathPatterns`, so `local: false` can never un-hide such an item.
- A **locked remote caller** (`redactAgendaForRemote`, `redactAgendaItemLinksForRemote`): never sees `local` items, items tied to or linking a private Space, or sub-tasks of hidden objectives; gets file links stripped from every response (lists, single items, mutation results); cannot read (404) or mutate (403 `locked`) hidden items, with the upsert target resolved exactly as the write resolves it; cannot add file links, set `local`, target a private Space (including a sealed Space that is briefly absent), parent under a hidden objective, or dismiss, restore or delete an objective whose cascade would reach a hidden sub-task (in the 1.5.x bridge such an objective counts as local); and cannot call `reconcile`. Remote callers are always treated as humans.

## Desk 1.5.0 / 1.5.1 compatibility

- `DeskSnapshot.reviewQueue` and `/api/review-queue` keep their shape.
- Today's Agenda v2 objectives (`horizon: today`, not snoozed; done ones for 24 hours) appear in `reviewQueue` as `source: "manual"`, `kind: "task"` items, so 1.5.x clients show CoS objectives right away.
- `POST /api/review-queue` creates a user-owned `horizon: today` objective; `PATCH` (`open`/`done`/`dismissed`, `title`, `priority`) and `DELETE` (dismiss) act on that Agenda v2 item. These routes only reach items the bridge projects; sub-tasks and other objectives return 404 there.
- Legacy manual items in `review-queue.json` move into Agenda v2 once at startup, keeping their ids, so nothing is listed twice.

## `desk-agenda` CLI

`bin/desk-agenda` (symlink it into `~/.local/bin/desk-agenda`) runs `packages/server/dist/cli/deskAgenda.js` with Node, talks only to `http://127.0.0.1:${DESK_PORT:-8765}`, and keeps no state. Mutations default to `actor: "agent"`; `DESK_AGENDA_CURATOR` sets the default curator.

```sh
desk-agenda list [--json] [--all]
desk-agenda upsert --title "Ship Agenda v2" --source-ref linear:JND-125 --priority high --rank 1 \
  --space DESK --details-file notes.md --link linear:JND-125:JND-125 --link url:Spec:https://example.com/spec
desk-agenda upsert --title "CLI + docs" --parent linear:JND-125 --source-ref linear:JND-125#cli
desk-agenda update linear:JND-125 --status in_progress [--as-user] [--force]
desk-agenda done linear:JND-125#cli
desk-agenda remove linear:JND-125#cli [--as-user] [--hard]
desk-agenda reconcile --file today.json     # or --file - for stdin
```

Exit codes: 0 success (protected fields kept are reported on stderr), 1 request failed or server unreachable, 2 usage error (including unknown flags), 3 refused because the user edited or dismissed the item.

## Curation profiles

### Jake: ATHENA

ATHENA is the CoS Space at `~`. Morning, pickup and closeout passes build one reconcile payload with `"curator": "athena"` and `pruneMissingAgentItems: true`:

- **Linear**: issues assigned to or naming Jake that need action this week become objectives (`sourceRef: "linear:<KEY>"`, a `linear` link, the issue summary in `detailsMarkdown`); their open sub-issues or checklist steps become sub-tasks.
- **Vault**: active threads and project notes in `00 Command Centre` (pickups, `active-threads.md`, open decisions) become objectives (`vault:<slug>`) with `file` links to the notes.
- **Calendar**: today's meetings that need preparation become `horizon: today` objectives (`meeting:<date>-<slug>`), with prep steps as sub-tasks.
- **Spaces**: work running in a Herdr Space gets `space` set to that Space for a one-click jump, and `in_progress` while the Space is active.

ATHENA ranks Today's top objectives with `rank`, keeps `NEEDS YOU` items out of the agenda (they surface on their own), and treats `skippedByUserOverride` and `skippedTombstoned` as signals of what Jake changed.

### Nicki: Command

`Command` is Nicki's CoS Space on `agy`, working from her iCloud `Work Vault`. Its passes use `"curator": "command"`:

- **`00 Command Centre`**: today's priorities and open loops become objectives (`vault:command-centre/<slug>`) with `file` links to the notes.
- **`02_Projects`**: each active project becomes a `this_week` objective (`vault:projects/<project>`) with its next actions as sub-tasks.
- **Email and calendar**: replies and meetings that need her become `today` objectives (`mail:<thread-id>`, `meeting:<date>-<slug>`).
- **Spaces**: the `Command` Space and any project Spaces are attached with `space` for one-click jumps.

Because pruning is scoped by curator, ATHENA and Command can share one Desk Server without touching each other's items.
