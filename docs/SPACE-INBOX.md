# Space inbox, calendar and decision threads (JND-145)

## Settle is not Close

| | Settle | Close (the apps say Retire) |
| --- | --- | --- |
| Route | `POST /api/spaces/:key/settle` | `POST /api/spaces/:key/close` |
| Agent and terminal | Keep running, Herdr is not called | Closed |
| Comes back | By itself, or with `wake` | No |

A settled Space leaves the inbox of every connected app. It comes back when something is new compared with the moment it was settled:

- a new permission prompt or a new open decision
- the Space is blocked again, or for the first time
- an agent starts to work, or a turn ends
- a new agent message, more than 5 seconds after the settle

A Space that was settled in the middle of a turn does not wake for the lines of that turn, only when it ends. A failed Herdr read never wakes a Space. The rules are in `inbox/wakeRules.ts`.

## Calendar

Settling asks for an outcome: `finished`, `paused` or `dropped`. It writes one entry, from the start of this stretch of work until now. A Space that comes back and is settled again on the same day extends its entry; on a later day it gets a new one. Waking a Space keeps its history.

Settling as `finished` also marks the Space's [Agenda](AGENDA-V2.md) items `done`: those an agent owns, that no person edited or dismissed, and that are `open`, `in_progress` or `waiting`. An objective with a person's open sub-task stays open. A locked remote device that settles changes no item that is hidden from it. Waking the Space does not reopen them.

## Decision threads

`DeskSnapshot.decisionThreads` has one thread for each open ask-jake decision:

- `facts`: branch, working tree, diff, unpushed commits, pull request and CI. The server reads them itself from git and `gh`, every 2 minutes at most and only while a decision is open. A fact that cannot be read is left out. Private Spaces and folders are never read.
- `messages`: what the person asked and what the agent answered. A message never answers the decision. The answer of the agent is taken from the Space when its pane is quiet.
- `draft`: one unsent text per decision for all apps. The last writer wins and `revision` grows with every change, also when the draft is cleared. A decision that no live Space has counts as private. What is written while a decision is private is marked `local` and stays hidden from a locked remote device, also when the decision is public later. The same goes for every later draft of an app that could see that text.

The card with the question follows almost the same rule. A locked remote device gets it without its text, and cannot answer it, when it is marked private, or when the Space it names or the Space of the agent that asked is private. The one difference: a decision of a closed Space stays visible and can be answered.

## API

On both listeners, behind the usual `/api/*` checks. A locked remote device neither sees nor changes anything of a private Space.

| Route | Body | Purpose |
| --- | --- | --- |
| `POST /api/spaces/:key/settle` | `{outcome}` | Settle, or change the outcome of a settled Space |
| `POST /api/spaces/:key/wake` | none | Bring a settled Space back |
| `POST /api/spaces/:key/pin` | `{pinned}` | Pin or unpin. ATHENA is pinned until somebody unpins it |
| `GET /api/calendar?from=&to=` | | Entries that touch the range, at most 1000 |
| `PATCH /api/calendar/:id` | `{outcome}` | Change the outcome of an entry |
| `DELETE /api/calendar/:id` | | Remove an entry. Its Space stays as it is |
| `POST /api/decisions/:id/steer` | `{text, requestId}` | Send a message to the agent. The decision stays open |
| `POST /api/decisions/:id/draft` | `{text, clientId}` | Save the draft. Empty text clears it |

`DeskSnapshot.inbox` holds the pins, the settled Spaces and `calendarRevision`. When that number changes, an open calendar loads again.

Everything is stored in `desk-v2.db`, in the tables `space_inbox`, `calendar_entries` and `decision_threads`.
