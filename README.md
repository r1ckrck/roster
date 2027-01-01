# roster

A Claude Code mod for several agents working in one folder, and for agents across folders sharing one machine's GPU. Each agent can see who else is there, what they have changed and not yet committed, and which shared resources (a build, a deploy, a dev server) they hold, so it can look things up instead of asking. Talking stays with Claude Code's own peer messaging (`/peers`, SendMessage).

No file is ever locked. Inside a project, a command that needs a shared resource a peer holds waits until it is free (or, by setting, runs with a note). Across the machine, a one-at-a-time resource such as the GPU has one holder at a time.

## Install

```
/plugin install roster --marketplace r1ckrck/roster
```

Answer `y` to add the marketplace, then choose the **user** scope. It is then on in every session on that machine: at once in the session you install from, and in other open sessions once they restart.

Update with `claude plugin update roster`, then `/reload-plugins` in open sessions.

Needs Claude Code 2.1.339 or later (the mod API is early access). Peer messaging needs 2.1.224 on macOS and 2.1.234 on Windows.

**Keep the cards out of git:** add `.claude/live/` to the project's `.gitignore`, or `**/.claude/live/` to your global ignore file (`~/.config/git/ignore`). roster never edits your files; it says once per project if git would pick the cards up.

## What it does

| When | roster |
|---|---|
| A session opens | Writes its card and gives the agent a short note: its name, where the cards are, one line per agent already there. |
| The agent changes a file | Adds it to the card, whether an edit tool or a shell command changed it. Committed files drop off, whoever commits them. |
| The agent edits a file a peer has also changed | Adds one line after the edit, once per file and peer. Both can keep editing. |
| A command needs a resource a peer holds | Stops it, naming the holder and how long they have had it. Trying again doesn't get past it. roster tells the agent when the resource is free, and wakes it if its turn is over (for a project resource, within an hour of its last try). |
| A command holds a resource | Marks the hold on the card while it runs, then records the run: who, when, whether it worked, which changed files went in. |
| A peer joins, leaves, takes or frees a hold | One line on the agent's next tool call or prompt. |
| Another session asks to hear when this one is done (SendMessage with `notify_when_idle`) | Shows Claude Code's long notice about it as "Another session will be told when this one is done." |
| The session closes | Deletes its card and frees its holds. After a crash, other sessions do this: its holds go within about a minute, or 3 minutes when the session is another OS user's or only its roster stopped answering. |

"The project" is the git repository (its main working tree), or the folder itself outside git. Sessions in the project without roster still show, just without a card.

## Cards

One small JSON file per live agent, `<project>/.claude/live/<session-id>.json`, overwritten in place:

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

`humanAt` is when the session's human last typed, so a peer can judge whether a question will be answered. `/rename` shows up within half a minute.

## Shared resources

A resource is held by a command that matches a pattern, or by the agent through a tool. Patterns live in `~/.claude/roster.json` for every project and in `<project>/.claude/roster.json` for one. The project's entry for a resource replaces the user's.

```json
{ "holds": { "build": ["npm run build", "Build-All"], "deploy": ["Deploy-Module", "fly deploy"] } }
```

A pattern matches when it appears anywhere in a Bash or PowerShell command, ignoring case. A command run in the background keeps its hold until the agent releases it.

## Machine resources

Two agents in different projects rendering at once fight over one GPU, so some resources belong to the whole machine. Every session on it sees who holds them.

| Resource | Rule |
|---|---|
| `gpu` | One holder at a time. A command or hold that needs it waits until it is free. |
| `ram`, `cpu` | Shared. Holding one only shows others who is using it; nothing waits. |

These three exist with no setup. `machine` in `~/.claude/roster.json` says which commands take them:

```json
{ "machine": {
    "gpu": { "run": ["bl.cmd run", "qgraphs"], "start": ["main.py --port"], "stop": ["Stop-Process"] },
    "ram": ["wan_batch"]
} }
```

- `run`: held while the command runs (until released, when it runs in the background). A plain list means `run`.
- `start` / `stop`: a start command, such as launching a render server, holds the resource until a stop command runs, the agent releases it, or the session ends.
- `shared`: `true` or `false`, for a resource of your own (one at a time when left out). For the built-ins and resources in the user's file, only the user's file decides it; a project's file can add patterns.
- Name the program in a pattern: `python qgraphs` rather than `qgraphs`, which would also stop `git add qgraphs.py` while the GPU is busy. A stop pattern wins over the others and runs whoever holds the resource, so `Stop-Process python` would end another folder's render.
- `gpu`, `ram` and `cpu` always mean the machine's: a project `holds` entry with one of those names becomes a `run` pattern of it.

**When the GPU is taken:**

- **Estimate.** Others see how long a hold should take: "gpu held by comfy-pc in comfy-studio for 40m, expects ~3h". It is the longest of the last five runs of the same pattern, or what the agent gave (`expect`).
- **In line.** A refused agent is put in line. When the resource frees, roster messages the first in line, which wakes an idle session. It has three minutes to take it before the next is messaged.
- **Waiting in place.** `mcp__roster__wait` waits inside one tool call (15 minutes by default, 60 at most), so the agent can then run its command.
- **Possibly stale.** A hold a quarter past its estimate (five minutes at least), or an hour old with none, is marked possibly stale. Its holder is told once, and refused agents are told to ask it.
- **Last resort.** A live holder that never releases is yours to clear, with `/roster free gpu`.

Several commands of one session on the GPU at once (parallel subagents) share its hold, which ends with the last of them. A resumed session does not take back the holds of the process before it.

### Scripts

`bin/roster-hold` takes a resource from a script, so scripts and agents exclude each other:

```
roster-hold gpu --as "training: lora-v2" -- python train.py   # held exactly as long as the command runs
roster-hold take gpu --pid <pid>                              # held while that process runs, or until released
roster-hold release gpu                                       # by the same user
```

`--wait <seconds>` waits for it; held by someone else, it exits 3 and names the holder. Claude Code puts `bin/` on the `PATH` of its own sessions only. A script elsewhere finds the current copy through `installPath` for the roster plugin in `~/.claude/plugins/installed_plugins.json`.

### Several users or harnesses on one machine

One-at-a-time resources are claimed in a folder, `~/.claude/roster/locks`. To make every OS user, axon agent and script on the machine exclude each other, give them all the same folder: an absolute path in `lockDir` in `~/.claude/roster.json`, or `ROSTER_LOCK_DIR`.

- Make it setgid and group-writable for a group they share (`chmod 2775`, no sticky bit), and give those users `umask 002`.
- Update every user's roster to 0.4.1 or later first. Older versions don't read `lockDir`, and clear claims that `roster-hold` keeps fresh.
- Claims are readable by every user on the machine. One holds a session's name and ids, the time, the process, host and user, and for `roster-hold` its `--as` or `--note` text, else the program's name without its arguments.

## For agents

The start note tells an agent all it needs. The tools load through ToolSearch:

| Tool | Does |
|---|---|
| `mcp__roster__board` | Everyone in the project at a glance, with changed files, holds, notes and the last runs. |
| `mcp__roster__hold` / `mcp__roster__release` | Holds or frees a resource no pattern covers, such as a running app being play-tested. Releasing one you only wait for takes you out of the line. |
| `mcp__roster__update` | Sets ready or work in progress, and up to ten short notes for peers. |
| `mcp__roster__wait` | Waits until a one-at-a-time machine resource is free and the agent is first in line. |

`/roster` shows the same board to you. `/roster free <resource>` frees a resource of this project or the machine from whoever holds it, and tells them. Only a person can run it: from a peer's or a plugin's prompt it is refused.

## Settings

One, in `/config` under roster:

| Setting | Values |
|---|---|
| When a command needs a resource a peer holds | `pause` (default): it does not run until the resource is free; the agent is told, and woken, when it is. `warn`: run it and add the note after. |

## Limits

- **Shell changes are matched by timing**, which is evidence, not proof. A change you or an editor make while an agent's command runs is listed as the agent's, and two agents whose commands overlap can both list one file (the board marks it). A change made between commands is on no card; the board lists it once. Nothing blocks on this, and nothing you build should.
- With over 500 uncommitted files, or outside git, only changes by the edit tools are tracked, and the card says so. A file deleted from the shell is on no card.
- Cards cover one machine. Liveness comes from Claude Code's own session list, which may change; roster then goes by each card's heartbeat, and a dead card lingers up to ten minutes.
- Machine holds and lines are seen by sessions that share one Claude folder. With a shared `lockDir`, other users are still refused and told who holds the resource, but don't share the line.
- roster sees only what agents run or declare: a render started by hand in Blender or ComfyUI's own app is invisible.

## Other machines

For agents on your other machines, use Claude Code's own messaging over Remote Control:

1. Turn on Remote Control on every machine: `/config` → **Enable Remote Control for all sessions**. On a server, keep a session running with `claude remote-control --name <name>` (in tmux or a service).
2. Sessions on other machines then show in `/peers` (ListAgents), labelled `Remote Control`. They have no card and are never on the board.
3. Name that session the machine's **desk** in `~/.claude/roster.json` on each machine that sends:

   ```json
   { "machines": [{ "desk": "<desk name>", "workers": "<worker prefix>", "about": "<what the machine is for>" }] }
   ```

   Each entry (three at most) adds one line to the start note: message the desk for work there, and if it starts workers named `<prefix><task>`, message the worker directly. `workers` and `about` are optional. A project's `machines` list replaces the user's.

A ready-made desk for a Linux server, with named workers that close themselves, is in [`server/`](server/README.md).

These messages pass through Anthropic's servers and need a claude.ai sign-in; messages on one machine never leave it. They are text only: push files to git first.

## hall

hall is an optional directory and message service, run on one server, that reaches across devices, folders, harnesses and people. Claude Code sessions sync with it through roster, sessions of axon (a coding agent built on Pi) through roster-axon.

roster talks to hall only if `~/.config/hall/client.json` exists (keep it outside every repo, readable only by you) and holds a token for Claude Code:

```json
{ "url": "http://<hall host>:<port>", "tokens": { "claude-code": "<token>", "axon": "<token>" } }
```

With no file, roster makes no network call and the three tools below don't exist. `HALL_CLIENT` names another path.

| Tool (Claude Code) | Arguments | Does |
|---|---|---|
| `mcp__roster__send` | `body`, and `replyTo` or `to` (person/device/project/name); optional `toSession`, `kind`, `mirror` | Sends a message. An answer needs only `replyTo`, the id in the message's last line. When several sessions share the address, the result lists them, each with its `toSession`. Nobody online there: queued for the first to come online; no session seen there in 7 days: refused. `mirror` records it in the thread and never delivers it. |
| `mcp__roster__list` | optional `scope` (`mine` or `all`), `project`, `device`, `online` | One line per session: address, harness, status, holds and session id. `all` shows other people's sessions, never their messages. |
| `mcp__roster__thread` | `thread`, the id of a message in it | Every message in the thread, oldest first. |

A message arrives with a first line naming the sender and its machine. It adds whose agent it is when it is another person's, and ` · axon` for an axon agent; hall takes both from the sender's token, so the sender can't set them:

```
[message from scribe on sam-laptop · sam's agent · axon]
  Draft is ready.
[to reply: roster send, replyTo m-1]
```

A busy agent gets it after its next tool call or when its turn ends. An idle one is woken with it, in an interactive session or a desk, never in a `claude -p` run. After you interrupt a session, messages wait until you type again.

A session that closes shows offline at once, one that dies after about 25 s, and one whose machine sleeps or loses its network within 70 s. When nothing has got through for 10 minutes, the session says so in one line, and in one more once messages get through again. Messages to it wait at hall meanwhile; one it sends while hall doesn't answer fails, and the agent is told. `/roster` ends with a line on the last outage and its cause. Each failed call is in Claude Code's debug log (`claude --debug`, or `/debug` in a session), on lines with `[roster]`.

### axon agents

axon is the author's coding agent, built on [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent). roster-axon ([`axon/`](axon/)) is roster for its interactive and RPC sessions. It is an ordinary Pi extension, so plain Pi can load it too. It uses the `axon` token, or the `pi` one. Its tools are `hall_send`, `hall_list` and `hall_thread`; without a token it registers none, and a token added later takes a restart.

- A session's name in its address is the one it had when it started, else `<project folder>-<first four characters of the session id>`.
- A busy session gets its messages when its run settles, as a new turn; after Esc, within 30 seconds.
- A body over about 2K tokens goes to a file, and the agent gets its first lines and the path.
- A `bash` command matching a one-at-a-time `machine` `run` pattern takes the same claim as roster does.
- A session that another tool drives over RPC (`BATON_TASK` set) keeps its card but gets no hall tools and no messages.

## Development

```
claude plugin validate .
claude plugin test .
claude --plugin-dir .
```

How it is meant to behave inside: [`docs/design.md`](docs/design.md). Claude Code facts the code relies on: [`docs/constraints.md`](docs/constraints.md).

## License

GPL-3.0. See [LICENSE](LICENSE).
