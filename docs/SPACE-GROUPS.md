# Space groups (JND-182)

A person makes named groups in the left rail and puts Spaces into them. Desk and the agents sort Spaces as well, but never against a choice that a person made.

## Who decides

Every Space has at most one place, with who put it there (`assignedBy`).

| | Person (`user`) | Agent or Desk (`agent`) |
| --- | --- | --- |
| Space that nobody placed | places it | places it |
| Space placed by an agent | moves it | moves it |
| Space placed by a person, also "in no group" | moves it | **refused**, `409` with `keptUserChoice` |

The rule is in one place, `isKept` in `groups/spaceGroups.ts`. A person gives a Space back with `auto`, or by deleting its group. Desk trusts what a caller on this Mac says about itself: `source` keeps honest agents from overruling a person, it is no protection against a program that lies.

Deleting a group ungroups its Spaces and never touches Herdr. Neither Desk nor an agent makes a group again whose name a person deleted, until a person makes one with that name.

A choice belongs to the name of the Space. It follows a rename, and it is found again when the Space is opened again within 90 days.

## Sorting by itself

Desk looks once at every Space that has no place, except ATHENA. It compares whole words of the title, then of the last folder of its path:

1. The groups that a person made, by name.
2. The categories of the config, by name and by the words in `match`.

The word that comes first wins, then the longer name. There is no model and no clock in it, so the same Space always gets the same answer. A category gets its group when the first Space needs it.

`spaceGroups` in `~/.desk-v2/config.json`, read at the start:

```json
{
  "spaceGroups": {
    "autoAssign": true,
    "categories": [
      { "name": "Desk" },
      { "name": "Research" },
      { "name": "Client Acme", "match": ["acme", "acme crm"] }
    ]
  }
}
```

Without it there are the categories Desk and Research. A list replaces them.

## From an agent

`desk-group` (symlink `bin/desk-group` into `~/.local/bin`) always speaks as an agent:

```sh
desk-group list
desk-group assign "Research"                  # the Space this agent runs in
desk-group assign "Research" --space "ALPHA"
```

It makes the group when it is missing. Exit code 3 means that a person chose otherwise: do not try again.

## API

On both listeners, behind the usual `/api/*` checks. None of these routes calls Herdr.

| Route | Body | Purpose |
| --- | --- | --- |
| `POST /api/space-groups` | `{name, spaceKey?}` | Make a group and put that Space into it |
| `PATCH /api/space-groups/:id` | `{name?, beforeId?}` | Rename it, move it in front of another one (`null`: to the end), or both. When refused, nothing changes |
| `DELETE /api/space-groups/:id` | | Delete it. Its Spaces stay open |
| `POST /api/spaces/:key/group` | `{groupId, source}` | Put a Space into a group, or with `null` into none |
| | `{groupName, source: "agent"}` | The same by name, and make the group when it is missing |
| | `{auto: true, source}` | Forget the choice and sort it again |
| | `null` | A person ungroups it |

`DeskSnapshot.spaceGroups` has the groups in their order and the place of every live Space. Apps that do not know the field ignore it. Whether a group is folded is remembered by each app.

## What a locked phone sees

Only public Spaces, and the groups they stand in. For the rest a group does not exist: it is not listed, every route answers `404` for it, and a new group may have the same name. `privacy` says who may read a name:

- `members`: whoever sees a public Space in the group. The usual case, so an empty group is hidden as well.
- `private`: nobody while locked. The name was made for a Space that is private, or that turned private later.
- `public`: everybody. It was typed on a locked phone and not renamed elsewhere since.

Desk never makes a group for a private Space by itself, and it never makes the new name of a renamed group visible: while no public Space stands in that group, Desk finds it by its own name only. When a locked phone deletes a group that also holds private Spaces, those stay in it, and the group is `private` from then on.

Everything is stored in `desk-v2.db`, in the tables `space_groups`, `space_group_assignments` and `space_group_deleted_names`.
