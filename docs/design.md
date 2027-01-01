# Design

The rules behind roster that `README.md` (what it does for its users) doesn't state.

## Principles
- roster informs; it doesn't interrupt. Peer news waits for the agent's next tool call or prompt. Only three things wake an idle agent: a resource it was refused is free, its own hold looks stale, or a hall message.
- An agent hears about the machine only while it matters: the start note has machine lines only while a one-at-a-time resource is held or awaited, and only the first in line is messaged when one frees.
- No helper process runs on any device. Each session's roster does its own work and talks to hall directly.
- roster works in full without hall. The public copy makes no network call unless the token file exists.

## Changed files
- They come from `git status` every 30 s, not from agents reporting them. A file is the session's if its edit tool touched it, or if its modification time falls inside one of the session's shell commands.
- A background job's window closes when the session is idle, after 10 minutes at most, so a dev server doesn't claim everyone's changes.

## Claims on one-at-a-time resources
- The claim file in the claim folder keeps two holders apart; a card only shows a hold. A claim never leaves its machine.
- A claim is taken by exclusive create, rewritten by its holder every 30 s and released by its owner.
- A claim under a minute old stands. After that, on its own host, it stands while its process runs, however old the file, because the machine may have slept. Where the process can't be checked (Windows, another host), it is taken over once its session is gone and a taker has seen it go unrefreshed for 45 s.
- One taker at a time replaces a stale claim, under a `<claim>.taking` guard file.
- A run freed by a person, cut by a session's end or a failed start doesn't count towards later estimates.

## hall
- Each machine's cards are the truth for that machine. roster copies them to hall for viewing from elsewhere, holds included, and nothing flows back.
- The send, list and thread tools take the same arguments and give the same results in Claude Code and axon, so one instruction serves both.
- A session keeps one request open at hall, which answers when a message arrives or after 45 s, and carries the card. A hall before 0.9.0 can't hold one and is synced every 30 s.
- A message counts as acknowledged only once the main agent has been shown it, never a subagent. Until then hall keeps it, so a session that closes first leaves it for the next one at its address.
- Message bodies are indented two spaces, so no line in one can pass for a header.
- axon aborts its run both on Esc and when it closes, as Pi does. roster-axon therefore holds messages back after an abort until its next tick, so a closing axon doesn't take one.
- A desk takes its name from `ROSTER_NAME`, because Claude Code retitles the session. Sessions and scripts below the desk inherit the variable and ignore it.
- `srv-spawn` gives out a worker's name only after the worker's first sync, so a message to it isn't refused as unknown.
