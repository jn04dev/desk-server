# Backend: Herdr, agents and startup

Desk Server does not own terminals. A backend does, and today that is always [Herdr](https://herdr.dev). Everything Desk asks of it goes through one interface, `SessionBackend` in `packages/server/src/backend/sessionBackend.ts`. No other code runs the `herdr` command on this Mac. (Fleet telemetry asks Herdr on *other* machines over SSH, which is not part of this.)

## Which Herdr

`backendMode` in `config.json` says who owns the Herdr that Desk talks to:

| Value | Meaning |
| --- | --- |
| `external` (default) | The user's own Herdr |
| `embedded` | The Herdr inside Desk.app |

A missing key means `external`, and any other value stops the start with an error. No environment variable or command line option sets it, so a restart never switches it silently. For now the mode is only stored and reported: both values use the `herdr` at `paths.herdrBin`.

`paths.herdrBin` (or `DESK_HERDR_BIN`) is where the command is. Voice uses the same one, unless `voice.nativeCli.herdrBin` names another.

## Helper scripts are optional

If one of these scripts is in `paths.ffBinDir` or on `PATH`, Desk uses it. If not, Desk does the same through Herdr itself:

| Script | Without it |
| --- | --- |
| `ff-neon-lead` | Desk creates the Space and starts an installed agent in it |
| `ff-herdr-order` | Desk renames and orders Spaces |
| `ff-neon-handover` | Desk starts the same kind of agent in a new tab, tells it to read the handover file, and closes the old tab only after that worked |

A script that is there but fails is not tried again the other way.

## Which agent a new Space gets

`GET /api/spaces/agents` lists the installed agents, the default first: Antigravity (`agy`), Claude Code (`claude`), Codex (`codex`). Desk looks on `PATH`, in the usual install folders, and then on the `PATH` of the login shell. Where a wrapper command is installed (`atg`, `cld`, `cdx`), Desk starts the agent through it.

`POST /api/spaces/create` takes an optional `agent`. Without one, the model decides, and otherwise the default agent. `gemini-4-neon-xhigh` counts as no choice, because the apps always send it. A choice that is not installed is refused before anything is created.

An agent that first wants a sign-in or a trusted folder keeps its Space. The answer then has `needsAttention: true` and says what to do, and Desk does not type the brief into that screen.

## Stop all agents

`POST /api/system/stop-all-agents` with `{"confirmed": true, "requestId": "..."}` ends the agents that Herdr lists. It has the same access rules as every other change: this Mac, or a paired device.

1. Each agent gets ctrl+c up to six times, half a second apart, and exits as it would for a user.
2. If it is still there after that, Desk closes its pane. The last pane of a Space is replaced by a shell first, so no Space is lost.

These are left alone: the Space Desk Server runs in, a Space named `DESK` or like `deskWorkspaceLabel`, panes without an agent, and everything outside Herdr. Desk never signals a process. A remote device without an unlock does not reach private Spaces either, and no count mentions them.

The answer counts `stopped`, `forced` (part of `stopped`: the pane was closed), `protected` and `skipped`, and lists `errors` per pane. Status 409 means a stop is already running, 503 that Herdr did not answer, and 500 that at least one agent is still running.

## Startup

Before it opens its database, Desk Server takes a lock on the state folder (`desk-server.lock`) and then its ports. A second server on the same folder waits 5 seconds and then gives up, and has changed nothing. The system drops the lock when the process ends, so a crash leaves nothing to clean up. Until the server is ready its ports answer 503.

`GET /api/health` tells which server answered: `instanceId` (new at every start), `version` and `backendMode`.
