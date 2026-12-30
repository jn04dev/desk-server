# Project registry (`projects.json`)

One small file that tells Desk which folders belong to which real project. It lives in Desk's state folder,
`~/.desk-v2/projects.json`. You write it by hand. There is no daemon and no watcher: Desk reads it again the
next time it is asked, if the file changed.

Without the file the File Map works as before, with one project per folder.

## Format

```json
{
  "version": 1,
  "excludePatterns": ["*-shots*", "screenshots/", "*-work/", "*-wt/", "evidence/"],
  "projects": [
    {
      "id": "garden-shed",
      "name": "Garden Shed",
      "linearProject": "shed-build",
      "vaultPaths": ["06 Work Projects/garden-shed", "02 MGH/03 Projects/Garden Shed"],
      "scratchPatterns": ["shed-*", "garden-shed*"],
      "devPatterns": ["shed-*"]
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `excludePatterns` | Files and folders the File Map skips, in every root. A trailing `/` means folders only. |
| `id`, `name` | Required. `name` is what the File Map shows. |
| `linearProject` | Optional Linear project name, passed on to clients. |
| `vaultPaths` | Folders inside the vault, under `06 Work Projects` or `02 MGH`. Plain paths, no `*`. The longest one that fits a file wins. |
| `scratchPatterns` | Matched against the top folder (or file) under the scratch folder. |
| `devPatterns` | The same for the Dev drive, ignoring a leading `archive/` or `parked/`. |

`*` is the only wildcard and it does not cross a `/`. Matching ignores case. A pattern with `/` in it matches
that many path segments in a row. When two projects' patterns fit, the one listed first wins. A file that no
project claims keeps the name of its folder.

## The plain File Map view

With no search and no project chosen, projects take turns instead of the newest files filling the whole list.
Pinned files come first. Registry, Vault and pinned projects show their five newest before an unclaimed folder
shows its first; after that each takes one more per turn. Searching, or choosing a project, lists the newest
first as before.

## Rules

- The registry hides and renames; it never decides what is private. Sealed paths and sealed project names stay
  sealed, and a project that names a sealed folder is ignored.
- A file you pinned stays listed even if a pattern excludes it.
- Entries that are absolute paths, contain `..` or control characters are ignored.
- A file that is not valid JSON, has another `version` or is over 256 KB is not loaded; the last good one stays
  in use.
- Limits: 200 projects, 100 patterns per list, 200 characters per pattern.

## Reading it

`GET /api/projects` returns `{ "ok": true, "version": 1, "projects": [{ "id", "name", "linearProject" }] }` on
the local port, and on the remote port to a paired device. It never returns a path or a pattern.
