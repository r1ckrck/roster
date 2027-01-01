// Pure logic: no `$`, no I/O.

export const CARD_VERSION = 1
export const MAX_NOTES = 10
export const MAX_NOTE_CHARS = 200
export const MAX_CHANGED = 30
export const MAX_HOLD_FILES = 20
export const MAX_RUN_FILES = 100
export const MAX_NOTICES = 6
export const MAX_MACHINES = 3
export const MAX_MACHINE_RUNS = 20
/** How many past runs of the same pattern an estimate looks at. */
export const ESTIMATE_RUNS = 5
/** A hold with no estimate counts as possibly stale after this long. */
export const NO_ESTIMATE_STALE_MS = 60 * 60_000
/** Past its estimate by a quarter of it, and at least this, a hold counts as possibly stale. */
export const STALE_GRACE_MS = 5 * 60_000
/** How long the first in line keeps first claim once it has seen the resource free. */
export const FIRST_CLAIM_MS = 3 * 60_000
export const WAIT_DEFAULT_MIN = 15
export const WAIT_MAX_MIN = 60
export const RESOURCE = /^[A-Za-z0-9._-]{1,40}$/
export const SESSION_NAME = /^[A-Za-z0-9._-]{1,64}$/

export type Ready = 'ready' | 'wip'

export type Hold = {
  resource: string
  since: string
  /** `started`: a machine hold taken by a start pattern, kept until a stop pattern. */
  how: 'command' | 'background' | 'manual' | 'started'
  command?: string
  note?: string
  files: string[]
  filesTotal: number
  /** Machine holds: the pattern that took it, and how long it is expected to last. */
  pattern?: string
  expectMs?: number
}

export type Card = {
  roster: number
  sessionId: string
  /** The writer's Claude folder, whose session list says whether it runs. */
  configDir: string
  name: string
  root: string
  cwd: string
  status: string
  startedAt: string
  updatedAt: string
  humanAt: string | null
  ready: Ready | null
  notes: string[]
  changed: string[]
  changedTotal: number
  /** `edits`: only what the Edit and Write tools changed (no git here, or too many changes to check). */
  changedFrom?: 'edits'
  holds: Hold[]
}

export type Run = {
  resource: string
  by: string
  sessionId: string
  how: Hold['how']
  command?: string
  note?: string
  startedAt: string
  endedAt: string
  ok: boolean | null
  files: string[]
  filesTotal: number
}

export type RegistryEntry = {
  sessionId: string
  name: string
  cwd: string
  status: string
}

export type Peer = {
  sessionId: string
  name: string
  status: string
  card: Card | null
}

/** Another machine's front desk: a session that starts workers there on request. */
export type Machine = { desk: string; workers: string; about: string }

/**
 * A resource of the whole machine (the GPU, RAM), seen from every folder.
 * `run` patterns hold it while their command runs; `start` patterns hold it
 * until a `stop` pattern runs. A `shared` one never blocks, only shows; absent
 * means one holder at a time, unless a built-in says otherwise.
 */
export type MachineResource = { shared?: boolean; run: string[]; start: string[]; stop: string[] }

export type Config = {
  holds: Record<string, string[]>
  machines: Machine[]
  machine: Record<string, MachineResource>
  /** The machine's claim folder, shared by every user and harness on it; the user's file alone sets it. */
  lockDir?: string
}

/** Known without config: one program at a time on the GPU; RAM and CPU are shared by nature. */
export const BUILTIN_MACHINE: Readonly<Record<string, MachineResource>> = {
  gpu: { shared: false, run: [], start: [], stop: [] },
  ram: { shared: true, run: [], start: [], stop: [] },
  cpu: { shared: true, run: [], start: [], stop: [] },
}

/** A session's machine holds and the machine resources it waits for, in `<Claude folder>/roster/machine/`. */
export type MachineCard = {
  roster: number
  sessionId: string
  configDir: string
  name: string
  root: string
  updatedAt: string
  /** The Claude Code process that wrote it: a resumed session is a new process, and its old holds are gone. */
  pid?: string
  holds: Hold[]
  waiting: Wait[]
}

/** In line for a machine resource since `since`; `freeSeenAt` once its owner saw it free; `wokenAt` once it was told. */
export type Wait = { resource: string; since: string; freeSeenAt?: string; wokenAt?: string }

export type MachineRun = { resource: string; pattern?: string; by: string; root: string; startedAt: string; endedAt: string; ok: boolean | null }

export type MachinePeer = { sessionId: string; name: string; card: MachineCard }


/** Forward slashes, no trailing slash (a bare drive or `/` keeps its own). */
export function normPath(p: string): string {
  const s = p.replace(/\\/g, '/')
  return s.length > 1 && s.endsWith('/') && !/^[A-Za-z]:\/$/.test(s) ? s.replace(/\/+$/, '') : s
}

/** The form two paths are compared in: Windows paths are case-insensitive. */
export function pathKey(p: string, isWin: boolean): string {
  const n = normPath(p)
  return isWin ? n.toLowerCase() : n
}

export function isInside(p: string, root: string, isWin: boolean): boolean {
  const a = pathKey(p, isWin)
  const r = pathKey(root, isWin)
  return a === r || a.startsWith(r.endsWith('/') ? r : r + '/')
}

/** `file` relative to `root` with forward slashes, or null when outside it. */
export function relPath(file: string, root: string, isWin: boolean): string | null {
  const f = normPath(file)
  const r = normPath(root)
  if (!isInside(f, r, isWin)) return null
  const rest = f.slice(r.length).replace(/^\/+/, '')
  return rest === '' ? null : rest
}


/** Paths from `git status --porcelain -z`; a rename keeps only its new path. */
export function parseGitStatus(z: string): string[] {
  const parts = z.split('\0')
  const out: string[] = []
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i] ?? ''
    if (entry.length < 4) continue
    const xy = entry.slice(0, 2)
    out.push(entry.slice(3))
    if (xy.includes('R') || xy.includes('C')) i++
  }
  return out
}

/** Whether `rel` is dirty: listed itself, or under an untracked folder git lists as `dir/`. */
export function isDirty(rel: string, dirty: readonly string[], isWin: boolean): boolean {
  const k = isWin ? rel.toLowerCase() : rel
  return dirty.some(d => {
    const dk = isWin ? d.toLowerCase() : d
    return dk === k || (dk.endsWith('/') && k.startsWith(dk))
  })
}


const patternList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((p): p is string => typeof p === 'string' && p.trim() !== '') : []

/**
 * A machine entry as written: a list is its `run` patterns; an object may say
 * `shared` and give `run`, `start` and `stop`. `shared` stays absent unless
 * written, so the merge can tell a choice from a default.
 */
function parseMachineEntry(v: unknown): MachineResource | null {
  if (Array.isArray(v)) return { run: patternList(v), start: [], stop: [] }
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  return {
    ...(typeof o.shared === 'boolean' ? { shared: o.shared } : {}),
    run: patternList(o.run), start: patternList(o.start), stop: patternList(o.stop),
  }
}

export function parseConfig(text: string | undefined): Config {
  const holds: Record<string, string[]> = {}
  const machines: Machine[] = []
  const machine: Record<string, MachineResource> = Object.create(null)
  if (!text) return { holds, machines, machine }
  let raw: unknown
  try { raw = JSON.parse(text) } catch { return { holds, machines, machine } }
  const h = (raw as { holds?: unknown })?.holds
  if (h && typeof h === 'object') {
    for (const [resource, patterns] of Object.entries(h as Record<string, unknown>)) {
      if (!RESOURCE.test(resource) || !Array.isArray(patterns)) continue
      const list = patternList(patterns)
      if (list.length) holds[resource] = list
    }
  }
  const mr = (raw as { machine?: unknown })?.machine
  if (mr && typeof mr === 'object' && !Array.isArray(mr)) {
    for (const [name, v] of Object.entries(mr as Record<string, unknown>)) {
      if (!RESOURCE.test(name)) continue
      const entry = parseMachineEntry(v)
      if (entry) machine[name.toLowerCase()] = entry
    }
  }
  const m = (raw as { machines?: unknown })?.machines
  if (Array.isArray(m)) {
    for (const entry of m) {
      if (machines.length === MAX_MACHINES) break
      const { desk, workers, about } = (entry ?? {}) as Record<string, unknown>
      if (typeof desk !== 'string' || !SESSION_NAME.test(desk)) continue
      machines.push({
        desk,
        workers: typeof workers === 'string' && SESSION_NAME.test(workers) ? workers : '',
        about: typeof about === 'string' ? about.trim().slice(0, MAX_NOTE_CHARS) : '',
      })
    }
  }
  const lockDir = (raw as { lockDir?: unknown })?.lockDir
  const isAbsolute = typeof lockDir === 'string' && /^(\/|[A-Za-z]:[\\/])/.test(lockDir)
  return { holds, machines, machine, ...(isAbsolute ? { lockDir: normPath(lockDir) } : {}) }
}

const union = (a: readonly string[], b: readonly string[]) => [...new Set([...a, ...b])]

/**
 * The project's file wins over the user's: resource by resource, and machines
 * as a whole list. Machine resources are the machine's: the built-ins, then the
 * user's file, which alone decides `shared` for a resource it or a built-in
 * names; a project only adds patterns. A project or user `holds` entry named
 * like a machine resource adds `run` patterns to it instead.
 */
export function mergeConfig(user: Config, project: Config): Config {
  // No prototype: a resource named "constructor" is just a name.
  const machine: Record<string, MachineResource> = Object.create(null)
  for (const [r, b] of Object.entries(BUILTIN_MACHINE)) machine[r] = { ...b }
  const own = (r: string) => (Object.hasOwn(machine, r) ? machine[r] : undefined)
  for (const [r, u] of Object.entries(user.machine ?? {})) {
    machine[r] = { shared: u.shared ?? own(r)?.shared ?? false, run: u.run, start: u.start, stop: u.stop }
  }
  for (const [r, p] of Object.entries(project.machine ?? {})) {
    const base = own(r)
    machine[r] = base
      ? { ...base, run: union(base.run, p.run), start: union(base.start, p.start), stop: union(base.stop, p.stop) }
      : { shared: p.shared ?? false, run: p.run, start: p.start, stop: p.stop }
  }
  const holds: Record<string, string[]> = {}
  for (const [r, patterns] of Object.entries({ ...user.holds, ...project.holds })) {
    const m = own(r.toLowerCase())
    if (m) machine[r.toLowerCase()] = { ...m, run: union(m.run, patterns) }
    else holds[r] = patterns
  }
  return { holds, machines: project.machines.length ? project.machines : user.machines, machine, ...(user.lockDir ? { lockDir: user.lockDir } : {}) }
}

export const isMachineResource = (config: Config, resource: string) => Object.hasOwn(config.machine, resource)
export const isShared = (config: Config, resource: string) => isMachineResource(config, resource) && config.machine[resource]!.shared === true

export type MachineMatch = { take: { resource: string; pattern: string; how: 'command' | 'started' }[]; stop: string[] }

/**
 * Machine resources a command takes or frees. A stop pattern wins over a start
 * or run pattern of the same resource; a start pattern over a run pattern.
 */
export function matchMachine(command: string, config: Config): MachineMatch {
  const c = command.toLowerCase()
  const found = (patterns: readonly string[]) => patterns.find(p => c.includes(p.toLowerCase()))
  const out: MachineMatch = { take: [], stop: [] }
  for (const [resource, m] of Object.entries(config.machine)) {
    if (found(m.stop)) { out.stop.push(resource); continue }
    const started = found(m.start)
    if (started) { out.take.push({ resource, pattern: started, how: 'started' }); continue }
    const ran = found(m.run)
    if (ran) out.take.push({ resource, pattern: ran, how: 'command' })
  }
  return out
}

/** Resources whose patterns appear in the command, case-insensitively. */
export function matchHolds(command: string, config: Config): string[] {
  const c = command.toLowerCase()
  return Object.entries(config.holds)
    .filter(([, patterns]) => patterns.some(p => c.includes(p.toLowerCase())))
    .map(([resource]) => resource)
}


export function parseCard(text: string): Card | null {
  try {
    const c = JSON.parse(text) as Partial<Card>
    if (typeof c?.sessionId !== 'string' || typeof c.name !== 'string') return null
    return {
      roster: typeof c.roster === 'number' ? c.roster : CARD_VERSION,
      sessionId: c.sessionId,
      configDir: typeof c.configDir === 'string' ? c.configDir : '',
      name: c.name,
      root: typeof c.root === 'string' ? c.root : '',
      cwd: typeof c.cwd === 'string' ? c.cwd : '',
      status: typeof c.status === 'string' ? c.status : 'unknown',
      startedAt: typeof c.startedAt === 'string' ? c.startedAt : '',
      updatedAt: typeof c.updatedAt === 'string' ? c.updatedAt : '',
      humanAt: typeof c.humanAt === 'string' ? c.humanAt : null,
      ready: c.ready === 'ready' || c.ready === 'wip' ? c.ready : null,
      notes: Array.isArray(c.notes) ? c.notes.filter(n => typeof n === 'string') : [],
      changed: Array.isArray(c.changed) ? c.changed.filter(n => typeof n === 'string') : [],
      changedTotal: typeof c.changedTotal === 'number' ? c.changedTotal : 0,
      ...(c.changedFrom === 'edits' ? { changedFrom: 'edits' as const } : {}),
      holds: Array.isArray(c.holds) ? c.holds.filter(h => typeof h?.resource === 'string') : [],
    }
  } catch {
    return null
  }
}

export function parseRun(text: string): Run | null {
  try {
    const r = JSON.parse(text) as Run
    return typeof r?.resource === 'string' && typeof r.by === 'string' ? r : null
  } catch {
    return null
  }
}

export function parseMachineCard(text: string): MachineCard | null {
  try {
    const c = JSON.parse(text) as Partial<MachineCard>
    if (typeof c?.sessionId !== 'string' || typeof c.name !== 'string') return null
    return {
      roster: typeof c.roster === 'number' ? c.roster : CARD_VERSION,
      sessionId: c.sessionId,
      configDir: typeof c.configDir === 'string' ? c.configDir : '',
      name: c.name,
      root: typeof c.root === 'string' ? c.root : '',
      updatedAt: typeof c.updatedAt === 'string' ? c.updatedAt : '',
      ...(typeof c.pid === 'string' ? { pid: c.pid } : {}),
      holds: Array.isArray(c.holds) ? c.holds.filter(h => typeof h?.resource === 'string' && typeof h.since === 'string') : [],
      waiting: Array.isArray(c.waiting) ? c.waiting.filter(w => typeof w?.resource === 'string' && typeof w.since === 'string') : [],
    }
  } catch {
    return null
  }
}

/** A resource's run history, newest last; unreadable entries dropped. */
export function parseMachineRuns(text: string | undefined): MachineRun[] {
  try {
    const raw = JSON.parse(text ?? '') as { runs?: unknown }
    return Array.isArray(raw?.runs)
      ? (raw.runs as MachineRun[]).filter(r => typeof r?.startedAt === 'string' && typeof r.endedAt === 'string')
      : []
  } catch {
    return []
  }
}

/** `/roster free` records: resource → when the person freed it. */
export function parseFreed(text: string | undefined): Record<string, string> {
  try {
    const raw = JSON.parse(text ?? '') as Record<string, unknown>
    const out: Record<string, string> = {}
    for (const [r, at] of Object.entries(raw ?? {})) if (RESOURCE.test(r) && typeof at === 'string') out[r] = at
    return out
  } catch {
    return {}
  }
}

export function addMachineRun(runs: readonly MachineRun[], run: MachineRun): MachineRun[] {
  return [...runs, run].slice(-MAX_MACHINE_RUNS)
}

export function parseRegistryEntry(text: string): RegistryEntry | null {
  try {
    const r = JSON.parse(text) as Record<string, unknown>
    if (typeof r.sessionId !== 'string') return null
    return {
      sessionId: r.sessionId,
      name: typeof r.name === 'string' ? r.name : r.sessionId.slice(0, 8),
      cwd: typeof r.cwd === 'string' ? r.cwd : '',
      status: typeof r.status === 'string' ? r.status : 'unknown',
    }
  } catch {
    return null
  }
}

/** Notes as stored: trimmed, non-empty, at most MAX_NOTES of MAX_NOTE_CHARS. */
export function capNotes(notes: readonly string[]): string[] {
  return notes
    .map(n => n.replace(/\s+/g, ' ').trim())
    .filter(n => n !== '')
    .slice(0, MAX_NOTES)
    .map(n => (n.length > MAX_NOTE_CHARS ? n.slice(0, MAX_NOTE_CHARS - 1) + '…' : n))
}

export const LIVE_GRACE_MS = 60_000
export const HEARTBEAT_STALE_MS = 3 * 60_000
/** An unchanged card is written again this often: a tick can fail or run late before the card reads as stale. */
export const HEARTBEAT_MS = 90_000
export const DEAD_DELETE_MS = 10 * 60_000

/**
 * Whether a card's session is running. With the engine's session list
 * (`liveIds`) the list decides, a card written in the last minute aside
 * (a session that just started or was just cleared); without it, the card's
 * own heartbeat does.
 */
export function isCardLive(card: Pick<Card, 'sessionId' | 'updatedAt'>, liveIds: ReadonlySet<string> | null, now: number): boolean {
  const age = now - (Date.parse(card.updatedAt) || 0)
  if (liveIds) return liveIds.has(card.sessionId) || age < LIVE_GRACE_MS
  return age < HEARTBEAT_STALE_MS
}

/**
 * The session list a card is judged by: ours only when the card was written
 * from the same Claude folder. Another OS user's sessions are not in our list,
 * so their cards go by heartbeat instead of looking dead.
 */
export function listFor(card: Pick<Card, 'configDir'>, configDir: string, liveIds: ReadonlySet<string> | null, isWin: boolean): ReadonlySet<string> | null {
  return card.configDir && pathKey(card.configDir, isWin) === pathKey(configDir, isWin) ? liveIds : null
}

export function isCardRemovable(card: Pick<Card, 'sessionId' | 'updatedAt'> | null, mtimeMs: number, liveIds: ReadonlySet<string> | null, now: number): boolean {
  if (card === null) return now - mtimeMs > LIVE_GRACE_MS
  if (isCardLive(card, liveIds, now)) return false
  return liveIds !== null || now - (Date.parse(card.updatedAt) || 0) > DEAD_DELETE_MS
}


export function age(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.round(m / 60)
  if (h < 48) return `${h}h`
  return `${Math.round(h / 24)}d`
}

const since = (iso: string | null, now: number) => (iso ? age(now - (Date.parse(iso) || now)) : '?')

/** A label that tells apart agents that share a name. */
export function labels(peers: readonly { sessionId: string; name: string }[]): Map<string, string> {
  const counts = new Map<string, number>()
  for (const p of peers) counts.set(p.name, (counts.get(p.name) ?? 0) + 1)
  return new Map(peers.map(p => [p.sessionId, (counts.get(p.name) ?? 0) > 1 ? `${p.name} (${p.sessionId.slice(0, 6)})` : p.name]))
}

function holdText(h: Hold, now: number): string {
  const what = h.how === 'manual' ? h.note : h.command
  return `${h.resource} for ${since(h.since, now)}${what ? ` (${what})` : ''}`
}

/** One line about one agent, for the start note and the board. */
export function peerLine(p: Peer, label: string, now: number): string {
  const parts = [label, p.status]
  const c = p.card
  if (!c) return [...parts, 'no roster card'].join(' · ')
  parts.push(c.humanAt ? `human ${since(c.humanAt, now)} ago` : 'no human input yet')
  if (c.ready) parts.push(c.ready === 'ready' ? 'ready to ship' : 'work in progress')
  if (c.holds.length) parts.push('holds ' + c.holds.map(h => holdText(h, now)).join(', '))
  if (c.changedTotal) parts.push(`${c.changedTotal} changed file${c.changedTotal === 1 ? '' : 's'}`)
  return parts.join(' · ')
}

export const TOOL_NAMES = {
  board: 'mcp__roster__board',
  hold: 'mcp__roster__hold',
  release: 'mcp__roster__release',
  update: 'mcp__roster__update',
  wait: 'mcp__roster__wait',
}

/** How an agent reaches another machine through its desk; one line. */
export function machineLine(m: Machine): string {
  const where = m.about ? `Other machine (${m.about})` : 'Other machine'
  // A worker treats a one-off request as its whole task and closes itself after reporting.
  const finish = m.workers
    ? ` It starts a worker named ${m.workers}<task> and replies with the name; message that worker directly (if a new worker is not reachable yet, list peers with ListAgents and retry). A worker closes itself after its report, unless your request says the work takes several exchanges: then keep using it and tell it once the whole task is done.`
    : ' Tell it once the whole task is done, not after each step.'
  return `${where}: for work there, message "${m.desk}" (SendMessage).${finish}`
}

/** What the agent reads once per conversation: at most ~10 lines, plus one per configured machine. */
export function renderStartNote(
  me: { name: string; liveDir: string },
  peers: readonly Peer[],
  now: number,
  machines: readonly Machine[] = [],
): string {
  const l = labels(peers)
  const shown = peers.slice(0, 4)
  const lines = [
    `roster is on: agents working in this project can see each other. You are "${me.name}".`,
    `Each live agent has a card in ${me.liveDir}/ (JSON: status, changed files, holds, notes); runs/ keeps the last run of each shared resource.`,
  ]
  if (shown.length === 0) lines.push('No other agents are here now.')
  else {
    lines.push('Here now:')
    for (const p of shown) lines.push('- ' + peerLine(p, l.get(p.sessionId) ?? p.name, now))
    if (peers.length > shown.length) lines.push(`- and ${peers.length - shown.length} more (see the board)`)
  }
  lines.push(
    `Tools (load with ToolSearch): ${TOOL_NAMES.board} shows everyone; ${TOOL_NAMES.hold} and ${TOOL_NAMES.release} mark a shared resource such as a build or deploy; ${TOOL_NAMES.update} sets ready or work in progress and short notes for peers.`,
    'Look at the cards before asking a peer; message one (SendMessage) only for what the cards cannot answer. The board lists every agent in this project; any other peer in ListAgents is in another folder or on another machine.',
  )
  for (const m of machines) lines.push(machineLine(m))
  return lines.join('\n')
}

/** A span when one of this session's own shell commands ran; `end` null while it runs. */
export type Window = { start: number; end: number | null }

/** A file's change within this much of a command's start or end counts as the command's. */
export const WINDOW_PAD_MS = 2_000

/**
 * The dirty files a session's own shell commands most likely changed: a modification time that moved
 * since the session's start (or the file was clean then) and falls inside one of its command windows.
 * Evidence, not proof: two sessions busy at once can both claim one change, and a write that is no
 * command's (a person, an editor) is no session's. Nothing may refuse or block on it.
 */
export function attributeChanges(
  stamps: ReadonlyMap<string, number>, baseline: ReadonlyMap<string, number>, windows: readonly Window[], startedAt: number, now: number,
): string[] {
  const out: string[] = []
  for (const [path, m] of stamps) {
    if (baseline.get(path) === m || m < startedAt - WINDOW_PAD_MS) continue
    if (windows.some(w => m >= w.start - WINDOW_PAD_MS && m <= (w.end ?? now) + WINDOW_PAD_MS)) out.push(path)
  }
  return out
}

export function renderBoard(
  me: { card: Card; liveDir: string },
  peers: readonly Peer[],
  runs: readonly Run[],
  now: number,
  /** This tree's uncommitted files, when known: those on no card get one plain line. */
  dirty: readonly string[] | null = null,
): string {
  const all: Peer[] = [{ sessionId: me.card.sessionId, name: me.card.name, status: me.card.status, card: me.card }, ...peers]
  const l = labels(all)
  const out = [`roster · ${me.liveDir}`]
  for (const p of all) {
    const label = (l.get(p.sessionId) ?? p.name) + (p.sessionId === me.card.sessionId ? ' (you)' : '')
    out.push(peerLine(p, label, now))
    const c = p.card
    if (!c) continue
    if (c.changed.length) {
      const shown = c.changed.slice(0, 8)
      const more = Math.max(c.changedTotal, c.changed.length) - shown.length
      out.push(`  changed${c.changedFrom === 'edits' ? ' (by Edit and Write only)' : ''}: ${shown.join(', ')}${more > 0 ? ` (+${more} more)` : ''}`)
      // A file another card lists too: both sessions' commands ran when it changed.
      const shared = c.changed.filter(f => all.some(o => o !== p && o.card?.changed.includes(f)))
      if (shared.length) out.push(`  also on another card: ${shared.slice(0, 5).join(', ')}`)
    }
    for (const h of c.holds) if (h.filesTotal) out.push(`  ${h.resource} will include ${h.filesTotal} changed file${h.filesTotal === 1 ? '' : 's'}`)
    for (const n of c.notes) out.push(`  note: ${n}`)
  }
  if (dirty) {
    const carded = new Set(all.flatMap(p => p.card?.changed ?? []))
    const rest = dirty.filter(f => !carded.has(f))
    if (rest.length) out.push(`uncommitted here, on no card (you, an editor or another tool): ${rest.slice(0, 5).join(', ')}${rest.length > 5 ? ` (+${rest.length - 5} more)` : ''}`)
  }
  if (runs.length) {
    out.push('last runs:')
    for (const r of runs) {
      const result = r.ok === null ? '' : r.ok ? ', ok' : ', failed'
      out.push(`- ${r.resource}: ${r.by}, ended ${age(now - (Date.parse(r.endedAt) || now))} ago${result}, ${r.filesTotal} changed file${r.filesTotal === 1 ? '' : 's'} in`)
    }
  }
  return out.join('\n')
}


export type Snapshot = Map<string, { name: string; holds: Set<string> }>

export function snapshot(peers: readonly Peer[]): Snapshot {
  return new Map(peers.map(p => [p.sessionId, { name: p.name, holds: new Set(p.card?.holds.map(h => h.resource) ?? []) }]))
}

/** One line per change worth an interruption: joins, leaves, holds taken and freed. */
export function diffNotices(prev: Snapshot, next: Snapshot): string[] {
  const out: string[] = []
  for (const [id, n] of next) {
    const p = prev.get(id)
    if (!p) {
      out.push(`roster: ${n.name} joined.`)
      for (const r of n.holds) out.push(`roster: ${n.name} holds ${r}.`)
      continue
    }
    for (const r of n.holds) if (!p.holds.has(r)) out.push(`roster: ${n.name} took ${r}.`)
    for (const r of p.holds) if (!n.holds.has(r)) out.push(`roster: ${r} is free (${n.name} released it).`)
  }
  for (const [id, p] of prev) {
    if (next.has(id)) continue
    out.push(`roster: ${p.name} left.`)
    for (const r of p.holds) out.push(`roster: ${r} is free (${p.name} left).`)
  }
  return out
}

/** Drains queued notices into at most MAX_NOTICES lines. */
export function drainNotices(queue: string[]): string | null {
  if (queue.length === 0) return null
  const lines = [...new Set(queue.splice(0, queue.length))]
  const shown = lines.slice(0, MAX_NOTICES)
  if (lines.length > shown.length) shown.push(`roster: ${lines.length - shown.length} more changes; ${TOOL_NAMES.board} shows them.`)
  return shown.join('\n')
}

export function holdWarning(resource: string, holders: readonly Peer[], now: number, mode: 'pause' | 'warn', what: 'command' | 'hold' = 'command'): string {
  const who = holders
    .map(p => {
      const h = p.card?.holds.find(x => x.resource === resource)
      return `${p.name}${h ? ` for ${since(h.since, now)}${h.command ? ` (${h.command})` : h.note ? ` (${h.note})` : ''}` : ''}`
    })
    .join(', ')
  if (mode === 'warn') return `roster: ${resource} is held by ${who}. This ran alongside it.`
  const names = holders.map(p => p.name).join(', ')
  const one = holders.length === 1
  const stopped = what === 'hold' ? `You do not hold it; you can take it once ${resource} is free` : `This command has not run, and runs only once ${resource} is free`
  return `roster: wait: ${resource} is held by ${who}. ${stopped}. roster tells you when it is free, and wakes you if your turn is over: ${what === 'hold' ? 'hold it' : 'run it'} then. Or ask ${names} (SendMessage) to release it when done. If ${one ? 'it does' : 'they do'} not answer and the hold looks stuck, the person can run \`/roster free ${resource}\`.`
}

/** What wakes a session whose command a project hold stopped, once the resource is free. */
export const projectFreeText = (resource: string) => `roster: ${resource} is free now: run the command, or take the hold, that it stopped, if you still need it.`


/** "90s", "20m", "3h", "1h30m", or a number of minutes; null when unreadable or not above zero. */
export function parseDuration(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? Math.round(value * 60_000) : null
  if (typeof value !== 'string') return null
  const t = value.trim().toLowerCase().replace(/\s+/g, '')
  if (/^\d+(\.\d+)?$/.test(t)) return parseDuration(Number(t))
  const parts = [...t.matchAll(/(\d+(?:\.\d+)?)([hms])/g)]
  if (!parts.length || parts.map(p => p[0]).join('') !== t) return null
  const unit = { h: 3_600_000, m: 60_000, s: 1000 } as const
  const ms = parts.reduce((sum, p) => sum + Number(p[1]) * unit[p[2] as keyof typeof unit], 0)
  return ms > 0 ? Math.round(ms) : null
}

/**
 * The longest of the last few good runs of the same pattern, or null with none.
 * One pattern covers short and long jobs alike (a quick check, a three-hour
 * render), so the estimate errs long: too short calls a busy hold stale and
 * tells others it is nearly free.
 */
export function estimate(runs: readonly MachineRun[], pattern: string | undefined): number | null {
  if (!pattern) return null
  const lengths = runs
    .filter(r => r.pattern === pattern && r.ok !== false)
    .slice(-ESTIMATE_RUNS)
    .map(r => (Date.parse(r.endedAt) || 0) - (Date.parse(r.startedAt) || 0))
    .filter(ms => ms > 0)
  return lengths.length ? Math.max(...lengths) : null
}

/** Past its estimate by a quarter of it (at least STALE_GRACE_MS), or an hour old with none. */
export function isPossiblyStale(h: Hold, now: number): boolean {
  const held = now - (Date.parse(h.since) || now)
  return h.expectMs ? held > h.expectMs + Math.max(STALE_GRACE_MS, h.expectMs / 4) : held > NO_ESTIMATE_STALE_MS
}

export const folderName = (root: string) => normPath(root).split('/').filter(Boolean).at(-1) ?? root

/** Whether `/roster free` cleared this hold: the person freed its resource after it was taken. */
export function isFreed(h: Hold, freed: Readonly<Record<string, string>>): boolean {
  const at = freed[h.resource]
  return at !== undefined && (Date.parse(h.since) || 0) <= (Date.parse(at) || 0)
}

/** A card's holds that `/roster free` has not cleared. */
export const standingHolds = (card: MachineCard, freed: Readonly<Record<string, string>>): Hold[] =>
  card.holds.filter(h => !isFreed(h, freed))

export type MachineHolder = { sessionId: string; name: string; root: string; hold: Hold }

export function machineHolders(peers: readonly MachinePeer[], resource: string, freed: Readonly<Record<string, string>>): MachineHolder[] {
  const out: MachineHolder[] = []
  for (const p of peers) {
    const h = standingHolds(p.card, freed).find(x => x.resource === resource)
    if (h) out.push({ sessionId: p.sessionId, name: p.name, root: p.card.root, hold: h })
  }
  return out
}

/** A card its session rewrote in the last few minutes: one whose roster has stopped no longer holds a place in line. */
export const isCardFresh = (card: { updatedAt: string }, now: number) => now - (Date.parse(card.updatedAt) || 0) < HEARTBEAT_STALE_MS

/**
 * Whether a wait still counts in line: until its owner has seen the resource
 * free for FIRST_CLAIM_MS, and not when it was made before the person freed it.
 */
export const claimStands = (w: Wait, now: number, freedAt?: string) =>
  (!w.freeSeenAt || now - (Date.parse(w.freeSeenAt) || 0) < FIRST_CLAIM_MS) &&
  (freedAt === undefined || (Date.parse(w.since) || 0) > (Date.parse(freedAt) || 0))

/** The peer ahead of `mine` in line for a resource, or null when nobody is. */
export function aheadInLine(
  peers: readonly MachinePeer[], resource: string, mine: Wait | undefined, now: number, freedAt?: string,
): { name: string; wait: Wait } | null {
  const myAt = mine ? Date.parse(mine.since) || 0 : Infinity
  let first: { name: string; wait: Wait } | null = null
  for (const p of peers) {
    const w = p.card.waiting.find(x => x.resource === resource)
    if (!w || !claimStands(w, now, freedAt) || !isCardFresh(p.card, now)) continue
    const at = Date.parse(w.since) || 0
    if (at < myAt && (!first || at < (Date.parse(first.wait.since) || 0))) first = { name: p.name, wait: w }
  }
  return first
}

/** `gpu held by comfy-pc in comfy-studio for 40m (qgraphs2.py), expects ~3h; past its estimate, possibly stale` */
export function machineHoldText(h: MachineHolder, now: number): string {
  const what = h.hold.how === 'manual' ? h.hold.note : h.hold.command
  const expects = h.hold.expectMs ? `, expects ~${age(h.hold.expectMs)}` : ''
  const stale = isPossiblyStale(h.hold, now)
    ? h.hold.expectMs ? '; past its estimate, possibly stale' : '; no estimate and held a long time, possibly stale'
    : ''
  return `${h.hold.resource} held by ${h.name} in ${folderName(h.root)} for ${since(h.hold.since, now)}${what ? ` (${what})` : ''}${expects}${stale}`
}

/** What is left of a hold's estimate, or null without one or past it. */
const remainingMs = (h: Hold, now: number) => (h.expectMs ? h.expectMs - (now - (Date.parse(h.since) || now)) : null)

/** Why a command or hold on a one-at-a-time machine resource did not go ahead, and what to do. */
export function machineBlock(
  resource: string, holders: readonly MachineHolder[], now: number,
  middle = `This command has not run yet. You are in line; run it once it is free.`,
): string {
  const lines = [`roster: wait: ${holders.map(h => machineHoldText(h, now)).join('; ')}.`, middle]
  const stale = holders.filter(h => isPossiblyStale(h.hold, now))
  if (stale.length) {
    lines.push(`Ask ${stale.map(h => h.name).join(', ')} (SendMessage) whether ${stale.length === 1 ? 'it' : 'they'} still need${stale.length === 1 ? 's' : ''} ${resource}. If ${stale.length === 1 ? 'it does' : 'they do'} not answer, the person can run \`/roster free ${resource}\`.`)
  } else {
    const left = Math.max(...holders.map(h => remainingMs(h.hold, now) ?? Infinity))
    const waitHere = `call ${TOOL_NAMES.wait} with resource "${resource}" to wait here.`
    lines.push(left <= 0
      ? `It is due to be free about now: ${waitHere}`
      : left <= WAIT_DEFAULT_MIN * 60_000
        ? `It should be free in about ${age(left)}: ${waitHere}`
        : `To wait here, call ${TOOL_NAMES.wait} (up to ${WAIT_MAX_MIN}m); or do other work.`)
  }
  return lines.join(' ')
}

export function queueBlock(resource: string, ahead: { name: string; wait: Wait }, now: number): string {
  return `roster: wait: ${resource} is free, but ${ahead.name} is first in line for it (waiting ${since(ahead.wait.since, now)}). This command has not run yet. You are in line after them; run it when roster messages you, or call ${TOOL_NAMES.wait} to wait here.`
}

/**
 * How an agent that ends its turn gets woken when a held resource frees: Claude Code wakes an agent
 * when its own background command ends, and this one ends once the holder's claim is gone or replaced.
 */
export function backgroundWaitHint(lockPath: string, holderId: string): string {
  return `To end your turn instead, first run this with Bash in the background; it wakes you when free: while grep -qs '${holderId}' '${lockPath}'; do sleep 15; done`
}

/** A one-at-a-time resource another session claimed a moment ago, before its card showed it. */
export function lockBlock(resource: string, name: string): string {
  return `roster: wait: ${resource} was just taken by ${name}. This command has not run yet. You are in line; run it once it is free.`
}

/**
 * The claim on a one-at-a-time resource, in `roster/locks/<resource>.json`:
 * created only where absent, so two sessions never both hold it.
 */
/** A claim. `pid`, `host` and `user` name the holding process, so a taker on the same host can see it run. */
export type Lock = { sessionId: string; name: string; since: string; pid?: number; host?: string; user?: string }

/** A host name as every holder writes it: lower case, before the first dot (`Alex-Laptop.local` → `alex-laptop`). */
export const shortHost = (h: string) => h.trim().toLowerCase().split('.')[0] ?? ''

export function parseLock(text: string | undefined): Lock | null {
  try {
    const l = JSON.parse(text ?? '') as Partial<Lock>
    if (typeof l?.sessionId !== 'string' || typeof l.since !== 'string') return null
    return {
      sessionId: l.sessionId, name: typeof l.name === 'string' ? l.name : l.sessionId.slice(0, 8), since: l.since,
      ...(typeof l.pid === 'number' && l.pid > 0 ? { pid: l.pid } : {}),
      ...(typeof l.host === 'string' ? { host: shortHost(l.host) } : {}),
      ...(typeof l.user === 'string' ? { user: l.user } : {}),
    }
  } catch {
    return null
  }
}

/**
 * The one home of the claim numbers. roster and roster-axon use these; bin/roster-hold, in bash, mirrors
 * them, and tests/roster-hold.sh fails when its copies differ.
 */
/** Every holder refreshes its claim file this often (roster and roster-axon on their tick). */
export const TICK_MS = 30_000
/** A takeover guard (`<claim>.taking`) left by a taker that crashed is cleared after this long. */
export const GUARD_STALE_MS = 30_000
/** How long a taker watches a claim file stay unrefreshed, on its own clock, before it counts as stale. */
export const TWO_LOOK_MS = 45_000
/** A first look older than this no longer counts: it may come from before the machine slept. */
export const LOOK_MAX_MS = 120_000

/** What a taker knows about a claim's holder besides the claim itself. */
export type ClaimSigns = {
  liveIds: ReadonlySet<string> | null
  freshCards: ReadonlySet<string>
  freedAt: string | undefined
  now: number
  /** Whether the claim's process runs, when it is on this host and can be checked; null when it cannot. */
  pidAlive: boolean | null
  /** This taker's earlier look at the claim file's time, if it has one. */
  earlierLook: { mtimeMs: number; at: number } | null
}

/**
 * Whether a claim can be taken over: the person freed the resource after it was made; or its process,
 * on this host, has ended. A process that still runs keeps it, however old the file (a machine that slept).
 * Otherwise, past the grace a new claim gets, its owner is gone when it is missing from the session list
 * (when that can be read), has no machine card written in the last few minutes, and this taker has seen the
 * claim file go unrefreshed between two looks TWO_LOOK_MS to LOOK_MAX_MS apart on its own clock (holders
 * rewrite it every 30 s; a look from before a sleep is too old to count).
 * An unreadable claim past the grace is stale too.
 */
export function isLockStale(lock: Lock | null, mtimeMs: number, sign: ClaimSigns): boolean {
  if (!lock) return sign.now - mtimeMs > LIVE_GRACE_MS
  const at = Date.parse(lock.since) || 0
  if (sign.freedAt !== undefined && at <= (Date.parse(sign.freedAt) || 0)) return true
  if (sign.now - at < LIVE_GRACE_MS) return false
  if (sign.pidAlive !== null) return !sign.pidAlive
  if (sign.liveIds?.has(lock.sessionId) || sign.freshCards.has(lock.sessionId)) return false
  const look = sign.earlierLook
  return look !== null && look.mtimeMs === mtimeMs && sign.now - look.at >= TWO_LOOK_MS && sign.now - look.at <= LOOK_MAX_MS
}

export function sharedNote(holders: readonly MachineHolder[], now: number): string {
  return `roster: also in use on this machine: ${holders.map(h => machineHoldText(h, now)).join('; ')}. It is shared, so this ran alongside.`
}

export function overdueNudge(h: Hold, now: number): string {
  const how = h.expectMs ? `past your ~${age(h.expectMs)} estimate` : 'with no estimate'
  return `roster: you have held ${h.resource} for ${since(h.since, now)}, ${how}, and agents in other folders may be waiting. Release it with ${TOOL_NAMES.release} if you are done, or call ${TOOL_NAMES.hold} on it again with a new expect.`
}

export type WakeReason = 'released' | 'ended' | 'freed' | 'passed'

/** The message that wakes the first in line, the only one woken: the next is woken if this one lets its turn pass. */
export function wakeText(resource: string, by: string, why: WakeReason): string {
  const how = { released: `${by} released it`, ended: `${by}'s session ended`, freed: `the person freed it from ${by}`, passed: `${by} let its turn pass` }[why]
  return `roster: ${resource} is free now (${how}). You are first in line: if you have not run your command yet, run it within ${age(FIRST_CLAIM_MS)}, or the next in line gets it.`
}

/** The start note's machine lines: none unless a one-at-a-time resource is held or awaited, so an idle machine costs nothing. */
export function renderMachineNote(
  config: Config,
  peers: readonly MachinePeer[],
  mine: { holds: readonly Hold[]; waiting: readonly Wait[] },
  freed: Readonly<Record<string, string>>,
  now: number,
): string[] {
  const one = (r: string) => !isShared(config, r)
  const held = peers.flatMap(p => standingHolds(p.card, freed).filter(h => one(h.resource)).map(hold => ({ sessionId: p.sessionId, name: p.name, root: p.card.root, hold })))
  const waiting = peers.flatMap(p => p.card.waiting.filter(w => claimStands(w, now, freed[w.resource])).map(w => ({ name: p.name, w })))
  const myHolds = mine.holds.filter(h => one(h.resource))
  if (!held.length && !waiting.length && !myHolds.length && !mine.waiting.length) return []
  const lines = [`This machine, across all folders (${Object.keys(config.machine).filter(one).join(', ')} one at a time; commands that use them hold them on their own):`]
  for (const h of held.slice(0, 3)) lines.push('- ' + machineHoldText(h, now))
  if (held.length > 3) lines.push(`- and ${held.length - 3} more (see the board)`)
  for (const h of myHolds) lines.push(`- you hold ${h.resource} for ${since(h.since, now)}`)
  const queued = waiting.map(x => `${x.name} for ${x.w.resource}`).concat(mine.waiting.map(w => `you for ${w.resource}`))
  if (queued.length) lines.push(`- in line: ${queued.join(', ')}`)
  return lines
}

export function renderMachineBoard(
  me: { name: string; root: string; holds: readonly Hold[]; waiting: readonly Wait[] },
  peers: readonly MachinePeer[],
  runs: readonly MachineRun[],
  freed: Readonly<Record<string, string>>,
  now: number,
): string[] {
  const held: MachineHolder[] = [
    ...me.holds.map(hold => ({ sessionId: '', name: `${me.name} (you)`, root: me.root, hold })),
    ...peers.flatMap(p => standingHolds(p.card, freed).map(hold => ({ sessionId: p.sessionId, name: p.name, root: p.card.root, hold }))),
  ]
  const waits = [
    ...me.waiting.map(w => ({ name: `${me.name} (you)`, w })),
    ...peers.flatMap(p => p.card.waiting.map(w => ({ name: p.name, w }))),
  ].sort((a, b) => (Date.parse(a.w.since) || 0) - (Date.parse(b.w.since) || 0))
  if (!held.length && !waits.length && !runs.length) return []
  const out = ['this machine:']
  for (const h of held) out.push('- ' + machineHoldText(h, now))
  for (const { name, w } of waits) out.push(`- ${name} in line for ${w.resource} for ${since(w.since, now)}`)
  for (const r of runs) {
    const result = r.ok === null ? '' : r.ok ? ', ok' : ', failed'
    out.push(`- last ${r.resource}: ${r.by} in ${folderName(r.root)}${r.pattern ? ` (${r.pattern})` : ''}, ${age((Date.parse(r.endedAt) || 0) - (Date.parse(r.startedAt) || 0))}, ended ${age(now - (Date.parse(r.endedAt) || now))} ago${result}`)
  }
  return out
}

export function shorten(text: string, max = 120): string {
  const t = text.replace(/\s+/g, ' ').trim()
  return t.length > max ? t.slice(0, max - 1) + '…' : t
}
