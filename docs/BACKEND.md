# Backend: Herdr, agents and startup

Desk Server does not own terminals. A backend does, and today that is always [Herdr](https://herdr.dev). Everything Desk asks of it goes through one interface, `SessionBackend` in `packages/server/src/backend/sessionBackend.ts`. No code outside `packages/server/src/backend/` runs the `herdr` command on this Mac. (Fleet telemetry asks Herdr on *other* machines over SSH, which is not part of this.)

## Which Herdr

`backendMode` in `config.json` says who owns the Herdr that Desk talks to:

| Value | Meaning |
| --- | --- |
| `external` (default) | The user's own Herdr |
| `embedded` | The Herdr inside Desk.app, which Desk Server starts and keeps running |

Any other value stops the start with an error. No environment variable or command line option sets it, so a restart never switches it silently. A missing key means the mode this state folder used last, or `external` when there was none.

`paths.herdrBin` (or `DESK_HERDR_BIN`) is where the command is. Voice uses the same one, unless `voice.nativeCli.herdrBin` names another. In embedded mode voice always uses the embedded one.

## Embedded Herdr

Desk Server runs `herdr --session desk-embedded server` as its own process, apart from Desk Server. The user's default session is never used. A state folder other than `~/.desk-v2` gets a session name of its own.

Everything about it is in `embedded-herdr/` in the state folder:

| File | What it is |
| --- | --- |
| `backend.json` | `mode`, `pid`, `startTime`, `socket`, `session` and `version` of the running Herdr |
| `config.toml` | Herdr's settings, written at every start |
| `settings.json` | What the user chose in Desk |
| `bin/herdr-<version>` | A copy of the running version's command |
| `herdr.log` | What Herdr prints |

- **Restart of Desk Server:** Herdr and the agents keep running. The next server finds them again and starts nothing.
- **Crash of Herdr:** Desk starts it again after 1 second, then 2, 4, 8 and 16. After six starts without a run of a minute it gives up until the next refresh (below) or restart. Herdr then resumes the agents whose conversation it knows, which needs the agent hooks (below). It saves its state 5 seconds after a change, so what changed just before a crash can be lost.
- **Herdr is alive but silent:** Desk reports it and does nothing. It never ends a Herdr process, because agents may still work in it.
- **New version in Desk.app:** the old Herdr runs on, and Desk talks to it with the copied command. It is replaced when it ends.

`GET /api/health` has `embeddedHerdr` with `state` (`starting`, `running`, `backing_off`, `unresponsive`, `failed`), both versions, `restartNeeded`, `restarts`, `adopted` and `error`. Only this Mac gets it.

Agents in the embedded Herdr get the user's home, path, shell and language, and the rest from the login shell. Desk Server's own settings and keys do not reach them.

Herdr does not look for new versions of itself. It may fetch new rules for telling what an agent is doing; `PATCH /api/settings/backend` with `{"detectionRuleUpdates": false}` turns that off, on this Mac only.

## Live terminals

`/api/terminal/:paneId/ws` follows Herdr's own terminal stream (`herdr terminal session observe` or `control`), one per pane for all viewers. The stream only says that the screen changed. The screen itself is still read as text, so credentials are removed and private Spaces stay private. With a Herdr that speaks another protocol, or while a stream is down, Desk polls as before.

By default a viewer never changes the size of the terminal. An app that wants to sends:

| Message | Meaning |
| --- | --- |
| `{"type": "control", "cols": 120, "rows": 40}` | Set the size, or wait while another viewer has control. `"takeover": true` takes it |
| `{"type": "resize", "cols": 100, "rows": 40}` | A new size |
| `{"type": "release_control"}` | Give control up |

The answer, also after every change, is `control_state` with `role` (`controller`, `waiting`, `observer`), `generation`, `cols`, `rows`, `streaming` and sometimes a `reason`. When the controller leaves, the first waiting viewer gets control. When a program outside Desk takes the terminal, nobody does until a viewer asks again. Control is only about the size: every viewer that may type can still type. A remote device can only set the size of a pane it may type into.

## Refresh after sleep

`POST /api/system/refresh` looks at Herdr now instead of at the next try, and answers with `herdrOnline` and `refreshedAt`. Calls at the same time share one look. It gives a Herdr that failed new starts at most every 30 seconds.

## Agent hooks

Herdr can only resume a conversation when its hook is in the settings of Claude Code or Codex. Desk never installs it by itself, and offers this on this Mac only:

1. `GET /api/system/agent-hooks/claude` (or `codex`) shows every file with its full path and the changed lines, without credentials. It runs Herdr's installer on a private copy and changes nothing.
2. `POST /api/system/agent-hooks/claude/install` with `{"consent": true, "previewId": "..."}` makes that change. Status 409 means the files are no longer as shown.

## Helper scripts are optional

In external mode, if one of these scripts is in `paths.ffBinDir` or on `PATH`, Desk uses it. In embedded mode Desk never does, because they would act on the user's own Herdr. If not, Desk does the same through Herdr itself:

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

## Plain shell Spaces

`POST /api/spaces/create` with `{"label": "Scratch", "mode": "shell"}` opens a Space with a login shell and no agent, in `cwd` or else the home folder. The answer has `mode: "shell"` and the `paneId`. Label, folder and privacy rules are the same as for any other Space. `model` and `agent` are ignored, and a `brief` is refused, because nobody would read it.

This Mac and every paired device can type into plain shells, also into ones that Desk did not open: over `POST /api/terminal/:paneId/input` and the terminal WebSocket. In a shell pane (`agent` is `shell` or `unknown`):

- `!`, `ctrl+d` and `ctrl+z` are allowed. On an agent's pane they stay blocked for remote devices, because there they lead from the agent to a shell. Here the caller already has one, and `!` starts ordinary lines such as `! grep -q x file`.
- Escape sequences and other control characters inside `text` are refused, as everywhere.
- Just before Desk types for a remote device, it asks Herdr again what runs in the pane. When an agent has started there meanwhile, nothing is typed.

The Space of Desk itself, retired panes, and panes with an agent that Desk does not know take no input.

### Asking for a biometric check first

`requireBiometricForRemoteShell` is off by default. `PATCH /api/settings/security` with `{"requireBiometricForRemoteShell": true}` turns it on, and Desk keeps it in the `security` block of `config.json`. From then on a remote device needs a biometric proof to open a plain shell Space, and to type into a shell or set its size. Without a valid one the answer is 403 with a `reason`:

| `reason` | Meaning |
| --- | --- |
| `biometric_required` | No proof was sent |
| `biometric_invalid` | The proof is wrong, was used before, or is older than a minute |
| `hardware_key_required` | This device has no biometric key and has to be paired again |

A proof is made as follows: get `challengeId` and `nonce` from `POST /api/auth/challenge`, sign `challengeId:nonce:METHOD:path` with the biometric key, and send `X-Desk-Biometric-Challenge` and `X-Desk-Biometric-Signature`. It works once.

A terminal WebSocket takes its proof with the upgrade request (`GET` and its path) and then needs no more for as long as it is open, which is at most the 15 minutes of the session token. Without a proof it still shows the terminal, and answers input with an error.

A remote device needs a proof to turn the setting off too. This Mac never does.

## Stop all agents

`POST /api/system/stop-all-agents` with `{"confirmed": true, "requestId": "..."}` ends the agents that Herdr lists. It has the same access rules as every other change: this Mac, or a paired device.

1. Each agent gets ctrl+c up to six times, half a second apart, and exits as it would for a user.
2. If it is still there after that, Desk closes its pane. The last pane of a Space is replaced by a shell first, so no Space is lost.

These are left alone: the Space Desk Server runs in, a Space named `DESK` or like `deskWorkspaceLabel`, panes without an agent, and everything outside Herdr. Desk never signals a process. A remote device without an unlock does not reach private Spaces either, and no count mentions them.

The answer counts `stopped`, `forced` (part of `stopped`: the pane was closed), `protected` and `skipped`, and lists `errors` per pane. Status 409 means a stop is already running, 503 that Herdr did not answer, and 500 that at least one agent is still running.

## Startup

Before it opens its database, Desk Server takes a lock on the state folder (`desk-server.lock`) and then its ports. A second server on the same folder waits 5 seconds and then gives up, and has changed nothing. The system drops the lock when the process ends, so a crash leaves nothing to clean up. Until the server is ready its ports answer 503.

`GET /api/health` tells which server answered: `instanceId` (new at every start), `version` and `backendMode`.
