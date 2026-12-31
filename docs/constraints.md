# Constraints

Facts about Claude Code and its mod API, seen on 2.1.339 to 2.1.358. Read before you change `hooks/`.

## Sessions
| Fact | What it means here |
|---|---|
| All `session.end` hooks, of every plugin and core, share one short time limit (1.5 s by default). | Send wakes before any slow work. Starting a process (PowerShell on Windows) can use it up. |
| A session `claude remote-control` spawns runs in print mode (`--print --sdk-url`), so `isInteractive` is false, yet `$.prompt.submit` starts a turn once it is idle. | One with `--sdk-url` on its command line (`isRemoteSpawn`) is woken like an interactive one; a plain `claude -p` run is not. |
| Such a session can lack tools a plugin registers late in `session.start`. | Register tools first, before any process, network or slow file work. A call before start-up finishes is answered "still starting". |
| It also gets a generated name, not `--name`. Claude Code can retitle it, and the mod API can't rename a session. | A desk's card and hall address take `ROSTER_NAME`, honoured only with `--sdk-url`. |
| A hot reload runs `register` and `session.start` again in the same process while the old module's hooks finish. A resumed session is a new process (`CLAUDE_PID` from `$.process.hookEnv()`). | Holds carry over a reload only while their claim stands, and never into a new process. |
| `/resume` and `/clear` inside a session raise `session.end`, keep the process and go on under another session id, with no `session.start`. | Neither ends roster; `writeCardNow` picks up the new id. |
| `~/.claude/sessions/*.json` is Claude Code's session list, in its own format. | Trust it only when it lists this session; otherwise go by card heartbeats. |
| A `claude -p` run waits for a pending `$.http.fetch` before `session.end`, but not for a `$.http.stream`. | The request held open at hall is a stream (`callHeld`). |

## Waking and display
| Fact | What it means here |
|---|---|
| `$.session.send` wakes another idle session but is refused for the sender's own. | Wake others through `send()`, which never throws, and the session itself through `wakeSelf()`. |
| After the person interrupts, `$.prompt.submit` is refused until they send input. | A hall message then goes in with their next prompt. A desk stopped from a phone gets none until someone types in it, though the sender reads "Sent to …". |
| Claude Code's notices pass `session.append` (door `notice`) before they are drawn, with no id for their kind. | The line about a session waiting for this one is matched by its words (`IDLE_REQUEST`). If Claude Code rewords it, its own text shows again. |
| A mod's `ui.render` hook is skipped for a prompt that mod submitted. | roster can't hide the `[to reply: …]` line of a message that woke the session; another mod can. |

## Commands and tools
| Fact | What it means here |
|---|---|
| A `tool.call` hook has about 10 s of its own time; `$.clock.sleep` counts, other `$` calls and `next()` don't. A hook on the plugin's own tool has no limit. | A Bash hook can't wait for a resource; `mcp__roster__wait` can. |
| A foreground Bash call past its timeout (2 min by default) or on Ctrl+B moves to the background: the result carries `backgroundTaskId` and the command keeps running. | Its hold stays until released. |
| No event marks the end of a background shell job. The session list says `shell` while one runs. | Its window for changed files stays open until a tick sees `idle`, 10 minutes at most. |

## Files and processes
| Fact | What it means here |
|---|---|
| `$.fs.write` with `ifVersion: 0` creates a file for one caller alone, whoever else writes. Other `ifVersion` writes and removes are atomic only among sessions that share a Claude folder. | Take a claim by create only. Remove a stale one only under the `<claim>.taking` guard, after re-reading it as stale, never by a conditional remove. |
| `$.fs.write` creates files `0600` whatever the umask, and keeps the mode on a rewrite. | A claim is `chmod 644` after it is written: another user's roster reads an unreadable claim as stale and would take it over. |
| `$.fs.stat` can return no `version`. | Conditional removes fall back to a plain remove. |
| A reader can find a file empty or half written. `$.fs.rename` replaces in one step, but can fail on Windows while the target is open. | Cards are written beside and renamed, with a plain write as fallback. |
| Process ids from Git Bash (`$$`) are MSYS ids, not Windows ids. | Claims are judged by their process only off Windows. |

## Checks
| Fact | What it means here |
|---|---|
| The `claude-code` module's types exist only once the engine loads the mod. | typescript-lsp flags that import; `claude plugin validate .` is the type check. |
| `claude plugin test` fakes only the host's OS. | Windows behaviour is checked only by running it on Windows. |
