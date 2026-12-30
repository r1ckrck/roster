# roster

A Claude Code mod for several agents working in one folder, and for agents across folders sharing one machine's GPU. Each agent can see who else is there, what they have changed and not yet committed, and which shared resources (a build, a deploy, a dev server) they hold, so it can look things up instead of asking. Talking stays with Claude Code's own peer messaging (`/peers`, SendMessage).

No file is ever locked. Inside a project, a command that needs a shared resource a peer holds waits until it is free (or, by setting, runs with a note); across the machine, a one-at-a-time resource such as the GPU runs one holder at a time.

## Install

```
/plugin install roster --marketplace r1ckrck/roster
```

Answer `y` to add the marketplace, then choose the **user** scope. It is then on in every session on that machine, in every folder: at once in the session you install from, and in other open sessions once they restart.

Update with `claude plugin update roster`, then `/reload-plugins` in open sessions.

Needs Claude Code 2.1.339 or later (the mod API is early access). Peer messaging needs 2.1.224 on macOS and 2.1.234 on Windows.

**Keep the cards out of git:** add `.claude/live/` to the project's `.gitignore`, or `**/.claude/live/` to your global ignore file (`~/.config/git/ignore`) to cover every repo at once. roster never edits your files; it says once per project if git would pick the cards up.

## What it does

| When | roster |
|---|---|
| A session opens | Writes its card in `<project>/.claude/live/<session-id>.json` and gives the agent a short note: its name, where the cards are, one line per agent already there. |
| The agent changes a file | Adds it to the card's changed files: by the Edit, Write or NotebookEdit tool, or from the shell (`sed`, a generator, a build), told by git status and the file's modification time falling while one of the agent's own commands ran (a background job's until the session is idle again, 10 minutes at most, so a dev server doesn't claim everyone's changes). Committed files drop off, whoever commits them. |
| The agent edits a file a peer has also changed | Adds one line after the edit, once per file and peer. Both can keep editing. |
| A command or hold needs a resource a peer holds | Stops it, with the holder's name and how long they have had it; it runs only once the resource is free, however often it is tried. The agent waits for roster's note, which wakes it if its turn is over (within an hour of its last try; later the note waits for its next step), or asks the holder. A holder whose session ends loses the hold within about a minute (3 for another OS user's session), and one whose roster stops answering within 3 minutes; a live holder that never releases is the person's to clear with `/roster free <resource>` (see Settings). |
| A command holds a resource | Marks the hold on the card while it runs, then records the run in `runs/<resource>.json`: who, when, whether it worked, which changed files went in. |
| A peer joins, leaves, takes or frees a hold | One line on the agent's next tool call or prompt. Nothing else interrupts, apart from waking an agent whose command a hold stopped, once it is free: the first in line for a machine resource, or any agent stopped by a project hold. |
| Another session asks to hear when this one is done (SendMessage with `notify_when_idle`) | Claude Code's line about it, a socket address and a security note, reads "Another session will be told when this one is done." |
| The session closes | Deletes its card and frees its holds. A crashed session's card is removed by the next session that looks. |

"The project" is the git repository (its main working tree), or the folder itself outside git. Sessions in the project without roster still show, just without a card.

## Cards

One small JSON file per live agent, overwritten in place, never appended:

```json
{
  "name": "transfer",
  "status": "busy",
  "humanAt": "2026-10-21T14:02:11.000Z",
  "ready": "wip",
  "changed": ["src/Patches/Transfer.cs", "input/rules.json"],
  "holds": [{ "resource": "build", "since": "2026-10-21T14:02:30.000Z", "how": "command", "command": "Build-All.ps1", "files": ["..."], "filesTotal": 2 }],
  "notes": ["FcKey gained TransferRate; rebuild before testing"]
}
```

`humanAt` is when the session's human last typed, so a peer can judge whether a question will be answered. `status` and `name` come from Claude Code's own session list, so `/rename` shows up within half a minute. A session that `claude remote-control` spawned (a server's desk) takes `ROSTER_NAME` instead when it is set, and keeps it through Claude Code's retitles; sessions below it ignore it, and other sessions that server spawns keep their own names while the desk holds it.

## Shared resources

A resource is held either by a command matching a pattern, or by the agent through a tool. Patterns live in `roster.json`, in the user's Claude folder (`~/.claude/roster.json`) for every project, and in `<project>/.claude/roster.json` for one. The project's entry for a resource replaces the user's.

```json
{ "holds": { "build": ["npm run build", "Build-All"], "deploy": ["Deploy-Module", "fly deploy"] } }
```

A pattern matches when it appears anywhere in a Bash or PowerShell command, ignoring case. A command run in the background keeps its hold until the agent releases it.

## Machine resources

Some resources belong to the whole machine, not one folder: two agents in different projects rendering at once fight over one GPU. Machine holds are seen by every session on the machine, whatever folder it works in.

| Resource | Rule |
|---|---|
| `gpu` | One holder at a time. A command or hold that needs it while someone else has it does not run until it is free. |
| `ram`, `cpu` | Shared. Holding one only shows others who is using it; nothing waits. |

These three exist with no setup. Patterns say which commands take them, in `machine` in `~/.claude/roster.json`:

```json
{ "machine": {
    "gpu": { "run": ["bl.cmd run", "qgraphs"], "start": ["main.py --port"], "stop": ["Stop-Process"] },
    "ram": ["wan_batch"]
} }
```

- `run`: held while the command runs (until released, when it runs in the background). A plain list means `run`.
- `start` / `stop`: a start command, such as launching a render server, holds the resource until a stop command runs, the agent releases it, or the session ends.
- `shared`: `true` or `false`, to set the rule for a resource of your own (one at a time when left out). For the built-ins and resources in the user's file, only the user's file decides it; a project's `.claude/roster.json` can add patterns.
- A pattern matches anywhere in a command, so name the program with it: `python qgraphs` rather than `qgraphs`, which would also catch `git add qgraphs.py` and stop it while the GPU is busy. A stop pattern wins over a start or run pattern in the same command, and runs whoever holds the resource, so keep it specific too: `Stop-Process python` would end another folder's render.
- `gpu`, `ram` and `cpu` always mean the machine's: a project `holds` entry with one of those names becomes a `run` pattern of it, so a project hold named `cpu` or `ram` no longer pauses anyone.

**When the GPU is taken:**

- **Estimate.** Each hold carries how long it should take: the longest of the last five runs of the same pattern (erring long, since one pattern may cover quick and long jobs), or what the agent gave (`mcp__roster__hold` with `expect`, e.g. `"3h"`). Others see "gpu held by comfy-pc in comfy-studio for 40m, expects ~3h".
- **One at a time, for sure.** Taking `gpu` claims `<claim folder>/gpu.json`, which only one holder can create. The claim names its process, host and user. A claim less than a minute old stands. After that, on its host, a claim stands while its process runs, however old its file (a machine that slept), and goes once the process has ended. Where the process can't be checked (Windows, another host, an older claim), it is taken over once its session is gone and a taker has seen it go unrefreshed for 45 s; holders rewrite it every 30 s.
- **Every user and harness on the machine.** The claim folder is `~/.claude/roster/locks` unless `lockDir` in `~/.claude/roster.json` (or `ROSTER_LOCK_DIR`) names one, an absolute path such as `/data/appdata/roster/locks`. Set the same folder for every OS user and agent harness on a shared machine, so their sessions, Pi agents and scripts exclude each other too. Make it setgid and group-writable for a group they all share (`chmod 2775`, no sticky bit), and give those users `umask 002`. Every user's roster must be 0.4.1 or later before the folder is shared or `roster-hold` is used: older versions don't read `lockDir`, and clear claims that `roster-hold` keeps fresh. A stale claim is taken over by one taker at a time, through a `<claim>.taking` guard file. Claims are readable by every user (mode 644, whatever the umask), so other users' sessions and status services can read who holds what: a claim holds a session's name and ids, the time, the process, host and user, and for `roster-hold` its `--as` or `--note` text, else the program's name without its arguments.
- **Scripts.** `bin/roster-hold` takes a resource from a script through the same claim: `roster-hold gpu -- <command>` becomes the command and holds the resource exactly as long as it runs; `roster-hold take gpu --pid <pid>` holds it while that process runs, or until `roster-hold release gpu` by the same user. `--wait <seconds>` waits for it; held by someone else, it exits 3 and names the holder. `--as "<name>"` names the holder as others see it, such as `training: lora-v2`; `release` needs no name. Claude Code puts `bin/` on the `PATH` of its own sessions only, at the version each one loaded: a script that must find the current copy reads `installPath` for `roster@r1ckrck-claude-mods` in `~/.claude/plugins/installed_plugins.json`.
- **In line.** A refused agent is put in line. When the holder releases, its session ends, or a crashed holder is cleaned up, roster messages the first in line, which wakes a session waiting idle; a waiter that finds itself first with nobody having told it, idle, is woken with a new prompt. It has three minutes to take it; if it doesn't, it leaves the line and the next is messaged. `mcp__roster__release` on a resource you only wait for takes you out of the line, and tells the next.
- **Waiting in place.** `mcp__roster__wait` waits for the resource inside one tool call (15 minutes by default, 60 at most), then returns so the agent runs its command.
- **Possibly stale.** A hold a quarter past its estimate (five minutes at least), or an hour old with none, is marked possibly stale. Its holder is told once (as a new prompt if it is idle, else after its next tool call), and agents refused by it are told to ask it whether it still needs the resource. A run freed by the person, cut by a session's end or a failed start is kept out of later estimates.
- **Last resort.** `/roster free gpu` frees it from whoever holds it.

Nothing about the machine reaches an agent while nothing is held: the start note gains machine lines only while a one-at-a-time resource is held or awaited, other sessions are not told of holds taken and freed, and only the first in line is messaged. Several commands of one session on the GPU at once (parallel subagents) share its hold, which ends with the last of them. A resumed session does not take back the holds of the process that ran before it.

Files: `~/.claude/roster/machine/<session-id>.json` (a session's machine holds and places in line, present only while it has some), `<claim folder>/<resource>.json` (the claim on a one-at-a-time resource), `~/.claude/roster/runs/<resource>.json` (the last 20 runs, for estimates and the board), `~/.claude/roster/freed.json` (`/roster free` of a machine resource; a project's own are in `<project>/.claude/live/freed.txt`, shared by everyone working there).

## For agents

The start note is all an agent needs; these tools are listed in it and load through ToolSearch:

| Tool | Does |
|---|---|
| `mcp__roster__board` | Everyone in the project at a glance, with changed files, holds, notes and the last runs. |
| `mcp__roster__hold` / `mcp__roster__release` | Holds or frees a resource no pattern covers, such as a running app being play-tested. |
| `mcp__roster__update` | Sets ready or work in progress, and up to ten short notes for peers. |
| `mcp__roster__wait` | Waits until a one-at-a-time machine resource such as `gpu` is free and the agent is first in line. |

`/roster` shows the same board to you; `/roster free <resource>` frees a resource of this project or the machine from whoever holds it: holds taken before it no longer count, and their holders are told. Only a person can run it: from a peer's or a plugin's prompt it is refused.

## Settings

One, in `/config` under roster:

| Setting | Values |
|---|---|
| When a command needs a resource a peer holds | `pause` (default): it does not run until the resource is free; the agent is told, and woken, when it is. `warn`: run it and add the note after. |

## Limits

- A shell change is the agent's by its timing, which is evidence, not proof: a change you or an editor make while the agent's command runs is listed as the agent's, two agents whose commands run at once can both list one file (the board marks it "also on another card"), and a change made between commands (by you, an editor, a Pi agent) is on no card, and listed once on the board as uncommitted here, on no card. Nothing refuses or blocks on it; build nothing that does.
- With over 500 uncommitted files, only the Edit, Write and NotebookEdit tools' changes are tracked, and the card says so. A file deleted from the shell has no time to go by, so it is on no card; neither are roster's own files in `.claude/live/`.
- One machine only: cards are files, and liveness comes from Claude Code's local session list (`~/.claude/sessions`). That list belongs to Claude Code and may change; roster then falls back to each card's own heartbeat, and a dead card lingers up to ten minutes.
- Outside git, changed files are the agent's latest edits rather than uncommitted ones, by those tools only; the card says so.
- Several OS users can share a folder: each card names the Claude folder it came from, and a card from another user's Claude folder goes by its heartbeat, since that user's sessions are not in this one's list.
- Machine holds and lines are seen by sessions that share one Claude folder (one OS user, or one `CLAUDE_CONFIG_DIR`); with a shared `lockDir`, the one-at-a-time claim also holds across users, harnesses and `roster-hold`, and a refused agent is told who holds it. They see only what agents run or declare: a render started by hand in Blender or ComfyUI's own app is invisible.

## Other machines

roster sees one machine. For agents on your other machines, use Claude Code's own messaging over Remote Control:

1. Turn on Remote Control on every machine: `/config` → **Enable Remote Control for all sessions**. On a server, keep a session running with `claude remote-control --name <name>` (in tmux or a service).
2. Sessions on other machines then show in `/peers` (ListAgents), labelled `Remote Control`. They have no card and are never on the board.
3. Name that session the machine's **desk** in `~/.claude/roster.json` on each machine that sends:

   ```json
   { "machines": [{ "desk": "<desk name>", "workers": "<worker prefix>", "about": "<what the machine is for>" }] }
   ```

   Each entry adds one line to the start note: for work there, message the desk; if the desk starts workers named `<prefix><task>`, message the worker directly. A worker closes itself after its report, unless the request says the work takes several exchanges; then keep using it and say when the whole task is done. `workers` and `about` are optional, up to three machines are read, and a project's `machines` list replaces the user's.

How the desk starts and closes workers is up to that machine; roster only tells agents how to reach it. A ready-made desk for a Linux server, with named workers that close themselves, is in [`server/`](server/README.md).

Messages between machines pass through Anthropic's servers and need a claude.ai sign-in; messages on one machine never leave it. They are text only: push files to git first.

## hall

hall is an optional directory and message service, run on one server, that every device's agents sync with: Claude Code sessions through roster, Pi agents through roster-pi. It reaches across devices, folders, harnesses and people.

roster talks to hall only if `~/.config/hall/client.json` exists (outside every repo, readable only by you) and holds a token for Claude Code:

```json
{ "url": "http://<hall host>:<port>", "tokens": { "claude-code": "<token>", "pi": "<token>" } }
```

With no file, roster makes no network call, and the three tools below don't exist. `HALL_CLIENT` names another path.

Each session keeps one request open at hall, which answers the moment a message arrives, or after 45 s with nothing; the session then asks again. The request carries its card (the project card with its machine holds and place in line beside it), and a card that changes meanwhile goes in a short call of its own, at most every 30 s. Closing a session tells hall at once. One whose process ends without that is offline 20 to 25 s later, since the system closes the request; one whose machine sleeps or loses its network, within 70 s, when no new request comes. It is back online within 30 s of the machine waking. While hall is away the session asks again after 1 s, then ever less often, up to every 30 s. A hall from before 0.9.0, which can't hold a request, is synced every 30 s instead.

When no call has got through for 10 minutes, the session says so in one line, and in one more once messages get through again. Shorter dropouts show nothing: messages sent to the session wait at hall. Each failed call's cause goes to Claude Code's debug log, which a session writes only when started with `claude --debug` (or `--debug-file <path>`), or from the moment you run `/debug` in it; roster's lines there carry `[roster]`. `/roster` ends with one line on when messages last failed, for how long and why, as long as the session has not been closed or reloaded since; an outage the session told you of is not replaced by a shorter dropout.

**Tools.** roster-pi ([`pi/`](pi/)) gives Pi agents the same three, with the same arguments and results, named `hall_send`, `hall_list` and `hall_thread`:

| Tool (Claude Code) | Arguments | Does |
|---|---|---|
| `mcp__roster__send` | `body`, and `replyTo` or `to` (person/device/project/name); optional `toSession`, `kind`, `mirror` | Sends a message. An answer needs only `replyTo`, the id in the message's last line: it goes to the sender's session, in the same thread. After a `/clear` or a restart, roster asks hall who sent it. `mirror` records it in the thread only, never delivered (a copy of what went another way, such as a baton handoff). With `toSession` it goes to that session while it is online, then to any session at the address. When several sessions share the address, the result lists them, each with its `toSession` to send again with. No session seen there in 7 days: refused. Nobody online there now: queued for the first to come online. |
| `mcp__roster__list` | optional `scope` (`mine` or `all`), `project`, `device`, `online` | One line per session: address, harness, status, holds and session id. `all` shows other people's sessions, never their messages. |
| `mcp__roster__thread` | `thread`, the id of a message in it | Every message in the thread, oldest first. |

**Delivery.** A message reaches the agent with a fixed first line naming the sender and its machine. ` · Pi` marks a Pi agent, and whose agent it is shows only when it is another person's; hall stamps both from the sender's token, so the sender can't set them. The body is indented two spaces, so no line of it can pass for a header:

```
[message from scribe on neha-mac · neha's agent · Pi]
  Draft is ready.
[to reply: roster send, replyTo m-1]
```

In Pi the last line names `hall_send`.

A busy agent gets it after its next tool call, or when its turn ends; an idle one is woken at once with it as a new prompt, in an interactive session or one that remote control spawned (a desk), never in a `claude -p` run. After the person interrupts, Claude Code takes no prompt from a plugin until they type again; the message then comes with their prompt. Only the main agent gets it, never a subagent. hall counts it acknowledged once it is shown.

**roster-pi** works the same way with the `pi` token, in Pi's interactive and RPC sessions only (never headless runs or subagents). On a device whose hall client file has no `pi` token, it registers no hall tools at all; a token added later takes a Pi restart. A Pi that another tool drives over RPC (`BATON_TASK` set) keeps its card and sync but has no hall tools and gets no message turns; a message left unacknowledged goes to the next session at its address once that Pi ends. A busy Pi session gets its messages when its run settles, as a new turn. After Esc they come within 30 seconds instead: Pi also aborts its run when it closes (`/quit`, `/new`, a kill), and a message waiting then stays unacknowledged at hall, for the next session at its address. A body over about 2K tokens goes to the session's spill folder, and the agent gets its first lines and the file's path. A `bash` command matching a one-at-a-time `machine` pattern (`run` patterns; from `~/.claude/roster.json` and the project's) takes the same claim in the same `lockDir` as roster, so Pi agents, Claude Code sessions and `roster-hold` exclude each other.

## Development

```
claude plugin validate .
claude plugin test .
claude --plugin-dir .
```

`hooks/core.ts` is the pure logic, `hooks/register.ts` the hooks and I/O; `hooks/hall-core.ts` and `hooks/hall.ts` are the same split for hall, and `hooks/hall-types.ts` is hall's API types, copied in with their version line; `tests/` covers both against an in-memory filesystem, faking a machine of the host's kind (Windows, or macOS and Linux). `server/` is the optional server desk and is not part of the plugin.

## License

GPL-3.0. See [LICENSE](LICENSE).
