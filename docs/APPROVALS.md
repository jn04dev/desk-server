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

Hard-denied are: force pushes, `supabase db push`, resets of the linked database, calls to `api.supabase.com`, reads of sign-in tokens and keys, calls to Desk's own approval routes, and deletes of a whole protected folder (home, vault, `/`). A recursive delete is also refused when Desk cannot tell what it would hit, for example `rm -rf "$DIR"`, `rm -rf {a,b}`, `cd "$DIR" && rm -rf *`, or a delete that follows `ln` in the same command. The Space is told to name each path in full.

Desk refuses too much rather than too little. It looks for `$` and for forbidden commands inside quotes as well, because it cannot be sure what the program does with that text. So `psql -c 'SELECT $$ok$$'` and a one-line commit message that quotes `supabase db push` are refused. SQL like this belongs in a file.

Only prompts with a confirm tag are deferred, so prompts of agy and prompts that did not come from the guard still wait for an answer.

## What happens on approval

In this order, for every command: caller still allowed, built-in hard-deny rules, guard script, folder still there, (Bulk Approve only) classification read again, git commit and branch unchanged, caller still allowed. Then the item is saved as `running`, and only then the command starts.

- **Once.** A second tap, or a tap on another device, gets `409`. After a restart a running item becomes `failed` ("result is unknown"); it is never started again.
- **Drift.** A new commit or another branch since the command was queued makes the item `stale`. In a folder without git, so does another folder that took its place. `allowStale: true` runs it after a review, on its own, and only while the folder is still in the state that was reviewed. `reviewedAt` says which state that was: the `updatedAt` of the item that the person looked at. It never helps when Desk cannot read the git state.
- **Exactly as asked.** The stored command runs unchanged through `zsh -c`, in its folder, with a small environment and no input. The shell reads no startup files such as `.zprofile`, so programs are found through the `PATH` that the server was started with. Commands in one folder run one after the other. When a command ends, whatever it left in the background is stopped, so do not queue something that must keep running, such as a dev server.
- **Not runnable.** A command that held a secret, or was too long for its hint (2048 characters), is shown but cannot run from Desk (`replayable: false`).

## Bulk Approve

`bulkEligible` is an allowlist. It is true only when Desk can read the whole command and every part is a known local action: deleting inside the work folder, `~/scratch` or `/tmp`; making, moving and copying files there without overwriting one; showing ordinary project files; Homebrew installs; and, only in the work folder, local git work, a push of named, non-live branches, package installs, and the package scripts `build`, `test` and `lint`.

Not eligible, because it can throw away work that was never committed: `git reset --hard`, `git clean` without `-n`, `git restore` (except `--staged`), `git checkout` of files, and `git rm -f`.

Not eligible, because the text does not say for certain what happens: a `cd` out of the work folder or before a join other than `&&`, a path with `..`, a glob that is not the last part of a path or not part of a delete, a hidden or key file, git work in another folder than the item's own, and any option that is not in `knownOptions.ts`.

Everything else is approved one at a time. Always production: pushes to `main`, `master`, `prod`, `production`, `release`, `live` or a version tag, any push without named branches, any push to a repository of `productionOwners`, every `gh pr merge`, and deploy, publish and database tools (`psql` included). A person can still approve these one by one. `POST /api/approvals/batch` refuses the whole call with `400` if one id is not eligible, and runs nothing.

## API

On both listeners, behind the usual `/api/*` checks. A locked remote device neither sees nor acts on private items (`404`).

| Route | Purpose |
| --- | --- |
| `GET /api/approvals` | The queue, as in `DeskSnapshot.approvals` |
| `POST /api/approvals/defer` | Local port only. `{command, cwd, reason?, paneId?}`. `201` queued, `200` already waiting, `403` hard-denied |
| `POST /api/approvals/:id/approve` | `{allowStale?, reviewedAt?}`. `202` started or waiting for its folder, `409` stale, running or done |
| `POST /api/approvals/batch` | `{ids}`, 1 to 50, all or nothing. `202`, `400` not eligible, `409` not open |
| `POST /api/approvals/:id/dismiss` | Closes an item without running it |

`desk-defer-approval '<command>'` (symlink `bin/desk-defer-approval` into `~/.local/bin`) queues a command ahead of time and returns at once. It can queue, never approve.

## Config

`approvals` in `~/.desk-v2/config.json`:

| Key | Default | Meaning |
| --- | --- | --- |
| `timeoutMs` | `300000` | How long a prompt may wait |
| `guardScript` | `null` | Full path of `unified_guard.py`. Without it only the built-in rules apply, and the server warns at startup |
| `commandTimeoutMs` | `600000` | How long an approved command may run |
| `productionOwners` | `["flora-farms"]` | GitHub owners whose repositories are always production |

The queue is `~/.desk-v2/deferred-approvals.json` (`0600`, written to a temporary file and renamed). An unreadable file is moved aside, not deleted, and ids are never used again. When the last id cannot be read either, the next one is a much higher number.

## Known limits

- The local port trusts every program on this Mac, as it does for all of Desk. An agent could call the approve route with `curl`. The hard-deny rules refuse to queue such a command, but the guard must refuse it live. They read encoded addresses and `curl` patterns. They cannot see what a script file does, so such a command goes to a person, who approves it alone.
- **Only commands that Desk can read.** Refused: `$(...)`, backticks, `xargs` and a pipe into a shell, because another program writes those words, and they can be others by the time a person approves. Refused as well: code for another program, such as `python3 -c`, `node -e` or `osascript -e`; put it in a script file. A long `git` or `gh` message in `"$(cat <<'EOF' ...)"` is fine. Also refused: a variable that Desk cannot work out, which is any but `HOME`, `USER`, `LOGNAME`, `PATH` and `TERM`, and those the command sets once, to plain text, before anything else (`OUT=dist; mkdir $OUT`). A loop over plain words is fine too (`for f in a b; do cat $f; done`). A queued command gets none of its Space's variables anyway. The reader (`readShell.ts`) knows a fixed list of shell syntax and refuses the rest, such as other here-documents, arrays, lists in braces (`{a,b}`) and bracket patterns like `*(.)`; put such a command in a script file. What stands after `git push` may not hold any variable or `$(...)`: write the branch name out, or use `HEAD`.
- Between the last look at the screen and the `Esc` there are a few milliseconds in which somebody could answer in Terminal. The `Esc` would then interrupt the Space; it cannot approve anything.
