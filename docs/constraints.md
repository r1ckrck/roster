# Constraints

Facts about Claude Code and its mod API that the code depends on. Read before you change `hooks/`.

| Fact | What it means here |
|---|---|
| `session.end` hooks of every plugin and core share one short wall-clock bound (1.5 s by default). | Send wakes before any slow work. Starting a process (PowerShell on Windows) can use up the bound. |
| A `tool.call` hook has about 10 s of its own time; `$.clock.sleep` counts toward it, other `$` calls and `next()` don't. A hook on a tool the plugin registered has no budget. | A Bash hook can't wait for a resource. `mcp__roster__wait` can, because roster registered it. |
| `$.fs.write(path, text, { ifVersion: 0 })`: one caller alone creates the file, whoever else is writing (other users, `roster-hold`'s noclobber create). Other `ifVersion` writes and removes are atomic only among sessions that share one Claude folder. | The claim is taken by create only. A stale claim is removed only under the `<claim>.taking` guard (made by create), after re-reading it stale, never by a conditional remove. Not across machines. |
| A session remote control spawns (`--sdk-url`) can lack tools a plugin registers late in `session.start`: roster 0.4.3 on cortex, Claude Code 2.1.352. The same flags without `--sdk-url` list them; registering first (0.4.4) fixed it there. | Tools are registered first in `session.start`, before any process, network or slow file work; a call before start-up finishes is answered "still starting". |
| A session `claude remote-control` spawns runs in print mode (`--print --sdk-url`, stream-json): `session.start` has `isInteractive: false`, yet `$.prompt.submit` starts a new turn once it is idle. Checked on 2.1.352 with a held-open stream-json session. | Such a session (`isRemoteSpawn`: its command line carries `--sdk-url`) is woken like an interactive one; a plain `claude -p` run is not. |
| A session `claude remote-control` spawns gets a generated name (hostname prefix and suffix) in the session list, not `--name`; Claude Code can retitle it, and the mod API cannot rename a session. | A desk's card and hall address take `ROSTER_NAME`, honoured only when the session's command line carries `--sdk-url`, so the workers and scripts that inherit it keep their own names. |
| `$.fs.write` creates a file `0600`, whatever the umask, and keeps the mode on a rewrite. Checked on 2.1.352. | A claim is `chmod 644` after it is written (not on Windows): another user's roster reads an unreadable claim as stale and would take it over. `roster-hold` and roster-pi set 644 themselves. |
| There is no event for a background shell job ending. The session list says `shell` while one runs and `idle` once none does. Checked on 2.1.352. | A background job's window for changed files stays open until a tick sees the session `idle`, 10 minutes at most. |
| `$.fs.stat` can return no `version`. | Conditional removes fall back to a plain remove. |
| A reader can find a file empty or half written. `$.fs.rename` replaces in one step, but can fail on Windows while the target is open. | Cards are written beside and renamed, with a plain write as fallback. |
| Claude Code moves a foreground Bash call to the background past its timeout (2 min by default) or on Ctrl+B. The result then carries `backgroundTaskId`, and the command keeps running. | A hold taken by that command stays until released. |
| A hot reload runs `register` and `session.start` again in the same process, while the old module's running hooks finish. A resumed session is a new process (`CLAUDE_PID` from `$.process.hookEnv()`). | Holds carry over a reload only while their claim stands, and never into a new process. |
| `~/.claude/sessions/*.json` is Claude Code's session list, in its own format. | Trust it only when it lists this session; otherwise go by card heartbeats. |
| Edit, Write and NotebookEdit hooks don't see files changed by shell commands. | Changed-file lists miss shell edits. |
| `$.session.send` to another idle session wakes it; to the sender's own session it is refused ("no live session on this machine has id"). `$.prompt.submit` starts a turn once the session is idle. Checked interactively on 2.1.352. | Wakes of other sessions go through `send()`, which never throws; a session wakes itself through `wakeSelf()`. |
| The `claude-code` module's types exist only once the engine loads the mod; the repo has no tsconfig. | typescript-lsp flags the `claude-code` import. `claude plugin validate .` is the type check. |
| Process ids from Git Bash (`$$`) are MSYS ids, not Windows ids. | Claims are judged by their process only off Windows; on Windows, by session, card and two looks at the file. |
| `claude plugin test` fakes only the host's OS. | Windows behaviour is checked only by running the suite on the PC. |
