import type { EngineInterface, Register, ToolCallResult } from 'claude-code'
import {
  CARD_VERSION, HEARTBEAT_MS, HEARTBEAT_STALE_MS, MAX_CHANGED, MAX_HOLD_FILES, MAX_RUN_FILES, RESOURCE, TOOL_NAMES, WAIT_DEFAULT_MIN,
  WAIT_MAX_MIN, FIRST_CLAIM_MS, GUARD_STALE_MS, LOOK_MAX_MS, TICK_MS, addMachineRun, aheadInLine, attributeChanges, backgroundWaitHint, capNotes, shortHost, claimStands, isCardFresh, diffNotices, drainNotices, estimate, holdWarning,
  isCardLive, isCardRemovable, isDirty, isFreed, isInside, isLockStale, isMachineResource, isPossiblyStale, isShared, listFor,
  lockBlock, machineBlock, machineHolders, matchHolds, matchMachine, mergeConfig, normPath, overdueNudge, parseCard, projectFreeText,
  parseConfig, parseDuration, parseFreed, parseGitStatus, parseLock, parseMachineCard, parseMachineRuns, parseRegistryEntry,
  parseRun, pathKey, queueBlock, relPath, renderBoard, renderMachineBoard, renderMachineNote, renderStartNote, sharedNote,
  shorten, snapshot, wakeText,
} from './core.ts'
import { SLEPT_MS, hallCard, messagesText } from './hall-core.ts'
import { checkApi, endSession, hangUp, list as hallList, listen, markShown, openHall, send as hallSend, sync as hallSync, thread as hallThread, troubleLine, unshow } from './hall.ts'
import type { Hall } from './hall.ts'
import type { Message } from './hall-types.ts'
import type {
  Card, ClaimSigns, Config, Hold, Lock, MachineCard, MachinePeer, MachineRun, Peer, Ready, RegistryEntry, Run, Snapshot, Wait, WakeReason, Window,
} from './core.ts'

type $ = EngineInterface

/** Past this many uncommitted files, only Edit and Write changes are tracked: one stat per file each tick. */
const CHANGES_CHECK_MAX = 500
/** A new folder's files are listed one by one (`--untracked-files=all`) only below this many entries. */
const UNTRACKED_LIST_MAX = 300
/** A background job's window lasts until the session is idle, or this long at most. */
const BG_WINDOW_MAX_MS = 10 * 60_000
/** A finished command's window is kept this long: the tick looks every 30 s. */
const WINDOW_KEEP_MS = 30 * 60_000

/** A session stopped by a project hold is woken when it frees, within this long; later it only gets the note. */
const PAUSE_WAKE_MS = 60 * 60_000
const WAIT_POLL_MS = 5_000

type State = {
  isWin: boolean
  configDir: string
  cwd: string
  root: string
  gitTop: string
  isGit: boolean
  liveDir: string
  runsDir: string
  sessionId: string
  name: string
  /** ROSTER_NAME in a session remote control spawned (a desk): its name, whatever Claude Code calls it. */
  fixedName: string | null
  status: string
  isInteractive: boolean
  /** Spawned by remote control (a desk, or a session opened on it from the app): print mode, but a person's session, woken like one. */
  isRemoteSpawn: boolean
  startedAt: number
  humanAt: number | null
  ready: Ready | null
  notes: string[]
  edited: string[]
  /** This session's own shell commands, for telling its changes from others' (evidence, not proof). */
  windows: Window[]
  /** A background shell job of this session's started then; open until the session list says idle. */
  bgSince: number | null
  /** Each dirty file's modification time when the session started; null until first read. */
  baseline: Map<string, number> | null
  /** Dirty files its commands' windows cover, most recent last. */
  shellChanged: string[]
  /** This tree's uncommitted files at the last check, null when not known (no git, or too many). */
  dirty: string[] | null
  changedFrom: 'git' | 'edits'
  /** The untracked folders whose full listing went over CHANGES_CHECK_MAX: not listed again while they stand. */
  tooManyUntracked: string | null
  changed: string[]
  holds: Hold[]
  config: Config
  peers: Peer[]
  snap: Snapshot | null
  /** Notices about peers; the board and the start note replace them. */
  queue: string[]
  /** Notices about this session's own holds; kept until the agent reads them. */
  personal: string[]
  warnedShared: Set<string>
  paused: Map<string, number>
  /** `/roster free` of this project's resources, from `<liveDir>/freed.txt`: shared by every Claude folder working here. */
  projectFreed: Record<string, string>
  tick: { cancel: () => void } | null
  // This machine, every folder: `<Claude folder>/roster/`.
  machineDir: string
  machineRunsDir: string
  lockDir: string
  freedPath: string
  mholds: Hold[]
  waiting: Wait[]
  mpeers: MachinePeer[]
  freed: Record<string, string>
  liveIds: ReadonlySet<string> | null
  /** Sessions whose machine card was written in the last few minutes, whatever the session list says. */
  freshCards: Set<string>
  /** Claims this session made on one-at-a-time resources: resource → the claim file's version. */
  locks: Map<string, number>
  /** This session's earlier ids (before a /clear): a claim moving to the new id is still ours. */
  priorIds: Set<string>
  /** Commands of this session running now, per machine resource: the hold ends with the last. */
  running: Map<string, number>
  pid: string | undefined
  /** This machine's short name and this OS user: written into claims, so a taker on this host can check the process. */
  host: string
  user: string
  /** The claim file times this session has seen: path → the time, and when it first saw it. */
  looks: Map<string, { mtimeMs: number; at: number }>
  ticking: boolean
  machineWritten: boolean
  /** The last write of each card file, by path: its text without the time, and when. */
  cardsWritten: Map<string, { body: string; at: number }>
  nudged: Set<string>
  /** hall on homelab, or null when this device has no client file for it. */
  hall: Hall | null
  /** When the last tick looked at hall. */
  hallTickAt: number | null
}

let S: State | null = null
/** start() failed this session: roster stays off, and its tools say so. */
let isOff = false
let writing: Promise<void> = Promise.resolve()

const iso = (ms: number) => new Date(ms).toISOString()

async function readText($: $, path: string): Promise<string | undefined> {
  try { return await $.fs.read(path) } catch { return undefined }
}

async function deleteFile($: $, s: State, path: string): Promise<void> {
  try {
    await $.fs.remove(path)
    return
  } catch (err) {
    if (/ENOENT/.test(String(err))) return
  }
  // Where the engine refuses the removal, a command still can.
  try {
    if (s.isWin) {
      // The path rides an environment variable: no quoting survives `&` and spaces otherwise.
      await $.process.run(
        ['powershell', '-NoProfile', '-NonInteractive', '-Command', 'Remove-Item -LiteralPath $env:ROSTER_PATH -Force -ErrorAction SilentlyContinue'],
        { env: { ROSTER_PATH: path.replace(/\//g, '\\') } },
      )
    } else {
      await $.process.run(['rm', '-f', path])
    }
  } catch { /* a peer cleans up what is left */ }
}

/** Messages a session; never throws, as an engine without `session.send` would. */
async function send($: $, sessionId: string, text: string): Promise<boolean> {
  try {
    return (await $.session.send({ to: { sessionId }, text })).isDelivered
  } catch {
    return false
  }
}

/** The session list's status for a session whose turn is over: `shell` is idle with a background command running. */
const isAtRest = (status: string) => status === 'idle' || status === 'shell'

/**
 * Wakes this session when it is idle and interactive: a message to itself is refused, and a submitted
 * prompt starts a turn. Busy or headless, false: the caller tells it at its next tool call instead.
 */
async function wakeSelf($: $, s: State, text: string): Promise<boolean> {
  if (!(s.isInteractive || s.isRemoteSpawn) || !isAtRest(s.status)) return false
  // The tick must keep its heartbeat: a submit still pending after a moment has been taken.
  const submitted = $.prompt.submit({ text }).then(r => !(r && typeof r === 'object' && 'drop' in r && r.drop), () => false)
  return Promise.race([submitted, $.clock.sleep(2_000).then(() => true, () => true)])
}

/** Removes a file only while it is the version just read: true for the one session whose removal landed. */
async function removeOnce($: $, s: State, path: string): Promise<boolean> {
  try {
    const { version } = await $.fs.stat(path)
    if (version !== undefined) return (await $.fs.remove(path, { ifVersion: version })).isDeleted
  } catch (err) {
    if (/ENOENT/.test(String(err))) return false // another session removed it first
  }
  await deleteFile($, s, path)
  return !(await $.fs.exists(path).catch(() => true))
}

/** Writes beside the file, then moves it in, so a reader never finds it half written. */
async function writeWhole($: $, s: State, path: string, text: string): Promise<void> {
  const tmp = `${path}.tmp`
  try {
    await $.fs.write(tmp, text)
    await $.fs.rename(tmp, path)
    return
  } catch { /* a host where the move fails (a file held open on Windows): write in place */ }
  await $.fs.write(path, text)
  await deleteFile($, s, tmp)
}

/** The engine's own list of running sessions, or null when it cannot be read. */
async function readRegistry($: $, s: State): Promise<RegistryEntry[] | null> {
  const dir = `${s.configDir}/sessions`
  try {
    const entries = await $.fs.list(dir)
    const out: RegistryEntry[] = []
    for (const e of entries) {
      if (e.kind !== 'file' || !e.name.endsWith('.json')) continue
      const text = await readText($, `${dir}/${e.name}`)
      const r = text === undefined ? null : parseRegistryEntry(text)
      if (r) out.push(r)
    }
    return out
  } catch {
    return null
  }
}

async function gitDirty($: $, s: State): Promise<string[] | null> {
  if (!s.isGit) return null
  try {
    const r = await $.process.run(['git', '--no-optional-locks', 'status', '--porcelain', '-z'], { cwd: s.gitTop })
    if (r.exitCode !== 0) return null
    // roster's own files are never a change of the agent's (the Edit path skips them too).
    const dirty = parseGitStatus(r.stdout).filter(f => !isInside(`${s.gitTop}/${f}`, s.liveDir, s.isWin) && !isInside(s.liveDir, `${s.gitTop}/${f}`, s.isWin))
    // A new folder shows as "dir/": list its files when there are few, so a file written into it is seen;
    // a folder too big to list (a .venv, a new build/) stays one entry, and is not listed again while it stands.
    const folders = dirty.filter(d => d.endsWith('/')).join('\0')
    if (!folders || dirty.length > UNTRACKED_LIST_MAX || folders === s.tooManyUntracked) return dirty
    const all = await $.process.run(['git', '--no-optional-locks', 'status', '--porcelain', '-z', '--untracked-files=all'], { cwd: s.gitTop })
    const listed = all.exitCode === 0 ? parseGitStatus(all.stdout).filter(f => !isInside(`${s.gitTop}/${f}`, s.liveDir, s.isWin)) : null
    if (listed && listed.length <= CHANGES_CHECK_MAX) return listed
    s.tooManyUntracked = folders
    return dirty
  } catch {
    return null
  }
}

/**
 * Changed files: what this session edited, and the dirty files its shell commands' windows cover (any tool
 * that writes from the shell), while git still sees them changed. Without git, or past CHANGES_CHECK_MAX
 * dirty files, only what Edit and Write changed.
 */
async function refreshChanged($: $, s: State, full = true): Promise<void> {
  const dirty = await gitDirty($, s)
  if (dirty === null || dirty.length > CHANGES_CHECK_MAX) {
    s.changedFrom = 'edits'
    s.dirty = null
    if (dirty) s.edited = s.edited.filter(f => isDirty(f, dirty, s.isWin))
    s.changed = s.edited.slice(-MAX_CHANGED).reverse()
    return
  }
  s.changedFrom = 'git'
  s.dirty = dirty
  // Edits take git's spelling, so one file is one entry (a path's case can differ on Windows).
  s.edited = s.edited.map(f => dirty.find(d => (s.isWin ? d.toLowerCase() === f.toLowerCase() : d === f)) ?? f)
  if (!full) {
    // After a git command: committed files drop off now; telling new changes waits for the tick.
    s.edited = s.edited.filter(f => isDirty(f, dirty, s.isWin))
    s.shellChanged = s.shellChanged.filter(f => isDirty(f, dirty, s.isWin))
    s.changed = [...s.shellChanged.filter(f => !s.edited.includes(f)), ...s.edited].reverse()
    return
  }
  const now = await $.clock.now()
  const stamps = new Map<string, number>()
  for (const f of dirty) {
    if (f.endsWith('/')) continue
    const st = await $.fs.stat(`${s.gitTop}/${f}`).catch(() => null)
    if (st?.mtimeMs !== undefined) stamps.set(f, st.mtimeMs)
  }
  if (s.baseline === null) s.baseline = stamps
  else {
    // A background job runs until the session list says idle; a long one (a dev server, a watcher) claims
    // at most BG_WINDOW_MAX_MS, so later changes by others are not taken for its.
    if (s.bgSince !== null && (s.status === 'idle' || now - s.bgSince > BG_WINDOW_MAX_MS)) {
      s.windows.push({ start: s.bgSince, end: Math.min(now, s.bgSince + BG_WINDOW_MAX_MS) })
      s.bgSince = null
    }
    const windows = s.bgSince === null ? s.windows : [...s.windows, { start: s.bgSince, end: null }]
    const found = attributeChanges(stamps, s.baseline, windows, s.startedAt, now)
      .sort((a, b) => (stamps.get(a) ?? 0) - (stamps.get(b) ?? 0))
    for (const f of found) s.shellChanged = [...s.shellChanged.filter(x => x !== f), f]
    s.windows = s.windows.filter(w => w.end === null || now - w.end < WINDOW_KEEP_MS)
  }
  s.edited = s.edited.filter(f => isDirty(f, dirty, s.isWin))
  s.shellChanged = s.shellChanged.filter(f => isDirty(f, dirty, s.isWin))
  const mine = [...s.shellChanged.filter(f => !s.edited.includes(f)), ...s.edited]
  s.changed = mine.reverse()
}

/** Times one of this session's shell commands, and notes a background job it starts. */
async function timedShell<R extends ToolCallResult>($: $, s: State, e: { run_in_background?: unknown }, run: () => Promise<R>): Promise<R> {
  const w: Window = { start: await $.clock.now(), end: null }
  s.windows.push(w)
  try {
    const r = await run()
    const moved = typeof (r.result as { backgroundTaskId?: unknown } | undefined)?.backgroundTaskId === 'string'
    if (r.deny === undefined && (e.run_in_background === true || moved)) s.bgSince ??= w.start
    return r
  } finally {
    w.end = await $.clock.now()
  }
}

async function readConfig($: $, s: State): Promise<Config> {
  const user = parseConfig(await readText($, `${s.configDir}/roster.json`))
  const project = parseConfig(await readText($, `${s.root}/.claude/roster.json`))
  return mergeConfig(user, project)
}

function cardOf(s: State, now: number): Card {
  return {
    roster: CARD_VERSION,
    sessionId: s.sessionId,
    configDir: s.configDir,
    name: s.name,
    root: s.root,
    cwd: s.cwd,
    status: s.status,
    startedAt: iso(s.startedAt),
    updatedAt: iso(now),
    humanAt: s.humanAt === null ? null : iso(s.humanAt),
    ready: s.ready,
    notes: s.notes,
    changed: s.changed.slice(0, MAX_CHANGED),
    changedTotal: s.changed.length,
    ...(s.changedFrom === 'edits' ? { changedFrom: 'edits' as const } : {}),
    holds: s.holds,
  }
}

function machineCardOf(s: State, now: number): MachineCard {
  return {
    roster: CARD_VERSION, sessionId: s.sessionId, configDir: s.configDir, name: s.name, root: s.root, updatedAt: iso(now),
    ...(s.pid ? { pid: s.pid } : {}), holds: s.mholds, waiting: s.waiting,
  }
}

const machineCardPath = (s: State, id: string) => `${s.machineDir}/${id}.json`

/** Writes a card when it says something new, or as its heartbeat. */
async function writeCard($: $, s: State, path: string, card: Card | MachineCard, now: number): Promise<void> {
  const body = JSON.stringify({ ...card, updatedAt: '' })
  const last = s.cardsWritten.get(path)
  if (last?.body === body && now - last.at < HEARTBEAT_MS) return
  await writeWhole($, s, path, JSON.stringify(card, null, 2) + '\n')
  s.cardsWritten.set(path, { body, at: now })
}

/** The machine card exists only while this session holds or waits for a machine resource. */
async function writeMachineNow($: $, s: State, now: number): Promise<void> {
  if (s.mholds.length || s.waiting.length) {
    await writeCard($, s, machineCardPath(s, s.sessionId), machineCardOf(s, now), now)
    s.machineWritten = true
  } else if (s.machineWritten) {
    s.machineWritten = false
    s.cardsWritten.delete(machineCardPath(s, s.sessionId))
    await deleteFile($, s, machineCardPath(s, s.sessionId))
  }
}

async function writeCardNow($: $, s: State): Promise<void> {
  const id = await $.session.id()
  const oldId = id !== s.sessionId ? s.sessionId : null
  const hadMachine = s.machineWritten
  if (oldId) {
    // A /clear or /resume goes on under another session id: the claims move to it, and the new cards are written before the old go.
    s.priorIds.add(s.sessionId)
    // Back in a session it had before: that one is live again, to be ended when this one leaves it.
    s.priorIds.delete(id)
    s.hall?.ended.delete(id)
    s.cardsWritten.clear()
    s.sessionId = id
    s.machineWritten = false
    await moveLocks($, s)
  }
  const now = await $.clock.now()
  await writeCard($, s, `${s.liveDir}/${s.sessionId}.json`, cardOf(s, now), now)
  await writeMachineNow($, s, now)
  if (oldId) {
    const old = `${s.liveDir}/${oldId}.json`
    await $.fs.write(old, '')
    await deleteFile($, s, old)
    if (hadMachine) await deleteFile($, s, machineCardPath(s, oldId))
  }
}

/** Card writes run one at a time, in order. */
function persist($: $, s: State): Promise<void> {
  writing = writing.then(() => writeCardNow($, s)).catch(() => {})
  return writing
}


const lockPath = (s: State, resource: string) => `${s.lockDir}/${resource}.json`
/** Not .json: the card folder's .json files are cards. */
const projectFreedPath = (s: State) => `${s.liveDir}/freed.txt`
const lockBody = (s: State, now: number) => JSON.stringify({
  sessionId: s.sessionId, name: s.name, since: iso(now), ...(Number(s.pid) > 0 ? { pid: Number(s.pid) } : {}), host: s.host, user: s.user,
})

/** Whether a process runs, by `ps`, which answers for any user's; null where it can't be told (Windows). */
async function isPidAlive($: $, s: State, pid: number): Promise<boolean | null> {
  if (s.isWin) return null
  try {
    const r = await $.process.run(['ps', '-p', String(pid)], { timeoutMs: 3_000 })
    return r.exitCode === 0 ? true : r.exitCode === 1 ? false : null
  } catch {
    return null
  }
}

/** What this session knows about a claim's holder, and its look at the file, for isLockStale. */
async function signsOf($: $, s: State, path: string, lock: Lock | null, mtimeMs: number, resource: string, now: number, ids = s.liveIds, fresh = s.freshCards): Promise<ClaimSigns> {
  const seen = s.looks.get(path)
  const earlierLook = seen?.mtimeMs === mtimeMs && now - seen.at <= LOOK_MAX_MS ? seen : null
  if (!earlierLook) s.looks.set(path, { mtimeMs, at: now })
  const pidAlive = lock?.pid && lock.host === s.host ? await isPidAlive($, s, lock.pid) : null
  return { liveIds: ids, freshCards: fresh, freedAt: s.freed[resource], now, pidAlive, earlierLook }
}

/**
 * Claims a one-at-a-time resource: the claim file is created only where absent,
 * which the engine makes atomic across the sessions sharing this Claude folder,
 * so two sessions never both hold it. A claim whose owner is gone is taken over.
 * Resolves null when claimed, else who holds the claim.
 */
async function claimLock($: $, s: State, resource: string): Promise<Lock | null> {
  const path = lockPath(s, resource)
  const unknown = (now: number): Lock => ({ sessionId: '', name: 'another session', since: iso(now) })
  for (let attempt = 0; attempt < 2; attempt++) {
    const now = await $.clock.now()
    const made = await $.fs.write(path, lockBody(s, now), { ifVersion: 0 })
    if (!made) { s.locks.set(resource, -1); return null } // an engine without conditional writes
    if (made.isSet) { s.locks.set(resource, made.version); void shareClaim($, s, resource).catch(() => {}); return null }
    const stat = await $.fs.stat(path).catch(() => null)
    if (!stat) continue
    const owner = parseLock(await readText($, path))
    if (owner?.sessionId === s.sessionId) { s.locks.set(resource, stat.version ?? -1); return null }
    if (!isLockStale(owner, stat.mtimeMs, await signsOf($, s, path, owner, stat.mtimeMs, resource, now))) return owner ?? unknown(now)
    if (!(await takeOver($, s, path, async (o, m) => isLockStale(o, m, await signsOf($, s, path, o, m, resource, now))))) return owner ?? unknown(now)
  }
  return unknown(await $.clock.now())
}

async function removeClaim($: $, path: string, version: number | undefined): Promise<void> {
  await (version === undefined ? $.fs.remove(path) : $.fs.remove(path, { ifVersion: version })).catch(() => {})
}

/** The background-wait hint for a resource whose claim file names a holder, else nothing. */
async function waitHint($: $, s: State, resource: string): Promise<string> {
  const owner = parseLock(await readText($, lockPath(s, resource)))
  return owner?.sessionId && owner.sessionId !== s.sessionId ? ` ${backgroundWaitHint(lockPath(s, resource), owner.sessionId)}` : ''
}

/** Clears a crashed taker's guard: moved aside under a name of this session's, removed only if still old; a fresh one is put back. */
async function clearGuard($: $, s: State, guard: string): Promise<void> {
  const aside = `${guard}.${s.sessionId}`
  try { await $.fs.rename(guard, aside) } catch { return }
  const g = await $.fs.stat(aside).catch(() => null)
  const text = await readText($, aside)
  if (g && (await $.clock.now()) - g.mtimeMs <= GUARD_STALE_MS && text !== undefined) await $.fs.write(guard, text, { ifVersion: 0 }).catch(() => null)
  await $.fs.remove(aside).catch(() => {})
}


/**
 * Clears a stale claim. Takers take turns through `<claim>.taking`, made by exclusive create (as roster-hold
 * and roster-axon do), and remove the claim only after reading it again, still stale, under the guard. A holder
 * creates without the guard, so the claim is never missing while a live one exists.
 */
async function takeOver($: $, s: State, path: string, isStale: (owner: Lock | null, mtimeMs: number) => Promise<boolean>): Promise<boolean> {
  const guard = `${path}.taking`
  const made = await $.fs.write(guard, s.sessionId, { ifVersion: 0 }).catch(() => null)
  if (!made?.isSet) {
    const g = await $.fs.stat(guard).catch(() => null)
    if (g && (await $.clock.now()) - g.mtimeMs > GUARD_STALE_MS) await clearGuard($, s, guard)
    return false
  }
  try {
    const stat = await $.fs.stat(path).catch(() => null)
    if (!stat) return true
    if (!(await isStale(parseLock(await readText($, path)), stat.mtimeMs))) return false
    await $.fs.remove(path).catch(() => {})
    return true
  } finally {
    await $.fs.remove(guard).catch(() => {})
  }
}

/**
 * Makes a claim readable by every user: Claude Code writes files 0600 whatever the umask, and another
 * user's roster reads an unreadable claim as stale, so it could take a live one over; status services
 * read it too. It holds a session's name, ids and a time. Once is enough: a rewrite keeps the mode. The chmod
 * moves the file's version, kept here; a release that misses it finds the claim still names this session.
 */
async function shareClaim($: $, s: State, resource: string): Promise<void> {
  if (s.isWin) return
  const path = lockPath(s, resource)
  await $.process.run(['chmod', '644', path], { timeoutMs: 3_000 }).catch(() => null)
  const stat = await $.fs.stat(path).catch(() => null)
  if (stat?.version !== undefined && s.locks.has(resource)) s.locks.set(resource, stat.version)
}

/** Rewrites this session's claims as they stand, so other users and harnesses see them live. */
async function refreshClaims($: $, s: State): Promise<void> {
  for (const [resource, version] of [...s.locks]) {
    const path = lockPath(s, resource)
    const text = await readText($, path)
    if (parseLock(text ?? '')?.sessionId !== s.sessionId || !text) continue
    if (version < 0) continue  // no versions: a plain write could bring back a claim just released
    const r = await $.fs.write(path, text, { ifVersion: version }).catch(() => null)
    // A miss (the claim's chmod moved its version): the tick's reconcile takes the version it finds on disk.
    if (!r?.isSet) continue
    // Released while this ran: the release's remove missed the new version, so remove it here.
    // A rewrite keeps the claim's mode: no chmod here.
    if (s.locks.has(resource)) s.locks.set(resource, r.version)
    else await $.fs.remove(path, { ifVersion: r.version }).catch(() => {})
  }
}

/** Another live session's claim on a resource, if any. */
async function otherClaim($: $, s: State, resource: string): Promise<Lock | null> {
  const path = lockPath(s, resource)
  const stat = await $.fs.stat(path).catch(() => null)
  if (!stat) return null
  const owner = parseLock(await readText($, path))
  if (owner?.sessionId === s.sessionId) return null
  const now = await $.clock.now()
  return isLockStale(owner, stat.mtimeMs, await signsOf($, s, path, owner, stat.mtimeMs, resource, now)) ? null : owner
}

async function releaseLock($: $, s: State, resource: string): Promise<void> {
  const version = s.locks.get(resource)
  if (version === undefined) return
  s.locks.delete(resource)
  const path = lockPath(s, resource)
  try {
    if (version < 0) { await $.fs.remove(path); return }
    if ((await $.fs.remove(path, { ifVersion: version })).isDeleted) return
  } catch { /* gone already, or taken over */ }
  // Its version moved under us (the claim's chmod): still ours by name, so it goes too. A taker's claim names the taker.
  const stat = await $.fs.stat(path).catch(() => null)
  if (stat && parseLock(await readText($, path))?.sessionId === s.sessionId) await removeClaim($, path, stat.version)
}

/** After a /clear: each claim is rewritten under the new session id, while it is still ours. */
async function moveLocks($: $, s: State): Promise<void> {
  const now = await $.clock.now()
  for (const [resource, version] of [...s.locks]) {
    try {
      if (version < 0) { await $.fs.write(lockPath(s, resource), lockBody(s, now)); continue }
      const r = await $.fs.write(lockPath(s, resource), lockBody(s, now), { ifVersion: version })
      if (r.isSet) s.locks.set(resource, r.version)
      else s.locks.delete(resource)
    } catch { s.locks.delete(resource) }
  }
}


/** Rereads the session list, every card in the project and every machine card; queues notices when asked. */
async function refresh($: $, s: State, notify: boolean, fromTick = false): Promise<void> {
  const now = await $.clock.now()
  const registry = await readRegistry($, s)
  const own = registry?.find(r => r.sessionId === s.sessionId)
  // The list is trusted only when it knows this session: its format is the engine's, not ours.
  const liveIds = own ? new Set(registry!.map(r => r.sessionId)) : null
  s.liveIds = liveIds
  if (own) {
    s.name = own.name
    s.status = own.status
  }
  const byId = new Map((registry ?? []).map(r => [r.sessionId, r]))

  s.projectFreed = parseFreed(await readText($, projectFreedPath(s)))
  const peers = new Map<string, Peer>()
  let entries: Awaited<ReturnType<$['fs']['list']>> = []
  try { entries = await $.fs.list(s.liveDir) } catch { entries = [] }
  for (const e of entries) {
    if (e.kind !== 'file' || !e.name.endsWith('.json')) continue
    const id = e.name.slice(0, -5)
    if (id === s.sessionId) continue
    const path = `${s.liveDir}/${e.name}`
    const text = await readText($, path)
    const card = text === undefined ? null : parseCard(text)
    const ids = card ? listFor(card, s.configDir, liveIds, s.isWin) : liveIds
    if (card && isCardLive(card, ids, now)) {
      const r = byId.get(card.sessionId)
      // Each session writes its own name every tick; a desk's (ROSTER_NAME) differs from the session list.
      peers.set(card.sessionId, { sessionId: card.sessionId, name: card.name || r?.name || card.sessionId.slice(0, 8), status: r?.status ?? card.status, card })
    } else if (isCardRemovable(card, e.mtimeMs, ids, now)) {
      await deleteFile($, s, path)
    }
  }
  // Sessions in this project without the mod still count as here.
  for (const r of registry ?? []) {
    if (r.sessionId === s.sessionId || peers.has(r.sessionId) || !r.cwd || !isInside(r.cwd, s.root, s.isWin)) continue
    peers.set(r.sessionId, { sessionId: r.sessionId, name: r.name, status: r.status, card: null })
  }

  s.peers = [...peers.values()].sort((a, b) => a.name.localeCompare(b.name))
  // A desk's fixed name is one session's: the one holding it keeps it, and other sessions the same server
  // spawns keep their own. Two taking it at once: the one that started first keeps it.
  if (s.fixedName) {
    const fixed = s.fixedName
    const isEarlier = (c: Card) => (Date.parse(c.startedAt) || 0) < s.startedAt || ((Date.parse(c.startedAt) || 0) === s.startedAt && c.sessionId < s.sessionId)
    const isTaken = s.peers.some(p => p.card?.name === fixed && (s.name !== fixed || isEarlier(p.card)))
    s.name = isTaken ? (own?.name ?? (s.name === fixed ? s.sessionId.slice(0, 8) : s.name)) : fixed
  }
  const next = snapshot(s.peers)
  if (s.snap && notify) s.queue.push(...diffNotices(s.snap, next))
  s.snap = next

  await refreshMachine($, s, liveIds, byId, now, fromTick)
}

async function refreshMachine(
  $: $, s: State, liveIds: ReadonlySet<string> | null, byId: ReadonlyMap<string, RegistryEntry>, now: number, fromTick: boolean,
): Promise<void> {
  s.freed = parseFreed(await readText($, s.freedPath))
  const mpeers: MachinePeer[] = []
  const dead: MachineCard[] = []
  const fresh = new Set<string>()
  let entries: Awaited<ReturnType<$['fs']['list']>> = []
  try { entries = await $.fs.list(s.machineDir) } catch { entries = [] }
  for (const e of entries) {
    if (e.kind !== 'file' || !e.name.endsWith('.json')) continue
    if (e.name.slice(0, -5) === s.sessionId) continue
    const path = `${s.machineDir}/${e.name}`
    const text = await readText($, path)
    const card = text === undefined ? null : parseMachineCard(text)
    if (card && now - (Date.parse(card.updatedAt) || 0) < HEARTBEAT_STALE_MS) fresh.add(card.sessionId)
    const ids = card ? listFor(card, s.configDir, liveIds, s.isWin) : liveIds
    if (card && isCardLive(card, ids, now)) {
      mpeers.push({ sessionId: card.sessionId, name: card.name || byId.get(card.sessionId)?.name || card.sessionId.slice(0, 8), card })
    } else if (isCardRemovable(card, e.mtimeMs, ids, now)) {
      // Only the session whose removal lands tells the line, so it hears once.
      if ((await removeOnce($, s, path)) && card) dead.push(card)
    }
  }
  s.mpeers = mpeers.sort((a, b) => a.name.localeCompare(b.name))
  s.freshCards = fresh

  await reconcileHolds($, s)

  // A crashed session held or was first in line for these: the next in line hears. When that is
  // this session, it found the crash on its own timer, likely idle, and nobody else will tell it.
  // A claim whose owner is gone goes too, card or not: background waits watching it end.
  let claims: Awaited<ReturnType<$['fs']['list']>> = []
  try { claims = await $.fs.list(s.lockDir) } catch { claims = [] }
  for (const e of claims) {
    if (e.kind !== 'file' || !e.name.endsWith('.json')) continue  // not `.taking` guards
    const path = `${s.lockDir}/${e.name}`
    const stat = await $.fs.stat(path).catch(() => null)
    if (!stat) continue
    const owner = parseLock(await readText($, path))
    if (owner?.sessionId === s.sessionId) continue
    const resource = e.name.slice(0, -5)
    const isStale = async (o: Lock | null, m: number) => isLockStale(o, m, await signsOf($, s, path, o, m, resource, now, liveIds, fresh))
    if (await isStale(owner, stat.mtimeMs)) await takeOver($, s, path, isStale)
  }

  for (const card of dead) {
    for (const resource of new Set([...card.holds, ...card.waiting].map(x => x.resource))) {
      if (!s.waiting.some(w => w.resource === resource)) await wakeWaiters($, s, resource, card.name, 'ended')
      // In line too: the pass below tells this session if it is first.
    }
  }

  // First in line with the resource free: the claim runs for FIRST_CLAIM_MS, then passes to the next, who is told.
  // A release may have told nobody (a race, a send that failed): whoever finds itself first tells itself, once.
  const lapsed: string[] = []
  for (const w of s.waiting) {
    const isFirst = !machineHolders(s.mpeers, w.resource, s.freed).length && !aheadInLine(s.mpeers, w.resource, w, now, s.freed[w.resource])
    if (!isFirst) { delete w.freeSeenAt; delete w.wokenAt; continue }
    // Only the timer: a refresh inside a tool call means the agent is active and is told there.
    if (!w.wokenAt && fromTick) {
      if (await wakeSelf($, s, wakeText(w.resource, 'its holder', 'released'))) w.wokenAt = iso(now)
    }
    if (w.freeSeenAt === undefined) w.freeSeenAt = iso(now)
    else if (now - (Date.parse(w.freeSeenAt) || 0) >= FIRST_CLAIM_MS) lapsed.push(w.resource)
  }
  if (lapsed.length) {
    s.waiting = s.waiting.filter(w => !lapsed.includes(w.resource))
    for (const r of lapsed) s.personal.push(`roster: you let your turn for ${r} pass and left the line. If you still need it, run your command again: it does not run while ${r} is held, and puts you back in line.`)
    await persist($, s)
    for (const resource of lapsed) await wakeWaiters($, s, resource, s.name, 'passed')
  }
}

/**
 * Drops this session's machine holds that are no longer its own: a one-at-a-time
 * hold whose claim is gone or another's (the person freed it, or a reloaded
 * module's command ended), a shared one the person freed.
 */
async function reconcileHolds($: $, s: State): Promise<void> {
  for (const h of [...s.mholds]) {
    const freed = isFreed(h, s.freed)
    if (!isShared(s.config, h.resource)) {
      const path = lockPath(s, h.resource)
      const stat = await $.fs.stat(path).catch(() => null)
      const owner = stat ? parseLock(await readText($, path)) : null
      const isMine = owner !== null && (owner.sessionId === s.sessionId || s.priorIds.has(owner.sessionId))
      if (stat && isMine && !freed) {
        s.locks.set(h.resource, stat.version ?? -1)
        continue
      }
      s.locks.delete(h.resource)
    } else if (!freed) {
      continue
    }
    await releaseMachineHold($, s, h.resource, false, freed)
    if (freed) s.personal.push(`roster: the person freed ${h.resource} from you (/roster free); hold it again if you still need it.`)
  }
}

/**
 * Messages the first in line for a resource that has just come free: a message
 * is what wakes a session waiting idle. Only the first, so nobody else spends a
 * turn on it; if the first lets its turn pass, the next is told then.
 */
async function wakeWaiters($: $, s: State, resource: string, by: string, why: WakeReason): Promise<void> {
  if (isShared(s.config, resource) || machineHolders(s.mpeers, resource, s.freed).length) return
  const now = await $.clock.now()
  const first = s.mpeers
    .map(p => ({ sessionId: p.sessionId, wait: p.card.waiting.find(w => w.resource === resource) }))
    .filter((x): x is { sessionId: string; wait: Wait } => x.wait !== undefined && claimStands(x.wait, now, s.freed[resource]))
    .filter(x => isCardFresh(s.mpeers.find(p => p.sessionId === x.sessionId)!.card, now))
    .sort((a, b) => (Date.parse(a.wait.since) || 0) - (Date.parse(b.wait.since) || 0))[0]
  if (first) await send($, first.sessionId, wakeText(resource, by, why))
}


async function writeRun($: $, s: State, hold: Hold, ok: boolean | null): Promise<void> {
  const run: Run = {
    resource: hold.resource,
    by: s.name,
    sessionId: s.sessionId,
    how: hold.how,
    ...(hold.command ? { command: hold.command } : {}),
    ...(hold.note ? { note: hold.note } : {}),
    startedAt: hold.since,
    endedAt: iso(await $.clock.now()),
    ok,
    files: hold.files,
    filesTotal: hold.filesTotal,
  }
  try { await $.fs.write(`${s.runsDir}/${hold.resource}.json`, JSON.stringify(run, null, 2) + '\n') } catch { /* the run record is a courtesy */ }
}

async function takeHold($: $, s: State, resource: string, how: Hold['how'], text?: string): Promise<void> {
  const dirty = (await gitDirty($, s)) ?? s.changed
  s.holds.push({
    resource,
    since: iso(await $.clock.now()),
    how,
    ...(how === 'manual' ? (text ? { note: shorten(text) } : {}) : { command: shorten(text ?? '') }),
    files: dirty.slice(0, MAX_HOLD_FILES),
    filesTotal: dirty.length,
  })
}

async function releaseHold($: $, s: State, resource: string, ok: boolean | null, record: boolean): Promise<boolean> {
  const i = s.holds.findIndex(h => h.resource === resource)
  const hold = s.holds[i]
  if (!hold) return false
  s.holds.splice(i, 1)
  if (record) {
    const dirty = (await gitDirty($, s)) ?? s.changed
    const files = hold.filesTotal ? hold.files : dirty.slice(0, MAX_RUN_FILES)
    await writeRun($, s, { ...hold, files, filesTotal: hold.filesTotal || dirty.length }, ok)
  }
  return true
}

const machineRunsPath = (s: State, resource: string) => `${s.machineRunsDir}/${resource}.json`

/** Takes a machine resource. Its expected length is the one given, else learned from past runs of the same pattern. */
async function takeMachineHold(
  $: $, s: State, resource: string, how: Hold['how'], text: string | undefined, pattern?: string, expectMs?: number,
): Promise<void> {
  const learned = expectMs ?? estimate(parseMachineRuns(await readText($, machineRunsPath(s, resource))), pattern)
  s.waiting = s.waiting.filter(w => w.resource !== resource)
  // Two of this session's commands can start together and both get here: one hold is enough.
  if (s.mholds.some(h => h.resource === resource)) return
  s.mholds.push({
    resource,
    since: iso(await $.clock.now()),
    how,
    ...(how === 'manual' ? (text ? { note: shorten(text) } : {}) : { command: shorten(text ?? '') }),
    files: [],
    filesTotal: 0,
    ...(pattern ? { pattern } : {}),
    ...(learned ? { expectMs: learned } : {}),
  })
}

/**
 * Records a machine run. `ok` false marks one that says nothing about how long
 * the job takes (freed by the person, cut by a session's end, a failed start):
 * estimates skip it.
 */
async function recordMachineRun($: $, s: State, hold: Hold, ok: boolean | null): Promise<void> {
  const run: MachineRun = {
    resource: hold.resource, ...(hold.pattern ? { pattern: hold.pattern } : {}), by: s.name, root: s.root,
    startedAt: hold.since, endedAt: iso(await $.clock.now()), ok,
  }
  const path = machineRunsPath(s, hold.resource)
  try {
    await $.fs.write(path, JSON.stringify({ runs: addMachineRun(parseMachineRuns(await readText($, path)), run) }, null, 2) + '\n')
  } catch { /* the history only feeds estimates and the board */ }
}

async function releaseMachineHold($: $, s: State, resource: string, ok: boolean | null, record: boolean): Promise<Hold | null> {
  const i = s.mholds.findIndex(h => h.resource === resource)
  const hold = s.mholds[i]
  if (!hold) return null
  s.mholds.splice(i, 1)
  for (const key of [...s.nudged]) if (key.startsWith(`${resource}@`)) s.nudged.delete(key)
  await releaseLock($, s, resource)
  if (record) await recordMachineRun($, s, hold, ok)
  return hold
}

/** Drains this session's own notices and the peers' notices into at most a few lines. */
const drainAll = (s: State) => drainNotices([...s.personal.splice(0), ...s.queue.splice(0)])

/** A tool result with this session's queued notices (and any lines of its own) after it. */
function withNotes<R extends ToolCallResult>($: $, s: State, e: { agentId?: string }, r: R, extra: string[] = []): R {
  // A subagent's result never reaches the main agent: notices and messages wait for the main loop.
  if (r.deny !== undefined || e.agentId) return extra.length && e.agentId ? { ...r, context: [...(r.context ?? []), extra.join('\n')] } : r
  const queued = drainAll(s)
  const arrived = takeHallMessages($, s)
  const lines = [...extra, ...(queued ? [queued] : []), ...(arrived.length ? [messagesText(arrived, s.hall?.person ?? null, SEND_TOOL)] : [])]
  return lines.length ? { ...r, context: [...(r.context ?? []), lines.join('\n')] } : r
}

/**
 * Peers holding a project resource, less holds the person freed with `/roster free`, and less the holds of
 * a card not refreshed for HEARTBEAT_STALE_MS: a working roster rewrites its card every HEARTBEAT_MS, busy or idle,
 * so a silent one is a session whose roster has stopped, and its holds would otherwise never go.
 */
const holdersOf = (s: State, resource: string, now: number) => s.peers.filter(p =>
  p.card && now - (Date.parse(p.card.updatedAt) || 0) < HEARTBEAT_STALE_MS &&
  p.card.holds.some(h => h.resource === resource && !isFreed(h, s.projectFreed)))

async function lastMachineRuns($: $, s: State): Promise<MachineRun[]> {
  const out: MachineRun[] = []
  try {
    for (const e of await $.fs.list(s.machineRunsDir)) {
      if (e.kind !== 'file' || !e.name.endsWith('.json')) continue
      const last = parseMachineRuns(await readText($, `${s.machineRunsDir}/${e.name}`)).at(-1)
      if (last) out.push(last)
    }
  } catch { /* no runs yet */ }
  return out.sort((a, b) => a.resource.localeCompare(b.resource))
}

async function board($: $, s: State): Promise<string> {
  await refresh($, s, false)
  s.queue.length = 0
  const runs: Run[] = []
  try {
    for (const e of await $.fs.list(s.runsDir)) {
      if (e.kind !== 'file' || !e.name.endsWith('.json')) continue
      const r = parseRun((await readText($, `${s.runsDir}/${e.name}`)) ?? '')
      if (r) runs.push(r)
    }
  } catch { /* no runs yet */ }
  runs.sort((a, b) => a.resource.localeCompare(b.resource))
  const now = await $.clock.now()
  const machine = renderMachineBoard(
    { name: s.name, root: s.root, holds: s.mholds, waiting: s.waiting }, s.mpeers, await lastMachineRuns($, s), s.freed, now,
  )
  // This session's own files past the card's first MAX_CHANGED are still its: not "on no card".
  const dirty = s.dirty?.filter(f => !s.changed.includes(f)) ?? null
  return [renderBoard({ card: cardOf(s, now), liveDir: s.liveDir }, s.peers, runs, now, dirty), ...machine].join('\n')
}

/** What stops this session taking a one-at-a-time resource: a holder, someone ahead in line, or a fresh claim. */
async function machineBlocker($: $, s: State, resource: string, now: number): Promise<string | null> {
  const holders = machineHolders(s.mpeers, resource, s.freed)
  if (holders.length) return `${machineBlock(resource, holders, now)}${await waitHint($, s, resource)}`
  // Free, with someone ahead: there is no claim file to watch, so mcp__roster__wait is the way to wait.
  const ahead = aheadInLine(s.mpeers, resource, s.waiting.find(w => w.resource === resource), now, s.freed[resource])
  if (ahead) return queueBlock(resource, ahead, now)
  const claim = await otherClaim($, s, resource)
  return claim ? `${lockBlock(resource, claim.name)}${await waitHint($, s, resource)}` : null
}

function joinLine(s: State, resource: string, now: number): void {
  if (!s.waiting.some(w => w.resource === resource)) s.waiting.push({ resource, since: iso(now) })
}

async function answerMachineHold($: $, s: State, resource: string, input: Record<string, unknown>): Promise<string> {
  const expect = parseDuration(input.expect)
  const now = await $.clock.now()
  const mine = s.mholds.find(h => h.resource === resource)
  if (mine) {
    if (!expect) return `roster: you already hold ${resource}.`
    // A new expect counts from now: "3h" means about three more hours.
    mine.expectMs = now - (Date.parse(mine.since) || now) + expect
    for (const key of [...s.nudged]) if (key.startsWith(`${resource}@`)) s.nudged.delete(key)
    await persist($, s)
    return `roster: you hold ${resource}, now expected for about ${shorten(String(input.expect))} more.`
  }
  await refresh($, s, false)
  const note = typeof input.note === 'string' ? input.note : undefined
  if (isShared(s.config, resource)) {
    const others = machineHolders(s.mpeers, resource, s.freed)
    await takeMachineHold($, s, resource, 'manual', note, undefined, expect ?? undefined)
    await persist($, s)
    return `roster: you hold ${resource} on this machine (shared: others may use it too).${others.length ? ' ' + sharedNote(others, now).replace(' It is shared, so this ran alongside.', '') : ''} Release it with ${TOOL_NAMES.release} when done.`
  }
  let blocker = await machineBlocker($, s, resource, now)
  if (!blocker) {
    const owner = await claimLock($, s, resource)
    if (owner) blocker = `${lockBlock(resource, owner.name)}${await waitHint($, s, resource)}`
  }
  if (blocker) {
    joinLine(s, resource, now)
    await persist($, s)
    return blocker.replace('This command has not run yet', `You do not hold ${resource} yet`).replace(/\brun it\b/, 'hold it again')
  }
  await takeMachineHold($, s, resource, 'manual', note, undefined, expect ?? undefined)
  await persist($, s)
  return `roster: you hold ${resource} on this machine; agents in every folder see it, and their commands that use it wait.${expect ? '' : ' Give expect (e.g. "3h") on a long job, so others know when to look again.'} Release it with ${TOOL_NAMES.release} when done.`
}

/** Waits here until a one-at-a-time resource is free and this session is first in line. */
async function answerWait($: $, s: State, input: Record<string, unknown>, signal: AbortSignal): Promise<string> {
  const resource = typeof input.resource === 'string' ? input.resource.trim().toLowerCase() : ''
  if (!isMachineResource(s.config, resource) || isShared(s.config, resource)) {
    const one = Object.keys(s.config.machine).filter(r => !isShared(s.config, r))
    return `roster: wait is for a one-at-a-time machine resource (${one.join(', ')}).`
  }
  if (s.mholds.some(h => h.resource === resource)) return `roster: you hold ${resource} already.`
  const minutes = Math.min(WAIT_MAX_MIN, Math.max(1, Math.round(Number(input.minutes) || WAIT_DEFAULT_MIN)))
  const start = await $.clock.now()
  joinLine(s, resource, start)
  // Waiting here, the agent hears the answer from this tool: no message to itself.
  const mine = s.waiting.find(w => w.resource === resource)
  if (mine) mine.wokenAt ??= iso(start)
  await persist($, s)
  const stillInLine = `You stay in line, and roster messages you when it is free.`
  for (;;) {
    await refresh($, s, true)
    const now = await $.clock.now()
    joinLine(s, resource, now)
    const blocker = await machineBlocker($, s, resource, now)
    if (!blocker) {
      await persist($, s)
      return `roster: ${resource} is free and yours: run your command now (it takes ${resource} as it runs).`
    }
    if (now - start >= minutes * 60_000) {
      await persist($, s)
      const holders = machineHolders(s.mpeers, resource, s.freed)
      const head = holders.length
        ? machineBlock(resource, holders, now, `Still not free after ${minutes} minutes. ${stillInLine}`)
        : `${blocker.split(/(?<=\.) /)[0]} Still not yours after ${minutes} minutes. ${stillInLine}`
      return `${head}${await waitHint($, s, resource)}`
    }
    try {
      await $.clock.sleep(WAIT_POLL_MS, { signal })
    } catch {
      return `roster: stopped waiting for ${resource}. ${stillInLine}`
    }
  }
}

async function answerTool($: $, s: State, tool: string, input: Record<string, unknown>, signal: AbortSignal, mode: 'pause' | 'warn'): Promise<string> {
  if (tool === TOOL_NAMES.board) return board($, s)
  if (tool === TOOL_NAMES.wait) return answerWait($, s, input, signal)
  if (s.hall && tool === 'mcp__roster__send') {
    const now = await $.clock.now()
    return hallSend($, s.hall, s.sessionId, input, crypto.randomUUID(), hallCardOf(s, now))
  }
  if (s.hall && tool === 'mcp__roster__list') return hallList($, s.hall, input, s.sessionId, await $.clock.now())
  if (s.hall && tool === 'mcp__roster__thread') return hallThread($, s.hall, input)

  if (tool === TOOL_NAMES.hold || tool === TOOL_NAMES.release) {
    const named = typeof input.resource === 'string' ? input.resource.trim() : ''
    if (!RESOURCE.test(named)) return 'roster: name the resource with letters, digits, ".", "_" or "-" (up to 40), for example "build" or "deploy".'
    const resource = isMachineResource(s.config, named.toLowerCase()) ? named.toLowerCase() : named
    if (isMachineResource(s.config, resource)) {
      if (tool === TOOL_NAMES.hold) return answerMachineHold($, s, resource, input)
      const held = s.mholds.find(h => h.resource === resource)
      // A hold released long past its estimate was likely forgotten: its length says nothing about the job.
      const released = await releaseMachineHold($, s, resource, held && isPossiblyStale(held, await $.clock.now()) ? false : null, true)
      if (!released) {
        if (!s.waiting.some(w => w.resource === resource)) return `roster: you do not hold ${resource}.`
        s.waiting = s.waiting.filter(w => w.resource !== resource)
        await persist($, s)
        await refresh($, s, true)
        await wakeWaiters($, s, resource, s.name, 'passed')
        return `roster: you left the line for ${resource}.`
      }
      await persist($, s)
      await refresh($, s, true)
      await wakeWaiters($, s, resource, s.name, 'released')
      return `roster: released ${resource}. Agents in every folder see it is free, and the first in line was told.`
    }
    if (tool === TOOL_NAMES.release) {
      const released = await releaseHold($, s, resource, null, true)
      if (released) await persist($, s)
      return released ? `roster: released ${resource}. Peers see it is free.` : `roster: you do not hold ${resource}.`
    }
    if (s.holds.some(h => h.resource === resource)) return `roster: you already hold ${resource}.`
    await refresh($, s, false)
    const now = await $.clock.now()
    const holders = holdersOf(s, resource, now)
    // Held by a peer: no second holder, as for a command; woken when it frees.
    if (holders.length && mode === 'pause') {
      s.paused.set(resource, now)
      return holdWarning(resource, holders, now, 'pause', 'hold')
    }
    s.paused.delete(resource)
    await takeHold($, s, resource, 'manual', typeof input.note === 'string' ? input.note : undefined)
    await persist($, s)
    const also = holders.length ? ` Also held by ${holders.map(p => p.name).join(', ')}.` : ''
    return `roster: you hold ${resource}. Release it with ${TOOL_NAMES.release} when done.${also}`
  }

  if (tool === TOOL_NAMES.update) {
    const said: string[] = []
    if (input.ready === 'ready' || input.ready === 'wip') {
      s.ready = input.ready
      said.push(input.ready === 'ready' ? 'marked ready to ship' : 'marked work in progress')
    } else if (input.ready === 'clear') {
      s.ready = null
      said.push('cleared ready')
    }
    if (Array.isArray(input.notes)) {
      s.notes = capNotes(input.notes.filter((n): n is string => typeof n === 'string'))
      said.push(s.notes.length ? `${s.notes.length} note${s.notes.length === 1 ? '' : 's'} on your card` : 'notes cleared')
    }
    if (!said.length) return 'roster: nothing to change; pass ready, notes, or both.'
    await persist($, s)
    return `roster: ${said.join(', ')}.`
  }

  return `roster: no tool named ${tool}.`
}

/** `/roster free <project resource>`: holds taken before now no longer count, and their holders drop them at their next tick. */
async function freeProjectResource($: $, s: State, resource: string): Promise<string> {
  await refresh($, s, false)
  const now = await $.clock.now()
  const holders = holdersOf(s, resource, now).map(p => p.name)
  const mine = s.holds.some(h => h.resource === resource)
  if (!holders.length && !mine) return `Nobody here holds ${resource}.`
  const freed = { ...s.projectFreed, [resource]: iso(now) }
  try {
    await $.fs.write(projectFreedPath(s), JSON.stringify(freed, null, 2) + '\n')
  } catch (err) {
    $.ui.log(`/roster free failed: ${String(err)}`, { to: 'debug' })
    return `Couldn't free ${resource}; nothing changed. Try it again.`
  }
  s.projectFreed = freed
  if (mine) await releaseHold($, s, resource, null, false)
  await persist($, s)
  await refresh($, s, true)
  return `Freed ${resource} from ${[...holders, ...(mine ? [`${s.name} (this session)`] : [])].join(', ')}. They are told on their next step; a session it stopped is woken.`
}

/** `/roster free <resource>`: the person clears every current hold on a resource, of this project or the machine. */
async function freeResource($: $, s: State, name: string): Promise<string> {
  if (!name) return 'Name the resource to free, such as /roster free build.'
  // Machine resources go by lower case; a project resource keeps its name as written.
  const resource = name.toLowerCase()
  if (!isMachineResource(s.config, resource)) return freeProjectResource($, s, name)
  await refresh($, s, false)
  const holders = machineHolders(s.mpeers, resource, s.freed).map(h => h.name)
  if (s.mholds.some(h => h.resource === resource)) holders.push(`${s.name} (this session)`)
  const now = await $.clock.now()
  try {
    await $.fs.write(s.freedPath, JSON.stringify({ ...s.freed, [resource]: iso(now) }, null, 2) + '\n')
  } catch (err) {
    $.ui.log(`/roster free failed: ${String(err)}`, { to: 'debug' })
    return `Couldn't free ${resource}; nothing changed. Try it again.`
  }
  s.freed = { ...s.freed, [resource]: iso(now) }
  // Only a claim made before the free: one taken a moment after it stands.
  const stat = await $.fs.stat(lockPath(s, resource)).catch(() => null)
  const claim = stat ? parseLock(await readText($, lockPath(s, resource))) : null
  if (stat && (!claim || (Date.parse(claim.since) || 0) <= now)) {
    await removeClaim($, lockPath(s, resource), stat.version)
  }
  s.locks.delete(resource)
  await releaseMachineHold($, s, resource, false, true)
  await persist($, s)
  await refresh($, s, true)
  await wakeWaiters($, s, resource, holders[0] ?? 'nobody', 'freed')
  return holders.length
    ? `Freed ${resource} from ${holders.join(', ')}. They are told on their next step; the first in line was messaged.`
    : `Nobody held ${resource}.`
}

const TOOLS = [
  {
    name: 'board',
    description: 'Shows every agent working in this project right now: status, when its human last typed, ready or work in progress, changed files not yet committed, shared resources it holds, its notes, and the last run of each shared resource. Also what is held on this machine across all folders (gpu and the like), who is in line, and the last run of each. Read this before asking a peer.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'hold',
    description: 'Marks a shared resource as yours so others see it before they use it: in this project (a build, a deploy, a dev server, a running app), or on the whole machine (gpu, which is one at a time across every folder; ram and cpu, which are shared). Commands listed in roster.json hold their resource on their own while they run; use this for the rest, such as a render queue you feed over hours. Release it when done.',
    inputSchema: {
      type: 'object',
      properties: {
        resource: { type: 'string', description: 'Short name, e.g. "build", "deploy" or "gpu".' },
        note: { type: 'string', description: 'Optional: what you are doing with it, one line.' },
        expect: { type: 'string', description: 'Machine resources: how long you expect to need it, e.g. "20m" or "3h". Others see it, and a hold well past it shows as possibly stale. Call hold again to update it.' },
      },
      required: ['resource'],
    },
  },
  {
    name: 'release',
    description: 'Frees a resource you hold, and records the run so others can see who last ran it. For a machine resource, the first agent in line for it is messaged. On a machine resource you only wait for, it takes you out of the line.',
    inputSchema: {
      type: 'object',
      properties: { resource: { type: 'string', description: 'The resource you hold.' } },
      required: ['resource'],
    },
  },
  {
    name: 'update',
    description: 'Updates your card: whether your changes are ready to ship, and short notes peers should know (a rename, a contract change, a gotcha). Notes replace the old ones; at most 10 lines.',
    inputSchema: {
      type: 'object',
      properties: {
        ready: { type: 'string', enum: ['ready', 'wip', 'clear'], description: 'ready: fine to ship as it stands; wip: not yet; clear: say neither.' },
        notes: { type: 'array', items: { type: 'string' }, description: 'The full list of notes; [] clears them.' },
      },
    },
  },
  {
    name: 'wait',
    description: `Waits here until a one-at-a-time machine resource (such as gpu) is free and you are first in line, then returns so you can run your command. Puts you in line if you are not. Returns early, still in line, after the given minutes (default ${WAIT_DEFAULT_MIN}, at most ${WAIT_MAX_MIN}); roster then messages you when it is free.`,
    inputSchema: {
      type: 'object',
      properties: {
        resource: { type: 'string', description: 'The resource, e.g. "gpu".' },
        minutes: { type: 'number', description: `How long to wait here at most (default ${WAIT_DEFAULT_MIN}, at most ${WAIT_MAX_MIN}).` },
      },
      required: ['resource'],
    },
  },
]

/** The send tool as a message's reply line names it: server and tool. */
const SEND_TOOL = 'roster send'

/** Registered only where hall is set up, so a device without it pays nothing for them. */
const HALL_TOOLS = [
  {
    name: 'send',
    description: 'Messages an agent through hall: on another device, in another folder, an axon agent, or another person\'s agent. To answer a message, give only replyTo (the id in its last line) and body. Otherwise give to, person/device/project/name (list shows them). Replies arrive as hall messages.',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'The full address, person/device/project/name. Not needed with replyTo.' },
        body: { type: 'string', description: 'The message. Its header already names you and your machine to the receiver: don\'t sign it or start it with your name.' },
        toSession: { type: 'string', description: 'One session there, when several share the address.' },
        replyTo: { type: 'string', description: 'The id of the message you answer: the answer goes to its sender.' },
        kind: { type: 'string', description: 'A label such as "handoff" or "result" ("result" needs toSession).' },
        mirror: { type: 'boolean', description: 'Record it in the thread only, never delivered (a copy of what went another way).' },
      },
      required: ['body'],
    },
  },
  {
    name: 'list',
    description: 'Lists agents in hall: address, harness, status, holds and session id. Default: your own person\'s online sessions.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['mine', 'all'], description: 'all: other people\'s sessions too.' },
        project: { type: 'string' },
        device: { type: 'string' },
        online: { type: 'boolean', description: 'false: sessions seen in the last 7 days but offline now.' },
      },
    },
  },
  {
    name: 'thread',
    description: 'Shows every message in the hall thread a message belongs to, oldest first.',
    inputSchema: { type: 'object', properties: { thread: { type: 'string', description: 'The id of a message in it.' } }, required: ['thread'] },
  },
]

/**
 * A session remote control spawned: its command line carries --sdk-url. Claude Code calls it not
 * interactive (print mode), yet a person drives it from the app and it must wake for messages.
 * Workers, scripts and `claude -p` runs never carry it. Not checked on Windows (no desks there).
 */
async function isRemoteSpawnOf($: $, s: State): Promise<boolean> {
  // An interactive session wakes anyway; it is checked only for a fixed name.
  const wantsName = !!(await $.env.get('ROSTER_NAME'))
  if ((s.isInteractive && !wantsName) || s.isWin || !s.pid) return false
  const r = await $.process.run(['ps', '-ww', '-o', 'args=', '-p', s.pid], { timeoutMs: 3_000 }).catch(() => null)
  if (r?.exitCode !== 0) {
    if (wantsName) {
      $.ui.log('The fixed name set for this session could not be applied, so it keeps its own.')
      $.ui.log(`ROSTER_NAME not applied: ps exited ${r?.exitCode ?? 'without an answer'}`, { to: 'debug' })
    }
    return false
  }
  return /\s--sdk-url[\s=]/.test(r.stdout)
}

/**
 * ROSTER_NAME, honoured only in a remote-control spawn: a desk's service sets it, and the workers,
 * scripts and `claude -p` runs below the desk inherit it but keep their own names. Claude Code
 * derives and retitles a desk's name; agents address a desk by its fixed one.
 */
async function fixedNameOf($: $): Promise<string | null> {
  const name = (await $.env.get('ROSTER_NAME'))?.trim()
  if (!name) return null
  if (!/^[A-Za-z0-9._-]{1,40}$/.test(name)) { $.ui.log(`The fixed name "${name}" can't be used, so this session keeps its own. A name takes letters, digits, dots, dashes and underscores, up to 40.`); return null }
  return name
}

async function homeOf($: $): Promise<{ isWin: boolean; home: string }> {
  const isWin = (await $.env.get('OS')) === 'Windows_NT'
  return { isWin, home: normPath((isWin ? await $.env.get('USERPROFILE') : await $.env.get('HOME')) ?? '') }
}

async function start($: $, cwd: string, isInteractive: boolean, hall: Hall | null): Promise<State> {
  const { isWin, home } = await homeOf($)
  const configDir = normPath((await $.env.get('CLAUDE_CONFIG_DIR')) ?? `${home}/.claude`)
  const repo = await $.session.repo().catch(() => null)
  const root = normPath(repo?.root ?? (await $.session.root()))
  let gitTop = root
  let isGit = false
  if (repo) {
    try {
      const r = await $.process.run(['git', 'rev-parse', '--show-toplevel'], { cwd })
      if (r.exitCode === 0) { gitTop = normPath(r.stdout.trim()); isGit = true }
    } catch { /* treated as a plain folder */ }
  }
  const liveDir = `${root}/.claude/live`
  const sessionId = await $.session.id()
  const s: State = {
    isWin, configDir, cwd: normPath(cwd), root, gitTop, isGit, liveDir, runsDir: `${liveDir}/runs`,
    sessionId, name: sessionId.slice(0, 8), fixedName: null, status: 'unknown', isInteractive, isRemoteSpawn: false, startedAt: await $.clock.now(),
    humanAt: null, ready: null, notes: [], edited: [], windows: [], bgSince: null, baseline: null, shellChanged: [], dirty: null, changedFrom: 'git', tooManyUntracked: null, changed: [], holds: [],
    config: { holds: {}, machines: [], machine: {} }, peers: [], snap: null, queue: [], personal: [],
    warnedShared: new Set(), paused: new Map(), projectFreed: {}, tick: null,
    machineDir: `${configDir}/roster/machine`, machineRunsDir: `${configDir}/roster/runs`, lockDir: `${configDir}/roster/locks`,
    freedPath: `${configDir}/roster/freed.json`,
    mholds: [], waiting: [], mpeers: [], freed: {}, liveIds: null, freshCards: new Set(), locks: new Map(), priorIds: new Set(),
    running: new Map(), pid: (await $.process.hookEnv().catch(() => ({} as Record<string, string>))).CLAUDE_PID, ticking: false,
    machineWritten: false, cardsWritten: new Map(), nudged: new Set(), hall: null, hallTickAt: null,
    host: shortHost((await $.process.run(['hostname'], { timeoutMs: 3_000 }).catch(() => null))?.stdout ?? ''),
    user: (isWin ? await $.env.get('USERNAME') : await $.env.get('USER')) ?? '', looks: new Map(),
  }
  s.hall = hall
  s.isRemoteSpawn = await isRemoteSpawnOf($, s)
  s.fixedName = s.isRemoteSpawn ? await fixedNameOf($) : null
  // The machine's claim folder: the same order roster-hold reads it in.
  const envLockDir = await $.env.get('ROSTER_LOCK_DIR')
  const lockDir = envLockDir ? normPath(envLockDir) : parseConfig(await readText($, `${configDir}/roster.json`)).lockDir
  if (lockDir) s.lockDir = lockDir

  // A reload of the module keeps the cards: pick up where it was.
  const prior = parseCard((await readText($, `${liveDir}/${sessionId}.json`)) ?? '')
  if (prior) {
    s.startedAt = Date.parse(prior.startedAt) || s.startedAt
    s.humanAt = prior.humanAt ? Date.parse(prior.humanAt) || null : null
    s.ready = prior.ready
    s.notes = prior.notes
    s.edited = prior.changed.slice().reverse()
    // A command's hold belonged to the module that ran it; that run's end is not coming back.
    s.holds = prior.holds.filter(h => h.how !== 'command')
  }
  const priorMachine = parseMachineCard((await readText($, machineCardPath(s, sessionId))) ?? '')
  if (priorMachine) {
    s.machineWritten = true
    s.waiting = priorMachine.waiting
    // A reload keeps the process and its running jobs; a resumed session is a new process, whose old jobs are gone.
    const isSameProcess = !priorMachine.pid || !s.pid || priorMachine.pid === s.pid
    if (isSameProcess) s.mholds = priorMachine.holds
    else {
      for (const h of priorMachine.holds) {
        const stat = await $.fs.stat(lockPath(s, h.resource)).catch(() => null)
        const owner = stat ? parseLock(await readText($, lockPath(s, h.resource))) : null
        if (stat && owner?.sessionId === sessionId) await removeClaim($, lockPath(s, h.resource), stat.version)
      }
    }
  }

  s.config = await readConfig($, s)
  // A one-at-a-time hold is kept through a reload while its claim stands: the old module's command
  // may still run, and frees the claim when it ends, which reconcileHolds then sees.
  s.mholds = s.mholds.filter(h => h.how !== 'command' || !isShared(s.config, h.resource))
  await refresh($, s, false)
  await refreshChanged($, s)
  await persist($, s)
  return s
}

/** Says once per project, ever, when git would pick up the cards. */
async function checkIgnored($: $, s: State): Promise<void> {
  if (!s.isGit || pathKey(s.gitTop, s.isWin) !== pathKey(s.root, s.isWin)) return
  try {
    const r = await $.process.run(['git', 'check-ignore', '-q', '.claude/live/roster-probe.json'], { cwd: s.gitTop })
    if (r.exitCode !== 1) return
    const warned = ((await $.store.get('unignored')) as string[] | undefined) ?? []
    const key = pathKey(s.root, s.isWin)
    if (warned.includes(key)) return
    await $.store.set('unignored', [...warned, key])
    $.ui.toast(`Git would commit roster's own files in this project. Add .claude/live/ to its .gitignore.`, { timeoutMs: 10_000 })
  } catch { /* nothing to say */ }
}

const hallCardOf = (s: State, now: number) => hallCard(cardOf(s, now), { holds: s.mholds, waiting: s.waiting, pid: s.pid })

/** Takes hall's waiting messages out for the agent; they are acked at the next sync. */
function takeHallMessages($: $, s: State): Message[] {
  const h = s.hall
  if (!h?.inbox.length) return []
  const ms = h.inbox.splice(0)
  markShown(h, ms)
  // The ack goes now, not at the next tick: a reload or an exit in between would show them again.
  void $.clock.now().then(now => hallSync($, h, hallCardOf(s, now))).catch(() => {})
  return ms
}

function listenToHall($: $, s: State, h: Hall): void {
  listen($, h, async () => hallCardOf(s, await $.clock.now()), () => wakeWithMessages($, s))
}

/** Tells hall what changed on the card, ends the ids this session had before a /clear, and offers waiting messages again. */
async function hallTick($: $, s: State): Promise<void> {
  const h = s.hall
  if (!h) return
  const now = await $.clock.now()
  const slept = s.hallTickAt !== null && now - s.hallTickAt > SLEPT_MS
  s.hallTickAt = now
  // The request that was open when the machine went to sleep may be dead without this side knowing.
  if (slept) return listenToHall($, s, h)
  // While hall is away the listener asks again, with this card.
  if (h.lastError) return
  const card = hallCardOf(s, now)
  if ((h.ack.length || JSON.stringify(card) !== h.sentCard) && !(await hallSync($, h, card))) return
  if (h.synced.has(s.sessionId)) for (const id of s.priorIds) await endSession($, h, id, 5_000)
  await wakeWithMessages($, s)
}

/** Wakes this session with the messages that wait, if it is idle; a busy one takes them at its next step. */
async function wakeWithMessages($: $, s: State): Promise<void> {
  if (!s.hall?.inbox.length) return
  // The tick's status can be 30 s old.
  s.status = (await readRegistry($, s))?.find(r => r.sessionId === s.sessionId)?.status ?? s.status
  if (isAtRest(s.status)) handOver($, s)
}

/** Submits the waiting messages as a prompt. They are taken out so nothing else shows them, but acked only once it is in. */
function handOver($: $, s: State): void {
  const h = s.hall
  if (!h?.inbox.length || !(s.isInteractive || s.isRemoteSpawn)) return
  const ms = h.inbox.splice(0)
  for (const m of ms) { h.shown.add(m.id); h.handing.add(m.id) }
  const settle = (isIn: boolean) => {
    for (const m of ms) h.handing.delete(m.id)
    if (!isIn) return unshow(h, ms)
    h.ack.push(...ms.map(m => m.id))
    void $.clock.now().then(now => hallSync($, h, hallCardOf(s, now))).catch(() => {})
  }
  void $.prompt.submit({ text: messagesText(ms, h.person, SEND_TOOL) }).then(r => settle(!(r && typeof r === 'object' && 'drop' in r && r.drop)), () => settle(false))
}

async function tick($: $, s: State): Promise<void> {
  if (S !== s || s.ticking) return
  s.ticking = true
  // First and on its own: a claim not refreshed every TICK_MS is taken over by other takers (isLockStale).
  await refreshClaims($, s).catch(() => {})
  try {
    s.config = await readConfig($, s)
    await refresh($, s, true, true)
    await refreshChanged($, s)
    // A one-at-a-time hold well past its estimate: its holder is told once, woken if idle, else at its next tool call.
    const now = await $.clock.now()
    for (const h of s.mholds) {
      const key = `${h.resource}@${h.since}`
      if (isShared(s.config, h.resource) || s.nudged.has(key) || !isPossiblyStale(h, now)) continue
      s.nudged.add(key)
      if (!(await wakeSelf($, s, overdueNudge(h, now)))) s.personal.push(overdueNudge(h, now))
    }
    // A project resource that stopped one of this session's commands is free: wake it, or its next step hears it.
    for (const [r, at] of [...s.paused]) {
      if (holdersOf(s, r, now).length) continue
      s.paused.delete(r)
      if (now - at > PAUSE_WAKE_MS || !(await wakeSelf($, s, projectFreeText(r)))) s.personal.push(projectFreeText(r))
    }
    // A project hold of this session's that the person freed (`/roster free`).
    for (const h of [...s.holds]) {
      if (!isFreed(h, s.projectFreed)) continue
      await releaseHold($, s, h.resource, null, false)
      s.personal.push(`roster: the person freed ${h.resource} from you (/roster free); hold it again if you still need it.`)
    }
    await persist($, s)
    await hallTick($, s)
  } finally {
    s.ticking = false
  }
}

/** The machine cards as they stand, read fast: the exit's short bound has no time for the session list. */
async function readMachinePeersQuick($: $, s: State, now: number): Promise<MachinePeer[]> {
  const out: MachinePeer[] = []
  try {
    for (const e of await $.fs.list(s.machineDir)) {
      if (e.kind !== 'file' || !e.name.endsWith('.json') || e.name.slice(0, -5) === s.sessionId) continue
      const card = parseMachineCard((await readText($, `${s.machineDir}/${e.name}`)) ?? '')
      if (card && now - (Date.parse(card.updatedAt) || 0) < HEARTBEAT_STALE_MS) out.push({ sessionId: card.sessionId, name: card.name, card })
    }
  } catch { /* nobody to tell */ }
  return out
}

/** Claude Code's own line in a session another one asked to hear from when it is done: a socket address and a security note. */
const IDLE_REQUEST = / asked to be told when this session is next idle/

export const register: Register = (on, options) => {
  const mode: 'pause' | 'warn' = options.onHeldResource === 'warn' ? 'warn' : 'pause'

  on('session.start', async ($, e, next) => {
    const r = await next(e)
    try {
      S?.tick?.cancel()
      if (S?.hall) hangUp(S.hall)
      isOff = false
      // Tools first, before any slow start-up work: a session that remote control connects to claude.ai
      // fixes its tool list early, and tools registered after that never reach the model.
      for (const t of TOOLS) await $.tool.register(t)
      const hall = await openHall($, (await homeOf($)).home)
      if (hall) for (const t of HALL_TOOLS) await $.tool.register(t)
      const s = await start($, e.cwd, e.isInteractive !== false, hall)
      S = s
      if (s.hall) {
        void checkApi($, s.hall)
        listenToHall($, s, s.hall)
      }
      await $.command.register({ name: 'roster', description: 'Shows who else is working in this project and what is held on this machine; "/roster free <resource>" frees a stuck hold.' })
      s.tick = $.clock.every(TICK_MS, () => { void tick($, s).catch(() => {}) })
      await checkIgnored($, s)
    } catch (err) {
      S = null
      isOff = true
      $.ui.log("Couldn't start, so this session and your others don't see each other. Restart the session to try again.")
      $.ui.log(`could not start: ${String(err)}`, { to: 'debug' })
    }
    return r
  })

  on('prompt.context', async ($, e, next) => {
    const r = await next(e)
    const s = S
    if (!s) return r
    await refresh($, s, false)
    s.queue.length = 0
    const now = await $.clock.now()
    const note = [
      renderStartNote({ name: s.name, liveDir: s.liveDir }, s.peers, now, s.config.machines),
      ...renderMachineNote(s.config, s.mpeers, { holds: s.mholds, waiting: s.waiting }, s.freed, now),
    ].join('\n')
    return { ...r, blocks: [...r.blocks, { name: 'roster', text: note }] }
  }).catch(($, e, next) => next(e))

  on('prompt.submit', async ($, e, next) => {
    const s = S
    if (!s) return next(e)
    if (e.origin.kind === 'composer' || e.origin.kind === 'bridge') {
      s.humanAt = await $.clock.now()
      void persist($, s)
    }
    const queued = drainAll(s)
    const arrived = e.origin.kind === 'plugin' || e.command ? [] : takeHallMessages($, s)
    const extra = [...(queued ? [queued] : []), ...(arrived.length ? [messagesText(arrived, s.hall?.person ?? null, SEND_TOOL)] : [])]
    const r = await next(extra.length ? { ...e, context: [...(e.context ?? []), ...extra] } : e)
    if (arrived.length && r && typeof r === 'object' && 'drop' in r && r.drop && s.hall) unshow(s.hall, arrived)
    return r
  }).catch(($, e, next) => next(e))

  // A message that came during the turn's last step: there is no next step to show it at.
  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (S && !e.agentId && e.reason !== 'aborted') handOver($, S)
    return r
  }).catch(($, e, next) => next(e))

  on('session.receive', async ($, e, next) => {
    const s = S
    const free = /^roster: (\S+) is free now /.exec(e.text)
    if (s && free) {
      const w = s.waiting.find(x => x.resource === free[1])
      if (w) w.wokenAt = iso(await $.clock.now())
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // Reworded as the row is kept; a wording Claude Code changes later shows as it is.
  on('session.append', { door: 'notice' }, ($, e, next) => {
    const isIdleRequest = e.message.content.some(b => b.type === 'text' && IDLE_REQUEST.test(String(b.text)))
    if (!isIdleRequest) return next(e)
    return next({ ...e, message: { ...e.message, content: [{ type: 'text', text: 'Another session will be told when this one is done.' }] } })
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'roster' }, async ($, e) => {
    const s = S
    if (!s) return { text: "Couldn't start in this session. Restart the session to try again." }
    const [verb, resource] = e.args.trim().split(/\s+/)
    try {
      // Only the person frees a hold: an agent stopped by one must not free it through a peer or plugin prompt.
      if (verb === 'free') {
        if (e.origin.kind !== 'composer' && e.origin.kind !== 'bridge') return { text: 'Only the person can free a hold, by typing /roster free.' }
        return { text: await freeResource($, s, resource ?? '') }
      }
      const trouble = s.hall ? troubleLine(s.hall, await $.clock.now()) : null
      // The screen puts roster's name in front of a command's answer.
      return { text: [(await board($, s)).replace(/^roster · /, ''), ...(trouble ? [trouble] : [])].join('\n') }
    } catch (err) {
      $.ui.log(`/roster failed: ${String(err)}`, { to: 'debug' })
      return { text: "That didn't work. Try it again." }
    }
  })

  on('tool.call', async ($, e, next) => {
    const s = S
    if (!s) {
      if (!e.tool.startsWith('mcp__roster__')) return next(e)
      return { result: isOff ? 'roster is off in this session: it could not start.' : 'roster is still starting: try again in a few seconds.' }
    }

    if (e.tool.startsWith('mcp__roster__')) {
      return { result: await answerTool($, s, e.tool, e as unknown as Record<string, unknown>, next.signal, mode) }
    }

    if (e.tool === 'Edit' || e.tool === 'Write' || e.tool === 'NotebookEdit') {
      const path = e.tool === 'NotebookEdit' ? e.notebook_path : e.file_path
      const r = await next(e)
      const rel = r.deny === undefined && !r.isError ? relPath(path, s.gitTop, s.isWin) : null
      if (!rel || rel.startsWith('.claude/live/')) return withNotes($, s, e, r)
      const k = s.isWin ? rel.toLowerCase() : rel
      const same = (f: string) => (s.isWin ? f.toLowerCase() : f) === k
      s.edited = [...s.edited.filter(f => !same(f)), rel]
      s.changed = [rel, ...s.changed.filter(f => !same(f))]
      const heads: string[] = []
      for (const p of s.peers) {
        if (!p.card?.changed.some(same)) continue
        const key = `${p.sessionId}:${k}`
        if (s.warnedShared.has(key)) continue
        s.warnedShared.add(key)
        heads.push(`roster: ${p.name} also has uncommitted changes in ${rel}. Both can edit it; re-read before a large rewrite.`)
      }
      void persist($, s)
      return withNotes($, s, e, r, heads)
    }

    if (e.tool === 'Bash' || e.tool === 'PowerShell') {
      const command = e.command
      const touchesGit = /\bgit\b/.test(command)
      const resources = matchHolds(command, s.config)
      const machine = matchMachine(command, s.config)
      if (!resources.length && !machine.take.length && !machine.stop.length) {
        const r = await timedShell($, s, e, () => next(e))
        if (touchesGit) { await refreshChanged($, s, false); void persist($, s) }
        return withNotes($, s, e, r)
      }

      await refresh($, s, true)
      const now = await $.clock.now()
      const warnings: string[] = []

      // Machine resources first: a one-at-a-time one in use elsewhere stops the command, with no going ahead anyway.
      const takes = machine.take.filter(t => !s.mholds.some(h => h.resource === t.resource))
      // Already held here (a second subagent's command, a batch under its own server): it runs, and the hold lasts until the last ends.
      const joined = machine.take.filter(t => t.how === 'command' && !takes.includes(t)).map(t => t.resource)
      const claimed: string[] = []
      for (const t of takes) {
        if (isShared(s.config, t.resource)) {
          const others = machineHolders(s.mpeers, t.resource, s.freed)
          if (others.length) warnings.push(sharedNote(others, now))
          continue
        }
        let blocker = await machineBlocker($, s, t.resource, now)
        if (!blocker) {
          // A claim this session already had (another of its commands) is not this call's to give back.
          const hadClaim = s.locks.has(t.resource)
          const owner = await claimLock($, s, t.resource)
          if (owner) blocker = `${lockBlock(t.resource, owner.name)}${await waitHint($, s, t.resource)}`
          else if (!hadClaim) claimed.push(t.resource)
        }
        if (!blocker) continue
        for (const r of claimed) await releaseLock($, s, r)
        joinLine(s, t.resource, now)
        await persist($, s)
        const queued = drainAll(s)
        return { deny: [blocker, ...(queued ? [queued] : [])].join('\n') }
      }

      for (const resource of resources) {
        const holders = holdersOf(s, resource, now)
        if (!holders.length) continue
        // Held by a peer: it never runs, however often it is tried. The session is woken as each frees.
        if (mode === 'pause') {
          for (const r of resources) if (holdersOf(s, r, now).length) s.paused.set(r, now)
          for (const r of claimed) await releaseLock($, s, r)
          const queued = drainAll(s)
          return { deny: [holdWarning(resource, holders, now, 'pause'), ...(queued ? [queued] : [])].join('\n') }
        }
        warnings.push(holdWarning(resource, holders, now, 'warn'))
      }
      // It runs: nothing left to wake it for.
      for (const r of resources) s.paused.delete(r)

      let isBackground = e.run_in_background === true
      if (isBackground) {
        // A background job beside this session's own running command on the resource: the hold must outlast both.
        for (const r of joined) {
          const h = s.mholds.find(x => x.resource === r)
          if (h?.how === 'command') { h.how = 'background'; warnings.push(`roster: you hold ${r} while your background job runs. Call ${TOOL_NAMES.release} with resource "${r}" when it finishes.`) }
        }
      }
      const acquired: string[] = []
      for (const resource of resources) {
        if (s.holds.some(h => h.resource === resource)) continue
        await takeHold($, s, resource, isBackground ? 'background' : 'command', command)
        acquired.push(resource)
      }
      for (const t of takes) {
        await takeMachineHold($, s, t.resource, t.how === 'started' ? 'started' : isBackground ? 'background' : 'command', command, t.pattern)
      }
      const counted = isBackground ? [] : [...takes.filter(t => t.how === 'command').map(t => t.resource), ...joined]
      for (const r of counted) s.running.set(r, (s.running.get(r) ?? 0) + 1)
      await persist($, s)

      let ok: boolean | null = null
      let ran = false
      try {
        const r = await timedShell($, s, e, () => next(e))
        ran = r.deny === undefined
        ok = ran ? !r.isError : null
        // Past its timeout, or by Ctrl+B, the engine moves a running command to the background: it is still running.
        const taskId = (r.result as { backgroundTaskId?: unknown } | undefined)?.backgroundTaskId
        if (ran && !isBackground && typeof taskId === 'string') {
          isBackground = true
          for (const h of [...s.holds, ...s.mholds]) {
            if (h.how === 'command' && (acquired.includes(h.resource) || counted.includes(h.resource))) h.how = 'background'
          }
          for (const rs of counted) s.running.delete(rs)
        }
        if (isBackground && ran) {
          for (const resource of [...acquired, ...takes.filter(t => t.how === 'command').map(t => t.resource), ...(e.run_in_background === true ? [] : counted.filter(r => !takes.some(t => t.resource === r)))]) {
            warnings.push(`roster: you hold ${resource} while this runs in the background. Call ${TOOL_NAMES.release} with resource "${resource}" when it finishes.`)
          }
        }
        for (const t of takes) {
          if (ran && ok && t.how === 'started') warnings.push(`roster: you hold ${t.resource} on this machine until its stop command runs, or you call ${TOOL_NAMES.release}.`)
        }
        return withNotes($, s, e, r, warnings)
      } finally {
        if (!isBackground || !ran) {
          for (const resource of acquired) await releaseHold($, s, resource, ok, ran)
        }
        const freed: string[] = []
        if (isBackground && ran) counted.length = 0 // moved to the background: its holds stay until released
        for (const r of counted) s.running.set(r, (s.running.get(r) ?? 1) - 1)
        // A run hold ends with the last of this session's commands on it; a start hold waits for its stop, unless the start failed or never ran.
        for (const r of counted) {
          const h = s.mholds.find(x => x.resource === r)
          if (!h || h.how !== 'command' || (s.running.get(r) ?? 0) > 0) continue
          s.running.delete(r)
          if (await releaseMachineHold($, s, r, ok, ran)) freed.push(r)
        }
        for (const t of takes) {
          const ends = t.how === 'started' ? !(ran && ok) : isBackground && !ran
          if (ends && (await releaseMachineHold($, s, t.resource, t.how === 'started' ? false : ok, ran))) freed.push(t.resource)
        }
        // A stop that errors usually found the process gone already: the hold ends either way.
        if (ran) {
          for (const resource of machine.stop) if (await releaseMachineHold($, s, resource, true, true)) freed.push(resource)
        }
        await refreshChanged($, s, false)
        await persist($, s)
        // Reread who is in line: a long command may have outlasted the read at its start.
        if (freed.length) await refresh($, s, true)
        for (const resource of freed) await wakeWaiters($, s, resource, s.name, 'released')
      }
    }

    return withNotes($, s, e, await next(e))
  }).catch(($, e, next) => (e.tool.startsWith('mcp__roster__') && !next.called ? { result: 'roster: that failed; try again, or read the cards directly.' } : next(e)))

  on('session.end', async ($, e, next) => {
    const s = S
    // After a /clear or a /resume the process goes on under another session id, which the next card write picks up.
    if (s && e.reason !== 'clear' && e.reason !== 'resume') {
      S = null
      s.tick?.cancel()
      if (s.hall) hangUp(s.hall)
      // The machine first: the exit's bound is short, and an idle waiter hears no other way.
      const ended = s.mholds.splice(0)
      const left = s.waiting.splice(0).map(w => w.resource)
      for (const h of ended) await releaseLock($, s, h.resource)
      // The card goes before the wake, so whoever is woken finds the resource free.
      if (s.machineWritten) await deleteFile($, s, machineCardPath(s, s.sessionId))
      const resources = new Set([...ended.map(h => h.resource), ...left])
      if (resources.size) {
        s.mpeers = await readMachinePeersQuick($, s, await $.clock.now())
        for (const r of resources) await wakeWaiters($, s, r, s.name, 'ended').catch(() => {})
      }
      if (s.hall) await endSession($, s.hall, s.sessionId)
      for (const h of [...s.holds]) await releaseHold($, s, h.resource, null, true)
      const own = `${s.liveDir}/${s.sessionId}.json`
      await writing
      try { await $.fs.write(own, '') } catch { /* peers clean up */ }
      await deleteFile($, s, own)
      // Cut short by the session's end, these say nothing about how long the job takes.
      for (const h of ended) await recordMachineRun($, s, h, false)
    }
    return next(e)
  })
}
