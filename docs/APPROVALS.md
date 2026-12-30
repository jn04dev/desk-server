# Deferred Approvals Queue (JND-167)

A Space that asks for permission used to stop until somebody answered. Now Desk waits 5 minutes, cancels the prompt, keeps the exact command, and tells the Space to go on with other work. A person approves or dismisses the command later, on the Mac or the iPhone. Nothing in the queue ever runs by itself.

## What happens to a prompt

1. The PreToolUse guard asks for confirmation and writes a hint in `~/.desk-v2/pending-hook-approvals/`. Desk matches the hint to the prompt on screen by its confirm tag.
2. After `timeoutMs` on screen, Desk checks the command against the hard-deny rules and saves it (hidden, not yet approvable).
3. Desk sends one `Esc`, only if the same tag, screen and Herdr state are still there. It never sends `Yes` or `Enter`.
4. The result decides:
   - Cancelled: the item becomes `pending`, and the pane gets one line with its id (`DA-001`).
   - Somebody answered first, or the prompt changed: the item is removed and no key is sent.
   - Unclear: the item becomes `stale` and asks for a look in Terminal first.

A hard-denied command is cancelled too, but never queued. When the guard script crashes, takes too long or gives an answer that Desk cannot read, or when the queue cannot be saved, the prompt stays as it is. A guard that ends well and says nothing has no objection.

Two checks decide what is hard-denied, before a command is stored and again right before it runs:

1. **The guard script** (`approvals.guardScript`), the same PreToolUse guard that agents run under. It gets the exact command and folder, and it is the one that understands shell syntax. A deny refuses the command. No clear answer means that nothing is queued and nothing runs.
2. **A small built-in floor** (`hardDeny.ts`), which also holds without a guard script: `rm -r` of the home folder, the vault, `/` or a folder above them; force pushes; Microsoft 365 token folders and the Keychain; `api.supabase.com` and `supabase db push`; and calls to Desk's own approval routes. These are plain text checks without any shell parsing, so a quoted mention of such a command, for example in a commit message, is refused as well.

Only prompts with a confirm tag are deferred, so prompts of agy and prompts that did not come from the guard still wait for an answer.

## What happens on approval

Every command is approved or dismissed on its own, by a person who sees its exact text, its folder and any change of the git state. There is no way to approve several at once.

In this order: caller still allowed, built-in hard-deny rules, guard script, folder still there, git commit and branch unchanged, caller still allowed. Then the item is saved as `running`, and only then the command starts.

- **Once.** A second tap, or a tap on another device, gets `409`. After a restart a running item becomes `failed` ("result is unknown"); it is never started again.
- **Drift.** A new commit or another branch since the command was queued makes the item `stale`. In a folder without git, so does another folder that took its place. `allowStale: true` runs it after a review, on its own, and only while the folder is still in the state that was reviewed. `reviewedAt` says which state that was: the `updatedAt` of the item that the person looked at. It never helps when Desk cannot read the git state.
- **Exactly as asked.** The stored command runs unchanged through `zsh -c`, in its folder, with a small environment and no input. The shell reads no startup files such as `.zprofile`, so programs are found through the `PATH` that the server was started with. Commands in one folder run one after the other. When a command ends, whatever it left in the background is stopped, so do not queue something that must keep running, such as a dev server.
- **Not runnable.** A command that held a secret, or was too long for its hint (2048 characters), is shown but cannot run from Desk (`replayable: false`).

## When the Space closes

A `pending` item whose Space is gone is dismissed with the note `Space closed`, so it does not wait forever. This includes commands that were queued ahead of time. The Space is found by its workspace id, or by its label when no id was stored; an item that never had a known Space is left alone. It has to be missing from at least two good Herdr reads that are more than 60 seconds apart. A failed read starts the count again, and a read with no Space at all counts for nothing. `stale`, approved and finished items are not touched.

## What a person reads

Desk writes `title` and `plainSummary` from the command itself, never from what the agent says. It puts only plain words joined by `&&` into a sentence. For anything else the summary says to read the exact command. `category: "production"` marks pushes, merges, deploys, publishes and database tools, so the row can warn about them. It is a label, not a permission.

## API

On both listeners, behind the usual `/api/*` checks. A locked remote device neither sees nor acts on private items (`404`).

| Route | Purpose |
| --- | --- |
| `GET /api/approvals` | The queue, as in `DeskSnapshot.approvals` |
| `POST /api/approvals/defer` | Local port only. `{command, cwd, reason?, paneId?}`. `201` queued, `200` already waiting, `403` hard-denied |
| `POST /api/approvals/:id/approve` | `{allowStale?, reviewedAt?}`. `202` started or waiting for its folder, `409` stale, running or done |
| `POST /api/approvals/:id/dismiss` | Closes an item without running it |

`desk-defer-approval '<command>'` (symlink `bin/desk-defer-approval` into `~/.local/bin`) queues a command ahead of time and returns at once. It can queue, never approve.

## Config

`approvals` in `~/.desk-v2/config.json`:

| Key | Default | Meaning |
| --- | --- | --- |
| `timeoutMs` | `300000` | How long a prompt may wait |
| `guardScript` | `null` | Full path of `unified_guard.py`. Without it only the built-in rules apply, and the server warns at startup |
| `commandTimeoutMs` | `600000` | How long an approved command may run |

The queue is `~/.desk-v2/deferred-approvals.json` (`0600`, written to a temporary file and renamed). An unreadable file is moved aside, not deleted, and ids are never used again. When the last id cannot be read either, the next one is a much higher number.

## Known limits

- The local port trusts every program on this Mac, as it does for all of Desk. An agent could call the approve route with `curl`. The built-in floor refuses to queue such a command, but the guard must refuse it live.
- No check can see everything that a command will do: a variable, `$(...)`, an encoded address or a script file can hide it from both the floor and the guard. The person who reads the exact command and taps Approve is the real protection. Set `guardScript`; without it only the floor stands in front of that person.
- A queued command gets none of its Space's variables, so a command that needs one must have the value written out. The shell runs with `-u`: it stops with an error at a variable that is not set, instead of using it as empty text.
- Between the last look at the screen and the `Esc` there are a few milliseconds in which somebody could answer in Terminal. The `Esc` would then interrupt the Space; it cannot approve anything.
