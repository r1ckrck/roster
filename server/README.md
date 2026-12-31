# Server desk

An optional setup for a Linux server that agents on your other machines can hand work to. One long-running Claude session, the **desk**, takes requests over Claude Code's own messaging and starts a named **worker** for each task. The asking agent then talks to the worker directly. A timer closes workers that are finished, dead or idle.

```
laptop agent ──SendMessage──▶ server-desk ──srv-spawn──▶ srv-<task> (tmux)
     ▲                                                        │
     └───────────────────── reports, follow-ups ──────────────┘
```

## Requirements

- Linux with systemd (the scripts read `/proc`).
- Claude Code, signed in with a claude.ai subscription (Pro, Max, Team or Enterprise). Remote Control does not work with an API key.
- tmux 3.0 or later, python3, bash, coreutils, awk and sed.
- Root access, once, for the user and for letting its services run at boot.

## Setup

The examples use the user `agent`, the work folder `/opt/desk` and the desk name `server-desk`. Change them to taste; the scripts read the folder and desk name from settings (step 4).

**1. A user for the agents.** A separate user with no sudo keeps the agents' reach to what you give it.

```
sudo useradd -m -s /bin/bash agent
sudo mkdir -p /opt/desk && sudo chown agent: /opt/desk
sudo loginctl enable-linger agent        # its services start at boot and run with nobody logged in
```

**2. Claude Code as that user.** Log in as `agent` (`sudo -iu agent`), install Claude Code, then:

- `claude auth login` and pick the claude.ai option.
- In `/opt/desk`, run `claude remote-control --spawn same-dir` once, answer `y` to **Enable Remote Control?**, then Ctrl+C. The service has no terminal to answer that question.
- In `~/.claude/settings.json`: `"permissions": { "defaultMode": "auto" }`. Auto mode only takes effect in the user's settings, not a project's.
- Run `claude` once in `/opt/desk` and accept the trust prompt. A worker can't answer that prompt, so `srv-spawn` refuses folders that aren't trusted. Trusting a folder covers everything below it, so trust the top folder you want workers in.
- To let workers reach other folders too, add them to `"permissions": { "additionalDirectories": [...] }`, and trust them the same way.

**3. This repo**, as `agent`:

```
git clone https://github.com/r1ckrck/roster.git ~/roster
```

**4. Settings (optional).** Defaults live in `server/bin/lib.sh`. To change any, create `~/.config/srv/env`:

```
SRV_DESK=server-desk      # the desk's session name, the default requester
SRV_DIR=/opt/desk         # where a worker starts when no folder is given
SRV_MAX=3                 # workers at once
SRV_IDLE_MAX=28800        # close after 8h with nothing in its transcript (seconds)
SRV_HALL_WAIT=45          # with hall set up: wait up to this for a new worker's first sync
```

**5. The desk service.** A user service of `agent`'s, so it is restarted and read without sudo. Edit `server/systemd/claude-desk.service` (folder, `--name` and `ROSTER_NAME`, the same name), then, as `agent`:

```
mkdir -p ~/.config/systemd/user
cp ~/roster/server/systemd/claude-desk.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now claude-desk
```

If `systemctl --user` fails with "Failed to connect to bus", the shell inherited another user's session (common after `su` or from a Claude shell). Run it as `env -u DBUS_SESSION_BUS_ADDRESS XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user ...`.

Restart it with `systemctl --user restart claude-desk`, which usually ends its workers too, and read its log with `journalctl --user -u claude-desk`. Its first start at boot can fail before the network is up; it is retried every 10 s.

The service's start-up session is the desk. Its roster card and hall address take `ROSTER_NAME`; Claude Code's own label (ListAgents, the app) shows a generated name until you open the desk in the Claude app and type `/rename server-desk`. That label holds across restarts. Other sessions you open on the server from the app keep their own names.

**6. The reap timer**, as `agent`:

```
cp ~/roster/server/systemd/srv-reap.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now srv-reap.timer
systemctl --user list-timers | grep srv-reap
```

**7. The rules.** Append [`CLAUDE.md.example`](CLAUDE.md.example) to `~agent/.claude/CLAUDE.md`, with your paths and desk name. Then restart the desk (`systemctl --user restart claude-desk`) so it reads them.

**8. Your other machines.** Turn on Remote Control on each (`/config` → **Enable Remote Control for all sessions**), install roster, and name the desk in `~/.claude/roster.json`:

```json
{ "machines": [{ "desk": "server-desk", "workers": "srv-", "about": "Linux server" }] }
```

**9. Try it.** From another machine, ask an agent to have `server-desk` start a worker that reports the server's uptime. The desk replies with the worker's name, the worker reports back, and within five minutes of finishing it is gone from `/peers`.

## How it works

| Script | Does |
|---|---|
| `srv-spawn <task> [dir] "<brief>" [--from <peer>] [--multi]` | Starts the worker `srv-<task>` in tmux (`-L srv`), with Remote Control and auto mode on, and a brief naming the worker, its task, its requester and how to finish. With hall set up, it prints the name once the worker is in hall's directory, or after `SRV_HALL_WAIT` seconds. Exits 0 started, 2 usage, 3 already running (prints the name to reuse), 4 at capacity, 5 folder not trusted, 6 failed to start. |
| `srv-done` | Run by a worker when its whole task is done. It only marks the worker's record, since auto mode blocks an agent from closing its own session. |
| `srv-reap` | Run by the timer. Closes workers that are done, dead, or have written nothing to their transcript for `SRV_IDLE_MAX`: one stuck on a hung tool or an unanswered prompt closes, and one that keeps working stays. It never touches sessions `srv-spawn` didn't start. |
| `srv-list` | Recorded workers: name, live/dead/done, status, idle seconds, requester, folder. |

A worker reports once and closes. With `--multi`, which the desk adds when a request says the work takes several exchanges, it stays until the requester says the whole task is done.

Records and the log (`srv.log`) are in `~/.local/state/srv/`.

## Good to know

- **The desk resumes its session** on every restart, from `~/.claude/projects/<folder>/bridge-pointer.json`, so changing `--name` doesn't rename it. For a fresh desk: stop the service, move that file aside, start it. "This folder is already served…" can then stop the first start; it clears within about a minute.
- **A running desk keeps its Claude Code version, plugins and CLAUDE.md** until you restart the service. `/reload-plugins` isn't available over Remote Control.
- **Group changes** (`usermod -aG`) need `sudo systemctl restart user@$(id -u agent)`, which restarts all the user's services. Restarting the desk alone keeps the old groups.

## Safety

- Agents in auto mode act without asking. Auto mode still stops for actions it judges risky, and those wait for you in the Claude app.
- Messages between machines, and the transcripts of sessions with Remote Control on, pass through Anthropic's servers.
- A message from another session can't approve a permission prompt or change settings; the receiving session's own rules apply.
- Keep the agent user unprivileged and give it only the folders it needs.
- The desk is the agent user's own service, so an agent can change and restart it.
