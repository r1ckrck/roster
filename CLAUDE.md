# roster

A Claude Code mod (plugin) that lets agents see each other: in one folder through cards and holds on shared resources, and across folders through machine holds such as one-at-a-time `gpu`. Published on GitHub and installed on every device from the `r1ckrck-claude-mods` marketplace.

## Folders

| Folder | Holds |
|---|---|
| `hooks/` | `core.ts`: pure logic, no `$` or I/O. `register.ts`: the hooks and all I/O. `hall-core.ts` and `hall.ts`: the same split for hall sync and messages. `hall-types.ts`: hall's API types, copied from the hall repo; keep its first line, whose hash hall's `/v1/health` reports. |
| `tests/` | `claude plugin test` suites for both, against an in-memory machine of the host's OS. |
| `pi/` | roster-pi, roster for Pi agents: `index.ts` (Pi's entry), `roster-pi.ts`, and `lib/`, copies of `hooks/core.ts`, `hall-core.ts` and `hall-types.ts` that its test keeps identical. The Pi package in AI-server copies the folder, pinned. |
| `bin/` | `roster-hold`: takes a one-at-a-time resource from a script, through the same claim file. Published with the plugin. |
| `server/` | The optional server desk (`srv-*` scripts, systemd units). Published, but not part of the plugin. |
| `.claude-plugin/` | `plugin.json` (name, version, settings) and the repo's own `marketplace.json`. |

## Docs

| Read | When |
|---|---|
| `README.md` | Before you change what roster does or tells agents. It is the design and the published user guide. |
| `docs/constraints.md` | Before you change `hooks/`. |
| `docs/status.md` | For open work and questions. |

## Working here

- Stack: TypeScript on the Claude Code mod API (skill `plugin-authoring`), bash for `bin/` and `server/bin/`.
- Run: `claude --plugin-dir .` · Check: `claude plugin validate .` · Tests: `claude plugin test .` and `node --test pi/test/roster-pi.node.ts`, and `bash tests/roster-hold.sh` for `bin/roster-hold` (about a minute) (after a change to `hooks/core.ts`, `hall-core.ts` or `hall-types.ts`, copy them to `pi/lib/`)
- Live check: two `claude -p --plugin-dir . --settings '{"enabledPlugins":{"roster@r1ckrck-claude-mods":false}}'` sessions in two scratch folders, each with a `.claude/roster.json` pattern, one holding while the other tries. Delete `~/.claude/roster/` afterwards if it didn't exist before.
- Seal every scratch session that runs real Claude Code, so it can't reach real sessions: its own home folder and settings, a made-up token, and `SendMessage` denied.
- Going live: a push to `main` publishes. `origin` pushes to git.nesh.studio and to the public GitHub repo, and every device takes it on its next `claude plugin update`. Commit, never push; r1ckrck pushes or tells you to. Bump `version` in `.claude-plugin/plugin.json` in the release commit, since installs are cached by version. Undo: revert, bump the version again, push.
- Other text: `README.md`, `server/README.md`, `server/CLAUDE.md.example` and `LICENSE` are published product text. Fix facts the code contradicts; keep their scope and voice.
- The mod API floor is in README's Install section (Claude Code 2.1.339). Raise it there in the same commit when code uses a newer API.
- Take a one-at-a-time machine resource only through `claimLock` in `register.ts`, and free it through `releaseLock`. The claim file is what keeps two sessions off the GPU; a card alone doesn't. `bin/roster-hold` writes the same claim format; change both together.
- Windows behaviour is tested only on the PC: before a release, run `claude plugin test` there.
