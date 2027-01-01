# roster

A Claude Code mod (plugin) that lets agents see each other: in one folder through cards and holds on shared resources, across folders through machine holds such as one-at-a-time `gpu`, and across devices through hall. Published on GitHub and installed on every device from the `r1ckrck-claude-mods` marketplace.

## Folders

| Folder | Holds |
|---|---|
| `hooks/` | `core.ts` and `hall-core.ts` are pure logic, `register.ts` and `hall.ts` the hooks and all I/O. `hall-types.ts` is copied from the hall repo; keep its first line, whose hash hall's `/v1/health` reports. |
| `axon/` | roster-axon, roster for axon, a coding agent built on Pi. `lib/` holds copies of `hooks/core.ts`, `hall-core.ts` and `hall-types.ts`; copy them again after a change, since its test fails when they differ. pi-kit copies this folder, pinned to a commit. |
| `bin/` | `roster-hold`, published with the plugin |
| `server/` | The optional server desk. Published, but not part of the plugin. |

## Docs

| Read | When |
|---|---|
| `README.md` | Before you change what roster does or tells agents |
| `docs/design.md` | Before you change how it does it: changed files, claims, hall, desks |
| `docs/constraints.md` | Before you change `hooks/` |
| `docs/status.md` | For open work |

## Working here

- Stack: TypeScript on the Claude Code mod API (skill `plugin-authoring`), bash for `bin/` and `server/bin/`.
- Run: `claude --plugin-dir .` · Check: `claude plugin validate .` · Tests: `claude plugin test .`, `node --test axon/test/roster-axon.node.ts`, and `bash tests/roster-hold.sh` for `bin/roster-hold` (about a minute). Before a release, run `claude plugin test` on Windows too: elsewhere its behaviour isn't tested.
- Live check: two `claude -p --plugin-dir . --settings '{"enabledPlugins":{"roster@r1ckrck-claude-mods":false}}'` sessions in two scratch folders, each with a `.claude/roster.json` pattern, one holding while the other tries. Delete `~/.claude/roster/` afterwards if it didn't exist before.
- Seal every scratch session that runs real Claude Code, so it can't reach real sessions: its own home folder and settings, a made-up token, and `SendMessage` denied.
- Going live: a push to `main` publishes to every device's next `claude plugin update`. `origin` pushes to git.nesh.studio and the public GitHub repo. Commit, never push; r1ckrck pushes or tells you to. Bump `version` in `.claude-plugin/plugin.json` in the release commit, since installs are cached by version. Undo: revert, bump the version again, push.
- The repo is public: keep the household's other people, devices, addresses and server paths out of it.
- Other text: `README.md`, `server/README.md`, `server/CLAUDE.md.example` and `LICENSE` are published product text. Fix facts the code contradicts; keep their scope and voice.
- When code uses a newer mod API, raise the Claude Code version in README's Install section in the same commit.
- Take a one-at-a-time machine resource only through `claimLock` in `register.ts`, and free it through `releaseLock`: the claim file, not the card, keeps two sessions off the GPU. `bin/roster-hold` writes the same claim format; change both together.
