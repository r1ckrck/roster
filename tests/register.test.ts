import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

// An in-memory machine: files, the engine's session list, git, and the delete command.
// It matches the host, since the engine resolves paths the host's way before the fakes see them.
const WIN = /^file:\/\/\/[A-Za-z]:/.test(import.meta.url)
const ROOT = WIN ? 'C:/proj' : '/proj'
const HOME = WIN ? 'C:/Users/me' : '/home/me'
const ELSEWHERE = WIN ? 'D:/elsewhere' : '/elsewhere'
const LIVE = `${ROOT}/.claude/live`
const SESSIONS = `${HOME}/.claude/sessions`
const T0 = Date.parse('2026-10-21T12:00:00.000Z')

type World = { files: Map<string, string>; dirty: string; ran: string[][]; toasts: string[]; id: string; tools: string[]; toolsAtHostname?: string[]; args?: string; slowChmod?: (() => void)[]; landed: string[]; logs: string[]; debug: string[]; noGit?: boolean; untrackedAll?: string; mtimes: Map<string, number>; writes: string[]; alive: Set<number> }

const norm = (p: string) => p.replace(/\\/g, '/')
/** A path as the engine hands it over on this host. */
const native = (p: string) => (WIN ? p.replace(/\//g, '\\') : p)

function world(on: On, files: Record<string, string>, dirty = '', env: Record<string, string> = {}): World {
  const w: World = { files: new Map(Object.entries(files).map(([k, v]) => [norm(k), v])), dirty, ran: [], toasts: [], id: 'me-1', tools: [], mtimes: new Map(), writes: [], landed: [], logs: [], debug: [], alive: new Set([4242]) }
  // Each file has a version, as the engine's conditional writes and removals use.
  const versions = new Map<string, number>()
  let seq = 1
  const versionOf = (k: string) => {
    if (!w.files.has(k)) return 0
    if (!versions.has(k)) versions.set(k, seq++)
    return versions.get(k)!
  }
  const bump = (k: string) => { versions.set(k, seq++); return versions.get(k)! }
  mock.env(on, { ...(WIN ? { OS: 'Windows_NT', USERPROFILE: native(HOME) } : { HOME }), ...env })
  mock.store(on)
  on('session.id', () => ({ value: w.id }))
  on('session.root', () => ({ value: ROOT }))
  on('session.repo', () => ({ value: { root: ROOT, remote: null, internal: false, name: null } }))
  on('fs.read', ($, e) => {
    const text = w.files.get(norm(e.path))
    if (text === undefined) throw new Error(`ENOENT ${e.path}`)
    return { value: text }
  })
  on('fs.write', ($, e) => {
    const k = norm(e.path)
    w.writes.push(k)
    if (e.ifVersion !== undefined) {
      const at = versionOf(k)
      if (at !== e.ifVersion) return { value: { isSet: false, version: at } }
      w.files.set(k, e.text)
      w.landed.push(k)
      return { value: { isSet: true, version: bump(k) } }
    }
    w.files.set(k, e.text)
    bump(k)
    return { value: undefined }
  })
  on('fs.remove', ($, e) => {
    const k = norm(e.path)
    if (!w.files.has(k)) throw new Error(`ENOENT ${e.path}`)
    if (e.ifVersion !== undefined && versionOf(k) !== e.ifVersion) return { value: { isDeleted: false, version: versionOf(k) } }
    w.files.delete(k)
    versions.delete(k)
    return { value: e.ifVersion === undefined ? undefined : { isDeleted: true, version: 0 } }
  })
  on('fs.stat', ($, e) => {
    const k = norm(e.path)
    if (!w.files.has(k)) throw new Error(`stat failed: ENOENT`)
    return { value: { kind: 'file' as const, size: 1, mtimeMs: w.mtimes.get(k) ?? T0 - 3_600_000, isLink: false, version: versionOf(k) } }
  })
  on('fs.rename', ($, e) => {
    const from = norm(e.from)
    const text = w.files.get(from)
    if (text === undefined) throw new Error(`ENOENT ${e.from}`)
    w.files.delete(from)
    versions.delete(from)
    w.files.set(norm(e.to), text)
    bump(norm(e.to))
    return { value: undefined }
  })
  on('fs.exists', ($, e) => ({ value: w.files.has(norm(e.path)) }))
  on('fs.list', ($, e) => {
    const dir = norm(e.path).replace(/\/$/, '') + '/'
    const names = [...w.files.keys()].filter(k => k.startsWith(dir) && !k.slice(dir.length).includes('/'))
    if (!names.length) throw new Error(`ENOENT ${e.path}`)
    return { value: names.map(k => ({ name: k.slice(dir.length), kind: 'file' as const, size: 1, mtimeMs: w.mtimes.get(k) ?? T0 - 3_600_000, isLink: false })) }
  })
  on('process.run', ($, e) => {
    w.ran.push([...e.argv])
    const done = (exitCode: number, stdout = '') => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    const [cmd, sub] = e.argv
    if (cmd === 'git' && sub === 'rev-parse') return done(0, `${ROOT}\n`)
    if (cmd === 'git' && e.argv.includes('status')) return w.noGit ? done(128) : done(0, e.argv.includes('--untracked-files=all') && w.untrackedAll !== undefined ? w.untrackedAll : w.dirty)
    if (cmd === 'git' && sub === 'check-ignore') return done(0)
    if (cmd === 'powershell') { w.files.delete(norm(e.init?.env?.ROSTER_PATH ?? '')); return done(0) }
    if (cmd === 'rm') { w.files.delete(norm(e.argv[2] ?? '')); return done(0) }
    // As in Claude Code, a chmod moves the file's version.
    if (cmd === 'chmod') {
      const k = norm(e.argv[2] ?? '')
      if (w.files.has(k)) bump(k)
      // A test can hold the chmod's answer back: the version has moved, and roster has not yet read it.
      const gates = w.slowChmod
      return gates ? new Promise(resolve => gates.push(() => resolve(done(0)))) : done(0)
    }
    if (cmd === 'hostname') { w.toolsAtHostname ??= [...w.tools]; return done(0, 'testhost.local\n') }
    // This session's own command line: CLAUDE_PID is 4242.
    if (cmd === 'ps' && sub === '-ww') return w.args && e.argv[5] === '4242' ? done(0, `${w.args}\n`) : done(1)
    if (cmd === 'ps') return done(w.alive.has(Number(e.argv[2])) ? 0 : 1)
    return done(1)
  })
  on('process.hookEnv', () => ({ value: { CLAUDE_PID: '4242' } }))
  on('ui.toast', ($, e) => { w.toasts.push(e.text); return { value: undefined } })
  // On screen, or in the debug log alone.
  on('ui.log', ($, e) => { (e.to === 'debug' ? w.debug : w.logs).push(e.text); return { value: undefined } })
  on('tool.register', ($, e) => { w.tools.push(e.name); return { value: { tool: e.name } } })
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('prompt.context', ($, e) => ({ blocks: e.blocks }))
  selfSent = null
  on('prompt.submit', ($, e) => { selfSent?.push({ to: 'self me-1', text: e.text }); return { text: e.text } })
  return w
}

const registry = (sessionId: string, name: string, cwd = native(ROOT), status = 'busy') =>
  JSON.stringify({ pid: 1, sessionId, cwd, name, status })

const peerCard = (over: Record<string, unknown> = {}) => JSON.stringify({
  roster: 1, sessionId: 'art-1', configDir: `${HOME}/.claude`, name: 'art', root: ROOT, cwd: ROOT, status: 'busy',
  startedAt: new Date(T0 - 3_600_000).toISOString(), updatedAt: new Date(T0 - 5_000).toISOString(),
  humanAt: new Date(T0 - 60_000).toISOString(), ready: 'wip', notes: [], changed: ['src/shared.ts'], changedTotal: 1, holds: [], ...over,
})

const buildHold = { resource: 'build', since: new Date(T0 - 120_000).toISOString(), how: 'command', command: 'npm run build', files: [], filesTotal: 0 }

const baseFiles = (extra: Record<string, string> = {}) => ({
  [`${SESSIONS}/1.json`]: registry('me-1', 'agent-me'),
  [`${SESSIONS}/2.json`]: registry('art-1', 'art'),
  [`${LIVE}/art-1.json`]: peerCard(),
  ...extra,
})

const own = (w: World) => JSON.parse(w.files.get(`${LIVE}/me-1.json`) ?? '{}')

test('start writes the card and the start note names the peer', async ($, on) => {
  mock.clock(on, { now: T0 })
  const w = world(on, baseFiles())
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  const card = own(w)
  expect(card.name).toBe('agent-me')
  expect(card.root).toBe(ROOT)
  const ctx = await $.prompt.context({ blocks: [] })
  const note = ctx.blocks.find(b => b.name === 'roster')?.text ?? ''
  expect(note).toContain('You are "agent-me"')
  expect(note).toContain('- art · busy · human 1m ago · work in progress · 1 changed file')
  expect(note.includes('Other machine')).toBe(false)
})

test("another OS user's live card is kept and listed, not deleted as dead", async ($, on) => {
  mock.clock(on, { now: T0 })
  const theirs = peerCard({ sessionId: 'agent-1', name: 'srv-deploy', configDir: '/home/agent/.claude', updatedAt: new Date(T0 - 90_000).toISOString() })
  const w = world(on, baseFiles({ [`${LIVE}/agent-1.json`]: theirs }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  expect(w.files.has(`${LIVE}/agent-1.json`)).toBe(true)
  const note = (await $.prompt.context({ blocks: [] })).blocks.find(b => b.name === 'roster')?.text ?? ''
  expect(note).toContain('- srv-deploy')
})

test('a machine in the user roster.json reaches the start note', async ($, on) => {
  mock.clock(on, { now: T0 })
  world(on, baseFiles({ [`${HOME}/.claude/roster.json`]: JSON.stringify({ machines: [{ desk: 'server-desk', workers: 'srv-', about: 'Ubuntu server' }] }) }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  const note = (await $.prompt.context({ blocks: [] })).blocks.find(b => b.name === 'roster')?.text ?? ''
  expect(note).toContain('Other machine (Ubuntu server): for work there, message "server-desk"')
})

test('a session in the project without the mod is still listed', async ($, on) => {
  mock.clock(on, { now: T0 })
  world(on, baseFiles({ [`${SESSIONS}/3.json`]: registry('plain-1', 'plain', native(`${ROOT}/sub`), 'idle'), [`${SESSIONS}/4.json`]: registry('far-1', 'far', native(ELSEWHERE)) }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  const note = (await $.prompt.context({ blocks: [] })).blocks.find(b => b.name === 'roster')?.text ?? ''
  expect(note).toContain('- plain · idle · no roster card')
  expect(note.includes('far')).toBe(false)
})

test('a dead card is cleaned up at start', async ($, on) => {
  mock.clock(on, { now: T0 })
  const w = world(on, baseFiles({ [`${LIVE}/gone-1.json`]: peerCard({ sessionId: 'gone-1', name: 'gone', updatedAt: new Date(T0 - 600_000).toISOString() }) }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  expect(w.files.has(`${LIVE}/gone-1.json`)).toBe(false)
  expect(w.files.has(`${LIVE}/art-1.json`)).toBe(true)
})

test('editing a file a peer also changed adds one heads-up, once', async ($, on) => {
  mock.clock(on, { now: T0 })
  const w = world(on, baseFiles(), ' M src/shared.ts\0')
  on('tool.call', () => ({ result: { type: 'update' } }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  const first = await $.tool.call({ tool: 'Edit', file_path: native(`${ROOT}/src/shared.ts`), old_string: 'a', new_string: 'b' })
  expect((first.context ?? []).join('\n')).toContain('art also has uncommitted changes in src/shared.ts')
  const second = await $.tool.call({ tool: 'Edit', file_path: native(`${ROOT}/src/shared.ts`), old_string: 'b', new_string: 'c' })
  expect((second.context ?? []).join('\n').includes('also has uncommitted')).toBe(false)
  await $.tool.call({ tool: 'mcp__roster__board' })
  expect(own(w).changed).toEqual(['src/shared.ts'])
})

test('a held resource never runs however often it is tried; its release wakes the session, then it runs', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const w = world(on, baseFiles({
    [`${SESSIONS}/1.json`]: registry('me-1', 'agent-me', native(ROOT), 'idle'),
    [`${LIVE}/art-1.json`]: peerCard({ holds: [buildHold] }),
    [`${ROOT}/.claude/roster.json`]: JSON.stringify({ holds: { build: ['npm run build'] } }),
  }), ' M src/a.ts\0')
  let ran = 0
  on('tool.call', () => { ran++; return { result: { stdout: 'ok', stderr: '', interrupted: false } } })
  const sent = captureSends(on)
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: true })

  for (let i = 0; i < 3; i++) {
    const r = await $.tool.call({ tool: 'Bash', command: 'npm run build' })
    expect(r.deny ?? '').toContain('This command has not run')
  }
  expect(ran).toBe(0)

  // art releases it: the stopped session is woken.
  w.files.set(`${LIVE}/art-1.json`, peerCard({ holds: [], updatedAt: new Date(T0 + 25_000).toISOString() }))
  await clock.advance(30_000)
  expect(sent.map(m => m.text).join('\n')).toContain('roster: build is free now: run the command, or take the hold')

  await $.tool.call({ tool: 'Bash', command: 'npm run build' })
  expect(ran).toBe(1)

  const run = JSON.parse(w.files.get(`${LIVE}/runs/build.json`) ?? '{}')
  expect(run.by).toBe('agent-me')
  expect(run.ok).toBe(true)
  expect(run.files).toEqual(['src/a.ts'])
  expect(own(w).holds).toEqual([])
})

test('/roster free lets a stuck project hold go: the command then runs, and the holder drops it', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const w = world(on, baseFiles({
    [`${LIVE}/art-1.json`]: peerCard({ holds: [buildHold] }),
    [`${ROOT}/.claude/roster.json`]: JSON.stringify({ holds: { build: ['npm run build'] } }),
  }))
  let ran = 0
  on('tool.call', () => { ran++; return { result: { stdout: 'ok', stderr: '', interrupted: false } } })
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  expect((await $.tool.call({ tool: 'Bash', command: 'npm run build' })).deny ?? '').toContain('/roster free build')
  const freed = await $.command.run({ command: 'roster', args: 'free build', origin: { kind: 'composer' } } as never)
  expect(JSON.stringify(freed)).toContain('Freed build from art')
  await $.tool.call({ tool: 'Bash', command: 'npm run build' })
  expect(ran).toBe(1)
})

test('only the person frees a hold: /roster free from a peer or plugin prompt is refused', async ($, on) => {
  mock.clock(on, { now: T0 })
  const w = world(on, baseFiles({ [`${LIVE}/art-1.json`]: peerCard({ holds: [buildHold] }) }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  for (const kind of ['peer', 'plugin']) {
    const r = await $.command.run({ command: 'roster', args: 'free build', origin: { kind } } as never)
    expect(JSON.stringify(r)).toContain('Only the person can free a hold')
  }
  expect(w.files.has(`${LIVE}/freed.txt`)).toBe(false)
})

test('a project resource keeps its case when freed, and its free stays in this project', async ($, on) => {
  mock.clock(on, { now: T0 })
  const w = world(on, baseFiles({ [`${LIVE}/art-1.json`]: peerCard({ holds: [{ ...buildHold, resource: 'webBuild' }] }) }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  const r = await $.command.run({ command: 'roster', args: 'free webBuild', origin: { kind: 'composer' } } as never)
  expect(JSON.stringify(r)).toContain('Freed webBuild from art')
  expect(Object.keys(JSON.parse(w.files.get(`${LIVE}/freed.txt`) ?? '{}'))).toEqual(['webBuild'])
  expect(w.files.has(`${HOME}/.claude/roster/freed.json`)).toBe(false)
})

test('a holder whose roster stopped, its session still running, stops holding after 3 minutes; the waiter is woken', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  world(on, baseFiles({
    [`${SESSIONS}/1.json`]: registry('me-1', 'agent-me', native(ROOT), 'idle'),
    // art-1 stays in the session list (baseFiles), but its card is never rewritten.
    [`${LIVE}/art-1.json`]: peerCard({ holds: [buildHold] }),
    [`${ROOT}/.claude/roster.json`]: JSON.stringify({ holds: { build: ['npm run build'] } }),
  }))
  on('tool.call', () => ({ result: { stdout: 'ok', stderr: '', interrupted: false } }))
  const sent = captureSends(on)
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: true })
  expect((await $.tool.call({ tool: 'Bash', command: 'npm run build' })).deny ?? '').toContain('This command has not run')
  await clock.advance(2 * 60_000)
  expect(sent.map(m => m.text).join('\n')).not.toContain('is free now')
  await clock.advance(2 * 60_000)
  expect(sent.map(m => m.text).join('\n')).toContain('roster: build is free now')
})

test('a command that ran once its resource was free is not woken for it afterwards', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const w = world(on, baseFiles({
    [`${SESSIONS}/1.json`]: registry('me-1', 'agent-me', native(ROOT), 'idle'),
    [`${LIVE}/art-1.json`]: peerCard({ holds: [buildHold] }),
    [`${ROOT}/.claude/roster.json`]: JSON.stringify({ holds: { build: ['npm run build'] } }),
  }))
  on('tool.call', () => ({ result: { stdout: 'ok', stderr: '', interrupted: false } }))
  const sent = captureSends(on)
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run build' })
  w.files.set(`${LIVE}/art-1.json`, peerCard({ holds: [], updatedAt: new Date(T0 + 5_000).toISOString() }))
  await $.tool.call({ tool: 'Bash', command: 'npm run build' })
  await clock.advance(30_000)
  expect(sent.map(m => m.text).join('\n')).not.toContain('is free now')
})

test('the hold tool takes no project resource a peer holds', async ($, on) => {
  mock.clock(on, { now: T0 })
  const w = world(on, baseFiles({ [`${LIVE}/art-1.json`]: peerCard({ holds: [buildHold] }) }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  const r = await $.tool.call({ tool: 'mcp__roster__hold', resource: 'build' })
  expect(String(r.result)).toContain('You do not hold it; you can take it once build is free')
  expect(own(w).holds).toEqual([])
})

test('a project hold the person freed is dropped by its holder, which is told', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const w = world(on, baseFiles())
  on('tool.call', () => ({ result: { stdout: '', stderr: '', interrupted: false } }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await $.tool.call({ tool: 'mcp__roster__hold', resource: 'deploy', note: 'by hand' })
  expect(own(w).holds.map((h: { resource: string }) => h.resource)).toEqual(['deploy'])
  // Another session in this project, of any Claude folder, ran /roster free deploy.
  w.files.set(`${LIVE}/freed.txt`, JSON.stringify({ deploy: new Date(T0 + 10_000).toISOString() }))
  await clock.advance(30_000)
  expect(own(w).holds).toEqual([])
  const r = await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(JSON.stringify(r)).toContain('the person freed deploy from you')
})

test('a file a shell command writes is on the card; one dirty before the session, or changed outside its commands, is not', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  // old.ts was uncommitted before the session started.
  const w = world(on, baseFiles({ [`${ROOT}/old.ts`]: 'x' }), ' M old.ts\0')
  w.mtimes.set(`${ROOT}/old.ts`, T0 - 600_000)
  on('tool.call', ($, e) => {
    // The command writes gen.ts: it turns up dirty, modified while the command runs.
    if ((e as { command?: string }).command === 'node gen.js') {
      w.files.set(`${ROOT}/gen.ts`, 'y')
      w.mtimes.set(`${ROOT}/gen.ts`, T0 + 5_000)
      w.dirty = ' M old.ts\0?? gen.ts\0'
    }
    return { result: { stdout: '', stderr: '', interrupted: false } }
  })
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await clock.advance(5_000)
  await $.tool.call({ tool: 'Bash', command: 'node gen.js' })
  await clock.advance(30_000)
  expect(own(w).changed).toEqual(['gen.ts'])
  // The person's editor saves notes.md a minute later, between commands: no session's.
  w.files.set(`${ROOT}/notes.md`, 'z')
  w.mtimes.set(`${ROOT}/notes.md`, T0 + 70_000)
  w.dirty = ' M old.ts\0?? gen.ts\0?? notes.md\0'
  await clock.advance(30_000)
  expect(own(w).changed).toEqual(['gen.ts'])
  const board = JSON.stringify(await $.tool.call({ tool: 'mcp__roster__board' }))
  expect(board).toContain('uncommitted here, on no card (you, an editor or another tool): old.ts, notes.md')
  // A commit takes it off the card.
  w.dirty = ' M old.ts\0?? notes.md\0'
  await clock.advance(30_000)
  expect(own(w).changed).toEqual([])
})

test('a file on two cards is marked on both: both sessions\' commands ran when it changed', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const w = world(on, baseFiles({ [`${LIVE}/art-1.json`]: peerCard({ changed: ['gen.ts'], changedTotal: 1 }) }))
  on('tool.call', () => {
    w.files.set(`${ROOT}/gen.ts`, 'y'); w.mtimes.set(`${ROOT}/gen.ts`, T0 + 1_000); w.dirty = '?? gen.ts\0'
    return { result: { stdout: '', stderr: '', interrupted: false } }
  })
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await $.tool.call({ tool: 'Bash', command: 'make' })
  await clock.advance(30_000)
  const board = JSON.stringify(await $.tool.call({ tool: 'mcp__roster__board' }))
  expect(board.split('also on another card: gen.ts').length - 1).toBe(2)
})

test('a background job\'s writes are its session\'s until the session list says idle', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const w = world(on, baseFiles({ [`${SESSIONS}/1.json`]: registry('me-1', 'agent-me', native(ROOT), 'shell') }))
  on('tool.call', () => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1' } }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await $.tool.call({ tool: 'Bash', command: 'npm run watch', run_in_background: true })
  // Written by the job after the call returned, while the session still has a shell running.
  w.files.set(`${ROOT}/dist.js`, 'a')
  w.mtimes.set(`${ROOT}/dist.js`, T0 + 20_000)
  w.dirty = '?? dist.js\0'
  await clock.advance(45_000)
  expect(own(w).changed).toEqual(['dist.js'])
  // The job ended: the session list says idle. A write after that is not the job's.
  w.files.set(`${SESSIONS}/1.json`, registry('me-1', 'agent-me', native(ROOT), 'idle'))
  await clock.advance(30_000)
  w.files.set(`${ROOT}/other.js`, 'b')
  w.mtimes.set(`${ROOT}/other.js`, T0 + 80_000)
  w.dirty = '?? dist.js\0?? other.js\0'
  await clock.advance(30_000)
  expect(own(w).changed).toEqual(['dist.js'])
})

test('a long background job claims changes for 10 minutes at most', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  // A dev server: the session list says shell all along.
  const w = world(on, baseFiles({ [`${SESSIONS}/1.json`]: registry('me-1', 'agent-me', native(ROOT), 'shell') }))
  on('tool.call', () => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1' } }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })
  for (let i = 0; i < 24; i++) await clock.advance(30_000)
  // Twelve minutes in, the person saves a file: not the server's.
  w.files.set(`${ROOT}/late.ts`, 'x')
  w.mtimes.set(`${ROOT}/late.ts`, T0 + 12 * 60_000 + 10_000)
  w.dirty = '?? late.ts\0'
  await clock.advance(30_000)
  expect(own(w).changed).toEqual([])
})

test('a file dirty at start that a command rewrites is the session\'s; roster\'s own card files never are', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const w = world(on, baseFiles({ [`${ROOT}/old.ts`]: 'x' }), ' M old.ts\0?? .claude/live/art-1.json\0')
  w.mtimes.set(`${ROOT}/old.ts`, T0 - 600_000)
  on('tool.call', () => {
    w.mtimes.set(`${ROOT}/old.ts`, T0 + 1_000)
    w.mtimes.set(`${LIVE}/art-1.json`, T0 + 1_000)
    return { result: { stdout: '', stderr: '', interrupted: false } }
  })
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await $.tool.call({ tool: 'Bash', command: 'sed -i s/a/b/ old.ts' })
  await clock.advance(30_000)
  expect(own(w).changed).toEqual(['old.ts'])
})

test('an untracked folder too big to list stays one entry, and shell changes stay tracked', async ($, on) => {
  mock.clock(on, { now: T0 })
  const w = world(on, baseFiles())
  w.dirty = ' M a.ts\0?? .venv/\0'
  // Its full listing is thousands of files.
  w.untrackedAll = ' M a.ts\0' + Array.from({ length: 2000 }, (_, i) => `?? .venv/lib/f${i}.py\0`).join('')
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  expect(own(w).changedFrom).toBeUndefined()
  await $.tool.call({ tool: 'mcp__roster__board' })
  // Listed once, not on every tick: the folders are unchanged.
  const listings = () => w.ran.filter(a => a.includes('--untracked-files=all')).length
  const first = listings()
  await $.tool.call({ tool: 'mcp__roster__board' })
  expect(listings()).toBe(first)
})

test('without git, the card lists Edit and Write changes and says so', async ($, on) => {
  mock.clock(on, { now: T0 })
  const w = world(on, baseFiles())
  w.noGit = true
  on('tool.call', () => ({ result: { stdout: '', stderr: '', interrupted: false } }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await $.tool.call({ tool: 'Write', file_path: native(`${ROOT}/a.ts`), content: 'x' })
  expect(own(w).changedFrom).toBe('edits')
})

test('a free resource is held while its command runs', async ($, on) => {
  mock.clock(on, { now: T0 })
  const w = world(on, baseFiles({ [`${ROOT}/.claude/roster.json`]: JSON.stringify({ holds: { deploy: ['deploy.sh'] } }) }))
  let seen: unknown[] = []
  on('tool.call', () => { seen = own(w).holds; return { result: { stdout: '', stderr: '', interrupted: false } } })
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await $.tool.call({ tool: 'Bash', command: './deploy.sh prod' })
  expect((seen[0] as { resource: string }).resource).toBe('deploy')
  expect(own(w).holds).toEqual([])
})

test('a background run keeps its hold until released', async ($, on) => {
  mock.clock(on, { now: T0 })
  const w = world(on, baseFiles({ [`${ROOT}/.claude/roster.json`]: JSON.stringify({ holds: { server: ['npm run dev'] } }) }))
  on('tool.call', () => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1' } }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  const r = await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })
  expect((r.context ?? []).join('\n')).toContain('mcp__roster__release')
  expect(own(w).holds[0].how).toBe('background')
  const released = await $.tool.call({ tool: 'mcp__roster__release', resource: 'server' })
  expect(String(released.result)).toContain('released server')
  expect(own(w).holds).toEqual([])
  expect(w.files.has(`${LIVE}/runs/server.json`)).toBe(true)
})

test('a peer freeing a hold reaches this session on its next tool call', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const w = world(on, baseFiles({ [`${LIVE}/art-1.json`]: peerCard({ holds: [buildHold] }) }))
  on('tool.call', () => ({ result: 'x' }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  w.files.set(`${LIVE}/art-1.json`, peerCard({ holds: [], updatedAt: new Date(T0 + 20_000).toISOString() }))
  await clock.advance(30_000)
  const r = await $.tool.call({ tool: 'Read', file_path: native(`${ROOT}/x.ts`) })
  expect((r.context ?? []).join('\n')).toContain('roster: build is free (art released it).')
  const again = await $.tool.call({ tool: 'Read', file_path: native(`${ROOT}/x.ts`) })
  expect(again.context ?? []).toEqual([])
})

test('update sets ready and notes; hold and release mark a resource', async ($, on) => {
  mock.clock(on, { now: T0 })
  const w = world(on, baseFiles())
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  const u = await $.tool.call({ tool: 'mcp__roster__update', ready: 'ready', notes: ['renamed Foo to Bar'] })
  expect(String(u.result)).toContain('marked ready to ship')
  expect(own(w).ready).toBe('ready')
  expect(own(w).notes).toEqual(['renamed Foo to Bar'])
  const bad = await $.tool.call({ tool: 'mcp__roster__hold', resource: 'no spaces' })
  expect(String(bad.result)).toContain('name the resource')
  await $.tool.call({ tool: 'mcp__roster__hold', resource: 'game', note: 'play-testing' })
  expect(own(w).holds[0].note).toBe('play-testing')
  const board = await $.tool.call({ tool: 'mcp__roster__board' })
  expect(String(board.result)).toContain('agent-me (you)')
  expect(String(board.result)).toContain('holds game')
})

test('the human typing is recorded; a peer message is not', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const w = world(on, baseFiles())
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await $.prompt.submit({ text: 'hi', wait: false, origin: { kind: 'peer' } })
  await $.tool.call({ tool: 'mcp__roster__board' })
  expect(own(w).humanAt).toBe(null)
  await clock.advance(1000)
  await $.prompt.submit({ text: 'hi', wait: false, origin: { kind: 'composer' } })
  await $.tool.call({ tool: 'mcp__roster__board' })
  expect(own(w).humanAt).toBe(new Date(T0 + 1000).toISOString())
})

test('closing the session removes its card and frees its holds', async ($, on) => {
  mock.clock(on, { now: T0 })
  const w = world(on, baseFiles())
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await $.tool.call({ tool: 'mcp__roster__hold', resource: 'deploy' })
  await $.session.end({ reason: 'other', sessionId: 'me-1', resume: { sessionId: 'me-1' } as never })
  expect(w.files.has(`${LIVE}/me-1.json`)).toBe(false)
  expect(JSON.parse(w.files.get(`${LIVE}/runs/deploy.json`) ?? '{}').resource).toBe('deploy')
})


const MACHINE = `${HOME}/.claude/roster/machine`
const MACHINE_RUNS = `${HOME}/.claude/roster/runs`
const USER_CONFIG = `${HOME}/.claude/roster.json`
const OTHER_ROOT = WIN ? 'C:/comfy' : '/comfy'

const gpuConfig = JSON.stringify({
  machine: { gpu: { run: ['bl.cmd run', 'qgraphs'], start: ['main.py --port'], stop: ['Stop-Process'] }, ram: { run: ['bigjob'] } },
})

const machineCard = (over: Record<string, unknown> = {}) => JSON.stringify({
  roster: 1, sessionId: 'comfy-1', configDir: `${HOME}/.claude`, name: 'comfy-pc', root: OTHER_ROOT,
  updatedAt: new Date(T0 - 5_000).toISOString(), holds: [], waiting: [], ...over,
})

const gpuHold = (over: Record<string, unknown> = {}) => ({
  resource: 'gpu', since: new Date(T0 - 40 * 60_000).toISOString(), how: 'started', command: 'python main.py --port 8199', files: [], filesTotal: 0,
  pattern: 'main.py --port', expectMs: 3 * 3_600_000, ...over,
})

/** The project's peer, plus comfy-pc running in another folder. */
const machineFiles = (extra: Record<string, string> = {}) => baseFiles({
  [`${SESSIONS}/3.json`]: registry('comfy-1', 'comfy-pc', native(OTHER_ROOT)),
  [USER_CONFIG]: gpuConfig,
  ...extra,
})

const ownMachine = (w: World) => JSON.parse(w.files.get(`${MACHINE}/me-1.json`) ?? 'null')

/** Where the world records the prompts a session submits to wake itself, as messages to itself. */
let selfSent: { to: string; text: string }[] | null = null

function captureSends(on: On): { to: string; text: string }[] {
  const sent: { to: string; text: string }[] = []
  on('session.send', ($, e) => {
    if (JSON.stringify(e.to).includes('me-1')) return { isDelivered: false, reason: 'no live session on this machine has id me-1' }
    sent.push({ to: e.to, text: e.text })
    return { isDelivered: true }
  })
  selfSent = sent
  return sent
}

test('a gpu held in another folder stops a gpu command, every time, and puts this session in line', async ($, on) => {
  mock.clock(on, { now: T0 })
  const w = world(on, machineFiles({
    [`${MACHINE}/comfy-1.json`]: machineCard({ holds: [gpuHold()] }),
    [`${HOME}/.claude/roster/locks/gpu.json`]: JSON.stringify({ sessionId: 'comfy-1', name: 'comfy-pc', since: new Date(T0 - 40 * 60_000).toISOString() }),
  }))
  let ran = 0
  on('tool.call', () => { ran++; return { result: { stdout: 'ok', stderr: '', interrupted: false } } })
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })

  const first = await $.tool.call({ tool: 'Bash', command: 'bl.cmd run sets/a.py' })
  const text = first.text ?? first.deny ?? ''
  expect(text).toContain('gpu held by comfy-pc in comfy for 40m (python main.py --port 8199), expects ~3h')
  expect(text).toContain('This command has not run yet.')
  expect(text).toContain('mcp__roster__wait')
  // An agent that ends its turn gets a background wait that ends when the holder's claim is gone or replaced.
  expect(text).toContain(`while grep -qs 'comfy-1' '${HOME}/.claude/roster/locks/gpu.json'; do sleep 15; done`)
  const second = await $.tool.call({ tool: 'Bash', command: 'bl.cmd run sets/a.py' })
  expect(second.text ?? second.deny ?? '').toContain('roster: wait: gpu held by comfy-pc')
  expect(ran).toBe(0)
  expect(ownMachine(w).waiting.map((x: { resource: string }) => x.resource)).toEqual(['gpu'])
})

test('a free gpu is held while its command runs, then recorded with its pattern', async ($, on) => {
  mock.clock(on, { now: T0 })
  const w = world(on, machineFiles())
  let during: unknown = null
  on('tool.call', () => { during = ownMachine(w); return { result: { stdout: 'ok', stderr: '', interrupted: false } } })
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await $.tool.call({ tool: 'Bash', command: 'bl.cmd run sets/a.py --timeout 1200' })
  expect((during as { holds: { resource: string; how: string }[] }).holds[0]).toMatchObject({ resource: 'gpu', how: 'command' })
  expect(w.files.has(`${MACHINE}/me-1.json`)).toBe(false)
  const runs = JSON.parse(w.files.get(`${MACHINE_RUNS}/gpu.json`) ?? '{}').runs
  expect(runs[0]).toMatchObject({ resource: 'gpu', pattern: 'bl.cmd run', by: 'agent-me', root: ROOT, ok: true })
})

test('past runs of the same pattern give a hold its estimate', async ($, on) => {
  mock.clock(on, { now: T0 })
  const past = (startMin: number, secs: number) => ({
    resource: 'gpu', pattern: 'bl.cmd run', by: 'x', root: ROOT, ok: true,
    startedAt: new Date(T0 - startMin * 60_000).toISOString(), endedAt: new Date(T0 - startMin * 60_000 + secs * 1000).toISOString(),
  })
  const w = world(on, machineFiles({ [`${MACHINE_RUNS}/gpu.json`]: JSON.stringify({ runs: [past(90, 80), past(60, 95), past(30, 100)] }) }))
  let expectMs: unknown = null
  on('tool.call', () => { expectMs = ownMachine(w).holds[0].expectMs; return { result: { stdout: '', stderr: '', interrupted: false } } })
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await $.tool.call({ tool: 'Bash', command: 'bl.cmd run x' })
  expect(expectMs).toBe(100_000)
})

test('a start pattern holds the gpu until its stop pattern runs, which tells whoever is in line', async ($, on) => {
  mock.clock(on, { now: T0 })
  const w = world(on, machineFiles())
  const sent = captureSends(on)
  on('tool.call', () => ({ result: { stdout: '', stderr: '', interrupted: false } }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })

  const started = await $.tool.call({ tool: 'Bash', command: 'python main.py --port 8188' })
  w.files.set(`${MACHINE}/comfy-1.json`, machineCard({ waiting: [{ resource: 'gpu', since: new Date(T0).toISOString() }] }))
  expect((started.context ?? []).join('\n')).toContain('until its stop command runs')
  expect(ownMachine(w).holds[0]).toMatchObject({ resource: 'gpu', how: 'started', pattern: 'main.py --port' })
  // Its own batch matches a gpu pattern too: it already holds the gpu, so it just runs.
  await $.tool.call({ tool: 'Bash', command: 'python qgraphs.py batch1' })
  expect(ownMachine(w).holds.length).toBe(1)
  expect(sent).toEqual([])

  await $.tool.call({ tool: 'Bash', command: 'Get-NetTCPConnection -LocalPort 8188 | Stop-Process' })
  expect(w.files.has(`${MACHINE}/me-1.json`)).toBe(false)
  expect(sent.length).toBe(1)
  expect(sent[0]?.to).toContain('comfy-1')
  expect(sent[0]?.text).toBe('roster: gpu is free now (agent-me released it). You are first in line: if you have not run your command yet, run it within 3m, or the next in line gets it.')
})

test('closing the session frees its machine holds and tells whoever is in line', async ($, on) => {
  mock.clock(on, { now: T0 })
  const w = world(on, machineFiles())
  const sent = captureSends(on)
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await $.tool.call({ tool: 'mcp__roster__hold', resource: 'gpu', expect: '2h' })
  expect(ownMachine(w).holds[0].expectMs).toBe(2 * 3_600_000)
  w.files.set(`${MACHINE}/comfy-1.json`, machineCard({ waiting: [{ resource: 'gpu', since: new Date(T0).toISOString() }] }))
  await $.tool.call({ tool: 'mcp__roster__board' })
  await $.session.end({ reason: 'other', sessionId: 'me-1', resume: { sessionId: 'me-1' } as never })
  expect(w.files.has(`${MACHINE}/me-1.json`)).toBe(false)
  expect(sent.map(m => m.text).join('\n')).toContain('gpu is free now')
})

test("a crashed holder's card is removed and whoever is in line is told", async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const crashed = machineCard({ sessionId: 'dead-1', name: 'old-render', holds: [gpuHold()], updatedAt: new Date(T0 - 5 * 60_000).toISOString() })
  const w = world(on, machineFiles({
    [`${MACHINE}/dead-1.json`]: crashed,
    [`${MACHINE}/comfy-1.json`]: machineCard({ waiting: [{ resource: 'gpu', since: new Date(T0 - 60_000).toISOString() }] }),
    // Its process on this host has ended: the claim goes at once.
    [`${HOME}/.claude/roster/locks/gpu.json`]: JSON.stringify({ sessionId: 'dead-1', name: 'old-render', since: new Date(T0 - 40 * 60_000).toISOString(), pid: 9001, host: 'testhost' }),
    // An older claim with no process named, from a session that crashed before its card showed it.
    [`${HOME}/.claude/roster/locks/vram.json`]: JSON.stringify({ sessionId: 'ghost-9', name: 'ghost', since: new Date(T0 - 40 * 60_000).toISOString() }),
  }))
  const sent = captureSends(on)
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  expect(w.files.has(`${MACHINE}/dead-1.json`)).toBe(false)
  // Claims whose owners are gone go too, card or not, so background waits watching them end:
  // at once when its process is known to have ended (not on Windows, where it can't be checked).
  if (!WIN) expect(w.files.has(`${HOME}/.claude/roster/locks/gpu.json`)).toBe(false)
  // With no process to check, it goes only once this session has seen it unrefreshed for 45 s.
  expect(w.files.has(`${HOME}/.claude/roster/locks/vram.json`)).toBe(true)
  await clock.advance(60_000)
  expect(w.files.has(`${HOME}/.claude/roster/locks/gpu.json`)).toBe(false)
  expect(w.files.has(`${HOME}/.claude/roster/locks/vram.json`)).toBe(false)
  expect(sent.length).toBe(1)
  expect(sent[0]?.text).toContain("gpu is free now (old-render's session ended)")
})

test('hold refuses a gpu held elsewhere and joins the line; ram is shared and just says who else uses it', async ($, on) => {
  mock.clock(on, { now: T0 })
  const ramHold = { resource: 'ram', since: new Date(T0 - 60_000).toISOString(), how: 'manual', note: 'wan batch', files: [], filesTotal: 0 }
  const w = world(on, machineFiles({ [`${MACHINE}/comfy-1.json`]: machineCard({ holds: [gpuHold(), ramHold] }) }))
  let ran = 0
  on('tool.call', () => { ran++; return { result: { stdout: '', stderr: '', interrupted: false } } })
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })

  const gpu = await $.tool.call({ tool: 'mcp__roster__hold', resource: 'gpu' })
  expect(String(gpu.result)).toContain('You do not hold gpu yet. You are in line; hold it again once it is free.')
  expect(ownMachine(w).holds).toEqual([])
  expect(ownMachine(w).waiting[0].resource).toBe('gpu')

  const ram = await $.tool.call({ tool: 'Bash', command: 'bigjob --all' })
  expect(ran).toBe(1)
  expect((ram.context ?? []).join('\n')).toContain('ram held by comfy-pc in comfy for 1m (wan batch)')
})

test('wait returns once the gpu is free and this session is first in line, with no message to itself', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const w = world(on, machineFiles({ [`${MACHINE}/comfy-1.json`]: machineCard({ holds: [gpuHold({ expectMs: 41 * 60_000 })] }) }))
  const sent = captureSends(on)
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  const waiting = $.tool.call({ tool: 'mcp__roster__wait', resource: 'gpu' })
  await clock.advance(5_000)
  expect(ownMachine(w).waiting[0].resource).toBe('gpu')
  w.files.set(`${MACHINE}/comfy-1.json`, machineCard({ updatedAt: new Date(T0 + 9_000).toISOString() }))
  await clock.advance(5_000)
  const r = await waiting
  expect(String(r.result)).toContain('gpu is free and yours')
  // Waiting in the tool, it hears the answer there: no message to itself.
  expect(sent).toEqual([])
})

test('wait gives up after its minutes and keeps this session in line', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const w = world(on, machineFiles({ [`${MACHINE}/comfy-1.json`]: machineCard({ holds: [gpuHold()] }) }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  const waiting = $.tool.call({ tool: 'mcp__roster__wait', resource: 'gpu', minutes: 1 })
  for (let i = 0; i < 13; i++) {
    w.files.set(`${MACHINE}/comfy-1.json`, machineCard({ holds: [gpuHold()], updatedAt: new Date(T0 + i * 5_000).toISOString() }))
    await clock.advance(5_000)
  }
  const r = await waiting
  expect(String(r.result)).toContain('Still not free after 1 minutes')
  expect(ownMachine(w).waiting[0].resource).toBe('gpu')
})

test('someone first in line keeps first claim on a free gpu', async ($, on) => {
  mock.clock(on, { now: T0 })
  world(on, machineFiles({ [`${MACHINE}/comfy-1.json`]: machineCard({ waiting: [{ resource: 'gpu', since: new Date(T0 - 60_000).toISOString() }] }) }))
  let ran = 0
  on('tool.call', () => { ran++; return { result: { stdout: '', stderr: '', interrupted: false } } })
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  const r = await $.tool.call({ tool: 'Bash', command: 'bl.cmd run a' })
  expect(r.text ?? r.deny ?? '').toContain('roster: wait: gpu is free, but comfy-pc is first in line for it')
  expect(r.text ?? r.deny ?? '').toContain('This command has not run yet.')
  expect(ran).toBe(0)
  const held = await $.tool.call({ tool: 'mcp__roster__hold', resource: 'gpu' })
  expect(String(held.result)).toContain('You do not hold gpu yet.')
})

test('/roster free clears a stuck gpu hold for everyone', async ($, on) => {
  mock.clock(on, { now: T0 })
  const w = world(on, machineFiles({ [`${MACHINE}/comfy-1.json`]: machineCard({ holds: [gpuHold()] }) }))
  let ran = 0
  on('tool.call', () => { ran++; return { result: { stdout: '', stderr: '', interrupted: false } } })
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  const freed = await $.command.run({ command: 'roster', args: 'free gpu', origin: { kind: 'composer' } } as never)
  expect(String((freed as { text?: string }).text)).toContain('Freed gpu from comfy-pc')
  expect(Object.keys(JSON.parse(w.files.get(`${HOME}/.claude/roster/freed.json`) ?? '{}'))).toEqual(['gpu'])
  await $.tool.call({ tool: 'Bash', command: 'bl.cmd run a' })
  expect(ran).toBe(1)
})

test('the start note shows machine holds from other folders, and the board lists them', async ($, on) => {
  mock.clock(on, { now: T0 })
  world(on, machineFiles({ [`${MACHINE}/comfy-1.json`]: machineCard({ holds: [gpuHold()] }) }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  const note = (await $.prompt.context({ blocks: [] })).blocks.find(b => b.name === 'roster')?.text ?? ''
  expect(note).toContain('This machine, across all folders (gpu one at a time; commands that use them hold them on their own):')
  expect(note).toContain('- gpu held by comfy-pc in comfy for 40m')
  const board = await $.tool.call({ tool: 'mcp__roster__board' })
  expect(String(board.result)).toContain('this machine:')
})

test('a gpu holder past its estimate is told once, through a look at the board; a shared ram holder is not', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  world(on, machineFiles())
  on('tool.call', () => ({ result: 'x' }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await $.tool.call({ tool: 'mcp__roster__hold', resource: 'gpu', expect: '10m' })
  await $.tool.call({ tool: 'mcp__roster__hold', resource: 'ram' })
  await clock.advance(70 * 60_000)
  await $.tool.call({ tool: 'mcp__roster__board' })
  // Busy, it is told at its next tool call, once.
  const r = await $.tool.call({ tool: 'Read', file_path: native(`${ROOT}/x.ts`) })
  const text = (r.context ?? []).join('\n')
  expect(text).toContain('past your ~10m estimate')
  expect(text.includes('you have held ram')).toBe(false)
  await clock.advance(60_000)
  const again = await $.tool.call({ tool: 'Read', file_path: native(`${ROOT}/x.ts`) })
  expect((again.context ?? []).join('\n').includes('estimate')).toBe(false)
})


const LOCKS = `${HOME}/.claude/roster/locks`
const lockFor = (sessionId: string, name: string, sinceMs: number, pid?: number) => JSON.stringify({ sessionId, name, since: new Date(sinceMs).toISOString(), ...(pid ? { pid, host: 'testhost' } : {}) })

test('a fresh claim by another session blocks the gpu before its card shows it', async ($, on) => {
  mock.clock(on, { now: T0 })
  world(on, machineFiles({ [`${LOCKS}/gpu.json`]: lockFor('comfy-1', 'comfy-pc', T0 - 5_000) }))
  let ran = 0
  on('tool.call', () => { ran++; return { result: { stdout: '', stderr: '', interrupted: false } } })
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  const r = await $.tool.call({ tool: 'Bash', command: 'bl.cmd run a' })
  expect(r.text ?? r.deny ?? '').toContain('roster: wait: gpu was just taken by comfy-pc. This command has not run yet.')
  expect(ran).toBe(0)
})

test('a claim left by a session that is gone is taken over, and only one claim exists', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const w = world(on, machineFiles({ [`${LOCKS}/gpu.json`]: lockFor('dead-1', 'old', T0 - 10 * 60_000, 9001) }))
  let claim: unknown = null
  on('tool.call', () => { claim = JSON.parse(w.files.get(`${LOCKS}/gpu.json`) ?? 'null'); return { result: { stdout: '', stderr: '', interrupted: false } } })
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  // On Windows its process can't be checked: the claim goes after two looks 45 s apart.
  if (WIN) await clock.advance(46_000)
  await $.tool.call({ tool: 'Bash', command: 'bl.cmd run a' })
  expect((claim as { sessionId: string }).sessionId).toBe('me-1')
  expect(w.files.has(`${LOCKS}/gpu.json`)).toBe(false)
})

test('a first in line that lets its turn pass leaves the line, and the next is told', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const behind = (at: number) => machineCard({ updatedAt: new Date(at).toISOString(), waiting: [{ resource: 'gpu', since: new Date(T0 - 60_000).toISOString() }] })
  // This session is first in line for a free gpu; comfy-pc is behind it.
  const w = world(on, machineFiles({
    [`${SESSIONS}/1.json`]: registry('me-1', 'agent-me', native(ROOT), 'idle'),
    [`${MACHINE}/me-1.json`]: machineCard({ sessionId: 'me-1', name: 'agent-me', root: ROOT, waiting: [{ resource: 'gpu', since: new Date(T0 - 120_000).toISOString() }] }),
    [`${MACHINE}/comfy-1.json`]: behind(T0),
  }))
  const sent = captureSends(on)
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: true })
  for (let i = 1; i <= 8; i++) {
    w.files.set(`${MACHINE}/comfy-1.json`, behind(T0 + i * 30_000))
    await clock.advance(30_000)
  }
  expect(w.files.has(`${MACHINE}/me-1.json`)).toBe(false)
  // It told itself once when it found the gpu free, then the next in line once it let its turn pass.
  expect(sent.map(m => m.to.includes('me-1') ? 'self' : m.to.includes('comfy-1') ? 'comfy' : m.to)).toEqual(['self', 'comfy'])
  expect(sent[1]?.text).toContain('agent-me let its turn pass')
})

test('a crashed holder is announced once, though every session sweeps', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const crashed = machineCard({ sessionId: 'dead-1', name: 'old-render', holds: [gpuHold()], updatedAt: new Date(T0 - 5 * 60_000).toISOString() })
  world(on, machineFiles({
    [`${MACHINE}/dead-1.json`]: crashed,
    [`${MACHINE}/comfy-1.json`]: machineCard({ waiting: [{ resource: 'gpu', since: new Date(T0 - 60_000).toISOString() }] }),
  }))
  const sent = captureSends(on)
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await clock.advance(30_000)
  await $.tool.call({ tool: 'mcp__roster__board' })
  expect(sent.filter(m => m.text.includes("old-render's session ended")).length).toBe(1)
})

test('release takes a waiting agent out of the line', async ($, on) => {
  mock.clock(on, { now: T0 })
  const w = world(on, machineFiles({ [`${MACHINE}/comfy-1.json`]: machineCard({ holds: [gpuHold()] }) }))
  on('tool.call', () => ({ result: { stdout: '', stderr: '', interrupted: false } }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await $.tool.call({ tool: 'Bash', command: 'bl.cmd run a' })
  expect(ownMachine(w).waiting.length).toBe(1)
  const r = await $.tool.call({ tool: 'mcp__roster__release', resource: 'gpu' })
  expect(String(r.result)).toContain('you left the line for gpu')
  expect(w.files.has(`${MACHINE}/me-1.json`)).toBe(false)
})

test('a hold the person freed is recorded as a run estimates skip', async ($, on) => {
  mock.clock(on, { now: T0 })
  const w = world(on, machineFiles())
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await $.tool.call({ tool: 'mcp__roster__hold', resource: 'gpu' })
  await $.command.run({ command: 'roster', args: 'free gpu', origin: { kind: 'composer' } } as never)
  const runs = JSON.parse(w.files.get(`${MACHINE_RUNS}/gpu.json`) ?? '{}').runs
  expect(runs.at(-1).ok).toBe(false)
  expect(w.files.has(`${LOCKS}/gpu.json`)).toBe(false)
})

test('a start that fails frees the gpu at once; a stop that errors still frees it', async ($, on) => {
  mock.clock(on, { now: T0 })
  const w = world(on, machineFiles())
  let isError = true
  on('tool.call', () => (isError
    ? { result: { stdout: '', stderr: 'boom', interrupted: false }, isError: true as const }
    : { result: { stdout: '', stderr: '', interrupted: false } }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await $.tool.call({ tool: 'Bash', command: 'python main.py --port 8199' })
  expect(w.files.has(`${MACHINE}/me-1.json`)).toBe(false)
  expect(w.files.has(`${LOCKS}/gpu.json`)).toBe(false)
  isError = false
  await $.tool.call({ tool: 'Bash', command: 'python main.py --port 8199' })
  expect(ownMachine(w).holds[0].how).toBe('started')
  isError = true
  await $.tool.call({ tool: 'Bash', command: 'Stop-Process -Id 4242' })
  expect(w.files.has(`${MACHINE}/me-1.json`)).toBe(false)
  expect(w.files.has(`${LOCKS}/gpu.json`)).toBe(false)
})

test('cards are written whole, through a file beside them', async ($, on) => {
  mock.clock(on, { now: T0 })
  const w = world(on, machineFiles())
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await $.tool.call({ tool: 'mcp__roster__hold', resource: 'gpu' })
  expect([...w.files.keys()].some(k => k.endsWith('.tmp'))).toBe(false)
  expect(ownMachine(w).holds[0].resource).toBe('gpu')
})

test('after /clear the new cards and the claim carry the new id before the old cards go', async ($, on) => {
  mock.clock(on, { now: T0 })
  const w = world(on, machineFiles())
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await $.tool.call({ tool: 'mcp__roster__hold', resource: 'gpu' })
  w.id = 'me-2'
  await $.tool.call({ tool: 'mcp__roster__update', notes: ['x'] })
  expect(w.files.has(`${MACHINE}/me-1.json`)).toBe(false)
  expect(JSON.parse(w.files.get(`${MACHINE}/me-2.json`) ?? '{}').holds[0].resource).toBe('gpu')
  expect(JSON.parse(w.files.get(`${LOCKS}/gpu.json`) ?? '{}').sessionId).toBe('me-2')
  expect(w.files.has(`${LIVE}/me-1.json`)).toBe(false)
})

test('a reload keeps a running command\'s gpu hold while its claim stands, and drops it when the claim goes', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const running = { resource: 'gpu', since: new Date(T0 - 60_000).toISOString(), how: 'command', command: 'bl.cmd run a', files: [], filesTotal: 0, pattern: 'bl.cmd run' }
  const w = world(on, machineFiles({
    [`${MACHINE}/me-1.json`]: machineCard({ sessionId: 'me-1', name: 'agent-me', root: ROOT, holds: [running] }),
    [`${LOCKS}/gpu.json`]: lockFor('me-1', 'agent-me', T0 - 60_000),
  }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  expect(ownMachine(w).holds[0].resource).toBe('gpu')
  w.files.delete(`${LOCKS}/gpu.json`)
  await clock.advance(30_000)
  expect(w.files.has(`${MACHINE}/me-1.json`)).toBe(false)
})

test('wait giving up on a stale holder still says to ask it', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const stale = gpuHold({ since: new Date(T0 - 2 * 3_600_000).toISOString(), expectMs: undefined })
  const w = world(on, machineFiles({ [`${MACHINE}/comfy-1.json`]: machineCard({ holds: [stale] }) }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  const waiting = $.tool.call({ tool: 'mcp__roster__wait', resource: 'gpu', minutes: 1 })
  for (let i = 0; i < 13; i++) {
    w.files.set(`${MACHINE}/comfy-1.json`, machineCard({ holds: [stale], updatedAt: new Date(T0 + i * 5_000).toISOString() }))
    await clock.advance(5_000)
  }
  const text = String((await waiting).result)
  expect(text).toContain('Still not free after 1 minutes')
  expect(text).toContain('Ask comfy-pc (SendMessage) whether it still needs gpu.')
})

test('with gpu patterns set but nothing held, the start note adds nothing', async ($, on) => {
  mock.clock(on, { now: T0 })
  world(on, machineFiles())
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  const note = (await $.prompt.context({ blocks: [] })).blocks.find(b => b.name === 'roster')?.text ?? ''
  expect(note.includes('This machine')).toBe(false)
})


test('an idle waiter that finds itself first with the gpu free wakes itself once', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  world(on, machineFiles({
    [`${SESSIONS}/1.json`]: registry('me-1', 'agent-me', native(ROOT), 'idle'),
    [`${MACHINE}/me-1.json`]: machineCard({ sessionId: 'me-1', name: 'agent-me', root: ROOT, pid: '4242', waiting: [{ resource: 'gpu', since: new Date(T0 - 60_000).toISOString() }] }),
  }))
  const sent = captureSends(on)
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: true })
  await clock.advance(30_000)
  await clock.advance(30_000)
  expect(sent.length).toBe(1)
  expect(sent[0]?.to).toContain('me-1')
  expect(sent[0]?.text).toContain('gpu is free now')
})

const lineOfTwo = () => ({
  [`${MACHINE}/me-1.json`]: machineCard({ sessionId: 'me-1', name: 'agent-me', root: ROOT, pid: '4242', waiting: [{ resource: 'gpu', since: new Date(T0 - 60_000).toISOString() }] }),
  [`${MACHINE}/comfy-1.json`]: machineCard({ waiting: [{ resource: 'gpu', since: new Date(T0 - 30_000).toISOString() }] }),
})

test('leaving the line tells the next in line', async ($, on) => {
  mock.clock(on, { now: T0 })
  world(on, machineFiles(lineOfTwo()))
  const sent = captureSends(on)
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  sent.length = 0
  await $.tool.call({ tool: 'mcp__roster__release', resource: 'gpu' })
  expect(sent.map(m => m.to.includes('comfy-1'))).toEqual([true])
})

test('closing while in line tells the next in line', async ($, on) => {
  mock.clock(on, { now: T0 })
  world(on, machineFiles(lineOfTwo()))
  const sent = captureSends(on)
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  sent.length = 0
  await $.session.end({ reason: 'other', sessionId: 'me-1', resume: { sessionId: 'me-1' } as never })
  expect(sent.map(m => m.to.includes('comfy-1'))).toEqual([true])
})

test('two of one session\'s gpu commands at once: the hold lasts until the second ends', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const w = world(on, machineFiles())
  const gates: (() => void)[] = []
  on('tool.call', () => new Promise(resolve => gates.push(() => resolve({ result: { stdout: '', stderr: '', interrupted: false } }))))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  const one = $.tool.call({ tool: 'Bash', command: 'bl.cmd run a' })
  const two = $.tool.call({ tool: 'Bash', command: 'bl.cmd run b' })
  for (let i = 0; i < 200 && gates.length < 2; i++) await clock.advance(0)
  expect(gates.length).toBe(2)
  gates[0]!()
  await one
  expect(ownMachine(w)?.holds.map((h: { resource: string }) => h.resource)).toEqual(['gpu'])
  expect(w.files.has(`${LOCKS}/gpu.json`)).toBe(true)
  gates[1]!()
  await two
  expect(w.files.has(`${MACHINE}/me-1.json`)).toBe(false)
  expect(w.files.has(`${LOCKS}/gpu.json`)).toBe(false)
})

test('a claim is made readable by every user once; a release or refresh just after it still finds the claim', async ($, on) => {
  // Windows: no modes to set.
  if (WIN) return
  const clock = mock.clock(on, { now: T0 })
  const w = world(on, machineFiles())
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await $.tool.call({ tool: 'mcp__roster__hold', resource: 'gpu', expect: '1h' })
  await clock.advance(0)
  const chmods = () => w.ran.filter(a => a[0] === 'chmod' && a[1] === '644' && norm(a[2] ?? '') === `${LOCKS}/gpu.json`).length
  expect(chmods()).toBe(1)
  // Refreshed by its moved version, and not chmodded again: a rewrite keeps the mode.
  const before = w.mtimes.get(`${LOCKS}/gpu.json`)
  await clock.advance(30_000)
  await clock.advance(30_000)
  expect(chmods()).toBe(1)
  expect(w.writes.filter(p => p === `${LOCKS}/gpu.json`).length).toBeGreaterThan(1)
  await $.tool.call({ tool: 'mcp__roster__release', resource: 'gpu' })
  expect(w.files.has(`${LOCKS}/gpu.json`)).toBe(false)
  void before
})

test('a release right after the claim, while its chmod moves the version, leaves no claim behind', async ($, on) => {
  if (WIN) return
  mock.clock(on, { now: T0 })
  const w = world(on, machineFiles())
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  w.slowChmod = []
  await $.tool.call({ tool: 'mcp__roster__hold', resource: 'gpu' })
  await $.tool.call({ tool: 'mcp__roster__release', resource: 'gpu' })
  for (const go of w.slowChmod) go()
  expect(w.files.has(`${LOCKS}/gpu.json`)).toBe(false)
})

test('a refresh while the claim\'s chmod moves the version keeps the claim and its refreshes', async ($, on) => {
  if (WIN) return
  const clock = mock.clock(on, { now: T0 })
  const w = world(on, machineFiles())
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  w.slowChmod = []
  await $.tool.call({ tool: 'mcp__roster__hold', resource: 'gpu', expect: '1h' })
  const writes = () => w.landed.filter(p => p === `${LOCKS}/gpu.json`).length
  const first = writes()
  await clock.advance(30_000)
  await clock.advance(30_000)
  expect(writes()).toBeGreaterThan(first)
  for (const go of w.slowChmod) go()
  await $.tool.call({ tool: 'mcp__roster__release', resource: 'gpu' })
  expect(w.files.has(`${LOCKS}/gpu.json`)).toBe(false)
})

test('a resumed session, a new process, does not take back its old gpu hold', async ($, on) => {
  mock.clock(on, { now: T0 })
  const old = { resource: 'gpu', since: new Date(T0 - 600_000).toISOString(), how: 'started', command: 'python main.py --port 8199', files: [], filesTotal: 0 }
  const w = world(on, machineFiles({
    [`${MACHINE}/me-1.json`]: machineCard({ sessionId: 'me-1', name: 'agent-me', root: ROOT, pid: '1111', holds: [old] }),
    [`${LOCKS}/gpu.json`]: lockFor('me-1', 'agent-me', T0 - 600_000),
  }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  expect(w.files.has(`${MACHINE}/me-1.json`)).toBe(false)
  expect(w.files.has(`${LOCKS}/gpu.json`)).toBe(false)
})

test('/roster free also clears the line from before it', async ($, on) => {
  mock.clock(on, { now: T0 })
  world(on, machineFiles({
    [`${MACHINE}/comfy-1.json`]: machineCard({ waiting: [{ resource: 'gpu', since: new Date(T0 - 60_000).toISOString() }] }),
    [`${HOME}/.claude/roster/freed.json`]: JSON.stringify({ gpu: new Date(T0 - 30_000).toISOString() }),
  }))
  let ran = 0
  on('tool.call', () => { ran++; return { result: { stdout: '', stderr: '', interrupted: false } } })
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await $.tool.call({ tool: 'Bash', command: 'bl.cmd run a' })
  expect(ran).toBe(1)
})

test('machine resource names are the same in any case', async ($, on) => {
  mock.clock(on, { now: T0 })
  const w = world(on, machineFiles())
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await $.tool.call({ tool: 'mcp__roster__hold', resource: 'GPU' })
  expect(ownMachine(w).holds[0].resource).toBe('gpu')
  expect(own(w).holds).toEqual([])
})

test('a shared ram hold adds nothing to other sessions\' start notes', async ($, on) => {
  mock.clock(on, { now: T0 })
  const ramHold = { resource: 'ram', since: new Date(T0 - 60_000).toISOString(), how: 'manual', files: [], filesTotal: 0 }
  world(on, machineFiles({ [`${MACHINE}/comfy-1.json`]: machineCard({ holds: [ramHold] }) }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  const note = (await $.prompt.context({ blocks: [] })).blocks.find(b => b.name === 'roster')?.text ?? ''
  expect(note.includes('This machine')).toBe(false)
})


test('a gpu command the engine moves to the background keeps the gpu until released', async ($, on) => {
  mock.clock(on, { now: T0 })
  const w = world(on, machineFiles())
  on('tool.call', () => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b7' } }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  const r = await $.tool.call({ tool: 'Bash', command: 'python qgraphs.py batch' })
  expect((r.context ?? []).join('\n')).toContain('Call mcp__roster__release with resource "gpu"')
  expect(ownMachine(w).holds[0]).toMatchObject({ resource: 'gpu', how: 'background' })
  expect(w.files.has(`${LOCKS}/gpu.json`)).toBe(true)
  expect(w.files.has(`${MACHINE_RUNS}/gpu.json`)).toBe(false)
})

test('a waiter whose roster stopped writing its card loses its place in line', async ($, on) => {
  mock.clock(on, { now: T0 })
  // Still in the session list, but its card is ten minutes old.
  world(on, machineFiles({ [`${MACHINE}/comfy-1.json`]: machineCard({ updatedAt: new Date(T0 - 600_000).toISOString(), waiting: [{ resource: 'gpu', since: new Date(T0 - 900_000).toISOString() }] }) }))
  let ran = 0
  on('tool.call', () => { ran++; return { result: { stdout: '', stderr: '', interrupted: false } } })
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await $.tool.call({ tool: 'Bash', command: 'bl.cmd run a' })
  expect(ran).toBe(1)
})

test('a desk keeps ROSTER_NAME through a retitle; a session below it keeps its own name', async ($, on) => {
  // Windows: no desks; the process check is not made there.
  if (WIN) return
  const clock = mock.clock(on, { now: T0 })
  const w = world(on, baseFiles(), '', { ROSTER_NAME: 'homelab-desk' })
  // A session remote control spawned: its command line carries --sdk-url.
  w.args = '/home/ai/.local/share/claude/versions/2.1.352 --print --sdk-url https://api.test/v1/code/sessions/cse_1 --input-format stream-json'
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  expect(own(w).name).toBe('homelab-desk')
  // Claude Code retitles it.
  w.files.set(`${SESSIONS}/1.json`, registry('me-1', 'Failing WD Red disk warranty check'))
  await clock.advance(31_000)
  expect(own(w).name).toBe('homelab-desk')
})

test('a second session the desk\'s server spawns keeps its own name while the desk holds it', async ($, on) => {
  if (WIN) return
  mock.clock(on, { now: T0 })
  // The desk, started an hour earlier, holds the name; it is in the session list as homelab-2b.
  const w = world(on, baseFiles({
    [`${SESSIONS}/2.json`]: registry('art-1', 'homelab-2b'),
    [`${LIVE}/art-1.json`]: peerCard({ name: 'homelab-desk' }),
  }), '', { ROSTER_NAME: 'homelab-desk' })
  w.args = 'claude --print --sdk-url https://api.test/v1/code/sessions/cse_2'
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  expect(own(w).name).toBe('agent-me')
  // Its board shows the desk by the desk's own name, not the session list's.
  expect(JSON.stringify(await $.tool.call({ tool: 'mcp__roster__board' }))).toContain('homelab-desk')
})

test('a desk Claude Code reports as interactive still takes ROSTER_NAME', async ($, on) => {
  if (WIN) return
  mock.clock(on, { now: T0 })
  const w = world(on, baseFiles(), '', { ROSTER_NAME: 'homelab-desk' })
  w.args = 'claude --print --sdk-url https://api.test/v1/code/sessions/cse_3'
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: true })
  expect(own(w).name).toBe('homelab-desk')
})

test('ROSTER_NAME inherited by a worker or script below a desk is not its name', async ($, on) => {
  mock.clock(on, { now: T0 })
  const w = world(on, baseFiles(), '', { ROSTER_NAME: 'homelab-desk' })
  w.args = 'claude --remote-control --name srv-fix'
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  expect(own(w).name).toBe('agent-me')
})

test('a project resource named like a built-in object property is just a name', async ($, on) => {
  mock.clock(on, { now: T0 })
  const w = world(on, baseFiles({ [`${ROOT}/.claude/roster.json`]: JSON.stringify({ holds: { constructor: ['make it'] } }) }))
  on('tool.call', () => ({ result: { stdout: '', stderr: '', interrupted: false } }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  expect(own(w).name).toBe('agent-me')
  await $.tool.call({ tool: 'Bash', command: 'make it' })
  expect(JSON.parse(w.files.get(`${LIVE}/runs/constructor.json`) ?? '{}').resource).toBe('constructor')
})

test("Claude Code's line about a session waiting for this one is reworded; its other notices are kept", async ($, on) => {
  const session = mock.session(on)
  const notice = (text: string) => $.session.append({ message: { type: 'system', name: 'informational', content: [{ type: 'text', text }] }, door: 'notice', origin: { kind: 'unclassified' }, uuid: 'u-1' } as never)
  await notice('A process claiming the address uds:/tmp/cc-socks/25300.sock asked to be told when this session is next idle — it will get one automated status notice; a one-line status detail is included only if that address is registered.')
  await notice('Something else is idle')
  expect(session.appended().map(r => r.message.content)).toEqual([
    [{ type: 'text', text: 'Another session will be told when this one is done.' }],
    [{ type: 'text', text: 'Something else is idle' }],
  ])
})

// ---------- hall ----------

const HALL_CLIENT = `${HOME}/.config/hall/client.json`
const hallClient = JSON.stringify({ url: 'http://hall.test', tokens: { 'claude-code': 'tok' } })

/** hall on homelab, in memory: a poll is answered with this session's unacked messages it does not have, or held until one comes. */
type FakeHall = {
  calls: { path: string; body: any }[]
  inbox: ReturnType<typeof hallMessage>[]
  acked: string[]
  /** Polls held open now. */
  open: number
  deliver: (m: ReturnType<typeof hallMessage>) => void
  /** Answers the held polls as things stand: the wait is over, or hall stopped. */
  release: () => void
  answer?: (path: string, body: any) => { status: number; body: unknown } | undefined
}

function fakeHall(on: On): FakeHall {
  const wake: (() => void)[] = []
  const release = () => { for (const w of wake.splice(0)) w() }
  const h: FakeHall = { calls: [], inbox: [], acked: [], open: 0, release, deliver: m => { h.inbox.push(m); release() } }
  on('http.fetch', async (_$, e) => {
    const path = e.url.replace('http://hall.test', '')
    const body = e.init?.body ? JSON.parse(e.init.body as string) : null
    h.calls.push({ path, body })
    const reply = (status: number, b: unknown) => ({ value: { status, ok: status < 300, headers: {}, text: JSON.stringify(b) } })
    const own = h.answer?.(path, body)
    if (own) return reply(own.status, own.body)
    if (path === '/v1/health') return reply(200, { ok: true, version: '0.1.0', api: 'd004bfdb7c97' })
    const address = `r1ckrck/alex-laptop/proj/${body?.card?.name}`
    const take = () => h.inbox.filter(m => !(body.have ?? []).includes(m.id))
    if (path === '/v1/poll' || path === '/v1/sync') {
      h.acked.push(...(body.ack ?? []))
      h.inbox = h.inbox.filter(m => !h.acked.includes(m.id))
    }
    if (path === '/v1/poll') {
      if (body.wait && !take().length) {
        h.open++
        await new Promise<void>(r => wake.push(r))
        h.open--
        const late = h.answer?.(path, body)
        if (late) return reply(late.status, late.body)
      }
      return reply(200, { address, person: 'r1ckrck', now: '', messages: take() })
    }
    if (path === '/v1/sync') return reply(200, { cursor: '1', snapshot: true, now: '', cards: [{ ...body.card, person: 'r1ckrck', address }], gone: [], messages: h.inbox })
    if (path === '/v1/end') return reply(200, { ok: true })
    return reply(404, { error: 'not_found', message: path })
  })
  return h
}

const hallMessage = (id: string, body: string) => ({
  id, thread: id, replyTo: null, kind: null, to: 'r1ckrck/alex-laptop/proj/agent-me', toSession: null, fallThrough: false,
  from: { address: 'sam/sam-laptop/notes/scribe', sessionId: 'n-9', person: 'sam', device: 'sam-laptop', harness: 'pi' },
  body, state: 'delivered', sentAt: '', deliveredAt: null, ackedAt: null,
})

test('every tool is registered before start-up work: remote control fixes a session\'s tool list early', async ($, on) => {
  mock.clock(on, { now: T0 })
  const w = world(on, machineFiles({ [HALL_CLIENT]: hallClient }))
  fakeHall(on)
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: true })
  expect(w.toolsAtHostname).toEqual(['board', 'hold', 'release', 'update', 'wait', 'send', 'list', 'thread'])
})

const DOWN = "Messages to and from your other devices and axon agents aren't getting through. A line here will say when they do."
const BACK = 'Messages to and from your other devices and axon agents are getting through again.'

test('messages down: the screen says so once after 10 minutes and once when they are back; the detail goes to the debug log', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const w = world(on, machineFiles({ [HALL_CLIENT]: hallClient }))
  const h = fakeHall(on)
  const ticks = async (n: number) => { for (let i = 0; i < n; i++) await clock.advance(30_000) }
  const drop = (path: string) => { if (path === '/v1/poll') throw new Error('no complete answer within 5000ms'); return undefined }
  const refuse = (path: string) => (path === '/v1/poll' ? { status: 401, body: { error: 'unauthorized', message: 'bad token' } } : undefined)
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  // A dropout of 9 minutes that heals: nothing on screen, the cause in the debug log.
  const cut = async (how: typeof h.answer) => { h.answer = how; h.release(); await clock.advance(1) }
  await clock.advance(1)
  await cut(drop)
  await ticks(18)
  h.answer = undefined
  await ticks(1)
  expect(w.logs).toEqual([])
  // Asked again after 1, 2, 4, 8 and 16 s, then every 30 s: 22 calls in 9 minutes.
  expect(w.debug.filter(l => l.startsWith('hall sync failed: HooksError')).length).toBe(22)
  // Down for longer: told at the first failure past 10 minutes, not before, and once.
  await cut(drop)
  await ticks(20)
  expect(w.logs).toEqual([])
  await ticks(2)
  expect(w.logs).toEqual([DOWN])
  // Still down 2 hours later: not told again.
  await clock.advance(2 * 3_600_000)
  await ticks(30)
  expect(w.logs).toEqual([DOWN])
  h.answer = undefined
  await ticks(2)
  expect(w.logs).toEqual([DOWN, BACK])
  // A short dropout later doesn't replace the outage the person was told of.
  await cut(drop)
  await ticks(2)
  h.answer = undefined
  await ticks(4)
  const shown = await $.command.run({ command: 'roster', args: '', origin: { kind: 'composer' } } as never)
  expect(String((shown as { text?: string }).text).split('\n').at(-1)).toMatch(/last stopped getting through 4m ago, for 2h\. Detail: 2026-10-2\dT[\d:.]+Z, HooksError/)
  // hall answers but refuses this device's key: the same wait, and the line says what is needed.
  await cut(refuse)
  await ticks(20)
  expect(w.logs.length).toBe(2)
  await ticks(10)
  expect(w.logs.length).toBe(3)
  expect(w.logs[2]).toContain('needs a new one')
  expect(w.debug.some(l => l.includes('401 unauthorized: bad token'))).toBe(true)
  h.answer = undefined
  await ticks(1)
  expect(w.logs.at(-1)).toBe(BACK)
})

test('a send while hall does not answer says so without the error name', async ($, on) => {
  mock.clock(on, { now: T0 })
  const w = world(on, machineFiles({ [HALL_CLIENT]: hallClient }))
  const h = fakeHall(on)
  h.answer = () => { throw new Error('aborted') }
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  const r = await $.tool.call({ tool: 'mcp__roster__send', to: 'r1ckrck/alex-laptop/proj/art', body: 'hi' } as never)
  expect(r.result).toBe('hall: nothing was sent: hall did not answer.')
  expect(w.debug.some(l => l.includes('HooksError'))).toBe(true)
})

test('without a hall client file, roster registers no hall tools and makes no call', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const w = world(on, machineFiles())
  const h = fakeHall(on)
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await clock.advance(60_000)
  expect(w.tools.some(t => ['send', 'list', 'thread'].includes(t))).toBe(false)
  expect(h.calls).toEqual([])
})

test('a hall message reaches a busy agent at its next tool call, labelled, once, and is acked', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const w = world(on, machineFiles({ [HALL_CLIENT]: hallClient, [`${MACHINE}/me-1.json`]: machineCard({ sessionId: 'me-1', name: 'agent-me', root: ROOT, pid: '4242', holds: [{ ...gpuHold(), resource: 'ram' }] }) }))
  on('tool.call', () => ({ result: 'x' }))
  const h = fakeHall(on)
  h.deliver(hallMessage('m-1', 'Draft is ready.'))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await clock.advance(30_000)
  expect(w.tools).toEqual(expect.arrayContaining(['send', 'list', 'thread']))
  const synced = h.calls.find(c => c.path === '/v1/poll')!.body.card
  expect(synced.holds.map((x: { scope: string; resource: string }) => `${x.scope}:${x.resource}`)).toContain('machine:ram')
  const r = await $.tool.call({ tool: 'Read', file_path: native(`${ROOT}/x.ts`) })
  const text = (r.context ?? []).join('\n')
  expect(text).toContain("[message from scribe on sam-laptop · sam's agent · Pi]\n  Draft is ready.\n[to reply: roster send, replyTo m-1]")
  await clock.advance(30_000)
  expect(h.acked).toEqual(['m-1'])
  const again = await $.tool.call({ tool: 'Read', file_path: native(`${ROOT}/x.ts`) })
  expect((again.context ?? []).join('\n').includes('Draft is ready')).toBe(false)
})

test('a hall message wakes an idle agent with a submitted prompt, a background command running too', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  // "shell": its turn is over, with a background command still running.
  world(on, machineFiles({ [HALL_CLIENT]: hallClient, [`${SESSIONS}/1.json`]: registry('me-1', 'agent-me', native(ROOT), 'shell') }))
  const sent = captureSends(on)
  const h = fakeHall(on)
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: true })
  h.deliver(hallMessage('m-2', 'Can you take the render?'))
  await clock.advance(30_000)
  expect(sent.filter(m => m.to.includes('me-1')).map(m => m.text).join('\n')).toContain('Can you take the render?')
  await clock.advance(30_000)
  expect(h.acked).toEqual(['m-2'])
})

test('a hall message wakes an idle desk: remote control spawns it in print mode, not interactive', async ($, on) => {
  if (WIN) return
  const clock = mock.clock(on, { now: T0 })
  const w = world(on, machineFiles({ [HALL_CLIENT]: hallClient, [`${SESSIONS}/1.json`]: registry('me-1', 'agent-me', native(ROOT), 'idle') }))
  w.args = 'claude --print --sdk-url https://api.test/v1/code/sessions/cse_1 --input-format stream-json'
  const sent = captureSends(on)
  const h = fakeHall(on)
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  h.deliver(hallMessage('m-3', 'Is the desk there?'))
  await clock.advance(30_000)
  expect(sent.filter(m => m.to.includes('me-1')).map(m => m.text).join('\n')).toContain('Is the desk there?')
})

test('a plain claude -p run is not woken by a hall message', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const w = world(on, machineFiles({ [HALL_CLIENT]: hallClient, [`${SESSIONS}/1.json`]: registry('me-1', 'agent-me', native(ROOT), 'idle') }))
  w.args = 'claude -p "summarise the logs"'
  const sent = captureSends(on)
  const h = fakeHall(on)
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  h.deliver(hallMessage('m-4', 'Anyone?'))
  await clock.advance(30_000)
  expect(sent.filter(m => m.to.includes('me-1'))).toEqual([])
})

test('a mirrored brief and its result go to hall as mirrors, the result in the brief\'s thread', async ($, on) => {
  mock.clock(on, { now: T0 })
  world(on, machineFiles({ [HALL_CLIENT]: hallClient }))
  const h = fakeHall(on)
  h.answer = (path, body) => path === '/v1/messages'
    ? { status: 200, body: { id: body.id, state: body.mirror ? 'mirrored' : 'delivered', to: body.to, toSession: null } }
    : undefined
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  const brief = await $.tool.call({ tool: 'mcp__roster__send', to: 'r1ckrck/alex-laptop/proj/baton-t1', body: 'the brief', kind: 'handoff', mirror: true })
  const briefId = /Message id (\S+)\./.exec(String(brief.result))?.[1]
  expect(briefId).toBeTruthy()
  await $.tool.call({ tool: 'mcp__roster__send', to: 'r1ckrck/alex-laptop/proj/baton-t1', body: 'the result', kind: 'result', replyTo: briefId, mirror: true })
  const sends = h.calls.filter(c => c.path === '/v1/messages').map(c => c.body)
  expect(sends.map(b => [b.mirror, b.kind])).toEqual([[true, 'handoff'], [true, 'result']])
  expect(sends[1].thread).toBe(briefId)
})

test('a reply needs only the message id and a body; one this session was not handed is looked up in hall', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const w = world(on, machineFiles({ [HALL_CLIENT]: hallClient }))
  const h = fakeHall(on)
  h.answer = (path, body) => path === '/v1/messages' ? { status: 200, body: { id: body.id, state: 'delivered', to: body.to, toSession: body.toSession ?? null } }
    : path === '/v1/messages/m-old' ? { status: 200, body: { ...hallMessage('m-old', 'Earlier.'), thread: 't-old' } }
    : undefined
  h.deliver({ ...hallMessage('m-5', 'Draft is ready.'), thread: 't-5' })
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await clock.advance(30_000)
  const send = async (input: Record<string, unknown>) => String((await $.tool.call({ tool: 'mcp__roster__send', ...input } as never)).result)
  const sends = () => h.calls.filter(c => c.path === '/v1/messages').map(c => c.body)
  const scribe = { to: 'sam/sam-laptop/notes/scribe', toSession: 'n-9', fallThrough: true }
  expect(await send({ replyTo: 'm-5', body: 'Thanks.' })).toBe('Sent to scribe on sam-laptop.')
  expect(sends()[0]).toEqual(expect.objectContaining({ ...scribe, replyTo: 'm-5', thread: 't-5', body: 'Thanks.' }))
  expect(await send({ replyTo: 'm-old', body: 'Late.' })).toBe('Sent to scribe on sam-laptop.')
  expect(sends()[1]).toEqual(expect.objectContaining({ ...scribe, replyTo: 'm-old', thread: 't-old' }))
  // Copied in full, as an older roster's reply line asks: taken as given, with no lookup.
  await send({ to: 'sam/sam-laptop/notes/other', toSession: 'n-1', replyTo: 'm-x', body: 'Hi.' })
  expect(sends()[2]).toEqual(expect.objectContaining({ to: 'sam/sam-laptop/notes/other', toSession: 'n-1', replyTo: 'm-x' }))
  expect(h.calls.filter(c => c.path.startsWith('/v1/messages/')).map(c => c.path)).toEqual(['/v1/messages/m-old'])
  // hall doesn't know it either: one line on what to give, nothing sent.
  expect(await send({ replyTo: 'm-gone', body: 'Hello?' })).toContain('message m-gone is not known. Give to as well')
  h.answer = () => { throw new Error('drop') }
  expect(await send({ replyTo: 'm-gone', body: 'Hello?' })).toBe('hall: nothing was sent: hall did not answer.')
  expect(sends().length).toBe(3)
  expect(w.logs).toEqual([])
})

test('a mirror is refused while hall is an older api, which would deliver it', async ($, on) => {
  mock.clock(on, { now: T0 })
  world(on, machineFiles({ [HALL_CLIENT]: hallClient }))
  const h = fakeHall(on)
  h.answer = path => (path === '/v1/health' ? { status: 200, body: { ok: true, version: '0.1.0', api: '9982b474bb57' } } : undefined)
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  const r = await $.tool.call({ tool: 'mcp__roster__send', to: 'r1ckrck/alex-laptop/proj/baton-t1', body: 'the brief', mirror: true })
  expect(String(r.result)).toContain('does not take mirrors yet')
  expect(h.calls.some(c => c.path === '/v1/messages')).toBe(false)
  // hall is upgraded while the session runs: the next mirror goes.
  h.answer = (path, body) => path === '/v1/messages' ? { status: 200, body: { id: body.id, state: 'mirrored', to: body.to, toSession: null } } : undefined
  const r2 = await $.tool.call({ tool: 'mcp__roster__send', to: 'r1ckrck/alex-laptop/proj/baton-t1', body: 'the brief', mirror: true })
  expect(String(r2.result)).toContain('never delivered')
})

test('a send to an address with several sessions lists them; the session ends at hall when it closes', async ($, on) => {
  mock.clock(on, { now: T0 })
  world(on, machineFiles({ [HALL_CLIENT]: hallClient }))
  const h = fakeHall(on)
  h.answer = path => path === '/v1/messages'
    ? { status: 409, body: { error: 'ambiguous', message: 'several', candidates: [{ sessionId: 'a-1', harness: 'claude-code', cwd: '/p', lastSeen: 't' }] } }
    : undefined
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  const r = await $.tool.call({ tool: 'mcp__roster__send', to: 'r1ckrck/r1ckrck-pc/proj/art', body: 'hi' })
  expect(String(r.result)).toContain('toSession "a-1"')
  const sendCall = h.calls.find(c => c.path === '/v1/messages')!
  expect(sendCall.body).toEqual(expect.objectContaining({ from: 'me-1', to: 'r1ckrck/r1ckrck-pc/proj/art', body: 'hi' }))
  await $.session.end({ reason: 'other', sessionId: 'me-1', resume: { sessionId: 'me-1' } as never })
  expect(h.calls.at(-1)).toEqual({ path: '/v1/end', body: { sessionId: 'me-1' } })
})

test('a subagent\'s tool call and a slash command leave hall messages for the main agent', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  world(on, machineFiles({ [HALL_CLIENT]: hallClient }))
  on('tool.call', () => ({ result: 'x' }))
  const h = fakeHall(on)
  h.deliver(hallMessage('m-3', 'For the main agent.'))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await clock.advance(30_000)
  const sub = await $.tool.call({ tool: 'Read', file_path: native(`${ROOT}/x.ts`), agentId: 'sub-1' } as never)
  expect((sub.context ?? []).join('\n').includes('For the main agent')).toBe(false)
  const cmd = await $.prompt.submit({ text: '/clear', command: 'clear', wait: false, origin: { kind: 'composer' } } as never)
  expect(JSON.stringify(cmd).includes('For the main agent')).toBe(false)
  const main = await $.tool.call({ tool: 'Read', file_path: native(`${ROOT}/x.ts`) })
  expect((main.context ?? []).join('\n')).toContain('For the main agent.')
})

test('a message hall hands back after it was shown is acked again, not shown again', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  world(on, machineFiles({ [HALL_CLIENT]: hallClient }))
  on('tool.call', () => ({ result: 'x' }))
  const h = fakeHall(on)
  h.deliver(hallMessage('m-4', 'Once only.'))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await clock.advance(30_000)
  await $.tool.call({ tool: 'Read', file_path: native(`${ROOT}/x.ts`) })
  // hall missed the ack (it came under an id before a /clear) and hands the message back.
  h.acked.length = 0
  h.deliver(hallMessage('m-4', 'Once only.'))
  await clock.advance(1)
  expect(h.acked).toEqual(['m-4'])
  const again = await $.tool.call({ tool: 'Read', file_path: native(`${ROOT}/x.ts`) })
  expect((again.context ?? []).join('\n').includes('Once only')).toBe(false)
})

const idleSession = { [HALL_CLIENT]: hallClient, [`${SESSIONS}/1.json`]: registry('me-1', 'agent-me', native(ROOT), 'idle') }
const mail = (sent: { to: string; text: string }[]) => sent.filter(m => m.to.includes('me-1')).map(m => m.text).join('\n')
const polls = (h: FakeHall) => h.calls.filter(c => c.path === '/v1/poll')

test('one request stays open at hall, and a message through it wakes an idle agent without waiting for a tick', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  world(on, machineFiles(idleSession))
  const sent = captureSends(on)
  const h = fakeHall(on)
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: true })
  await clock.advance(1)
  expect(h.open).toBe(1)
  expect(polls(h).map(c => c.body.wait)).toEqual([undefined, 45])
  h.deliver(hallMessage('m-1', 'Now?'))
  await clock.advance(1)
  expect(mail(sent)).toContain('Now?')
  expect(h.acked).toEqual(['m-1'])
  expect(h.open).toBe(1)
  // The wait is over with nothing to hand out: asked again at once, on one open request.
  await clock.advance(45_000)
  const before = polls(h).length
  h.release()
  await clock.advance(1)
  expect([polls(h).length, h.open]).toEqual([before + 1, 1])
  // An empty answer that comes at once is not followed by another request at once.
  h.release()
  await clock.advance(500)
  expect(h.open).toBe(0)
  await clock.advance(500)
  expect(h.open).toBe(1)
})

test('an idle session with nothing new on its card calls hall only to renew the open request', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  world(on, machineFiles(idleSession))
  const h = fakeHall(on)
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: true })
  await clock.advance(1)
  const before = h.calls.length
  for (let i = 0; i < 4; i++) await clock.advance(30_000)
  expect(h.calls.length).toBe(before)
  await $.tool.call({ tool: 'mcp__roster__update', notes: ['rendering'] } as never)
  await clock.advance(30_000)
  const last = h.calls.at(-1)!
  expect([h.calls.length, last.path, last.body.wait, last.body.card.notes]).toEqual([before + 1, '/v1/poll', undefined, ['rendering']])
})

test('a busy agent whose turn ends with a message waiting is woken by it at once; a subagent\'s end or an interrupt does not', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  world(on, machineFiles({ [HALL_CLIENT]: hallClient, [`${SESSIONS}/1.json`]: registry('me-1', 'agent-me', native(ROOT), 'busy') }))
  on('turn.complete', () => ({ text: '' }))
  const sent = captureSends(on)
  const h = fakeHall(on)
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: true })
  await clock.advance(1)
  h.deliver(hallMessage('m-1', 'After this.'))
  await clock.advance(1)
  expect(polls(h).at(-1)!.body.have).toEqual(['m-1'])
  const end = (over: object) => $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer', ...over } as never)
  await end({ agentId: 'sub-1' })
  await end({ reason: 'aborted', isAborted: true })
  expect(mail(sent)).toBe('')
  await end({})
  await clock.advance(1)
  expect(mail(sent)).toContain('After this.')
})

test('after the machine slept, the request that was open is given up and hall is asked anew', async ($, on) => {
  // Timers stand still through a sleep; the time does not.
  let slept = 0
  on('clock.*' as 'clock.now', async (_$, e, next) => {
    const r = await next(e) as { value?: number }
    return (r.value === undefined ? r : { value: r.value + slept }) as never
  })
  const clock = mock.clock(on, { now: T0 })
  world(on, machineFiles(idleSession))
  const sent = captureSends(on)
  const h = fakeHall(on)
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: true })
  await clock.advance(30_000)
  const before = polls(h).length
  // The open request never answers: its connection died while the lid was closed.
  h.inbox.push(hallMessage('m-1', 'While you slept.'))
  slept = 8 * 3_600_000
  await clock.advance(30_000)
  const since = polls(h).slice(before).map(c => c.body.wait)
  expect(since[0]).toBeUndefined()
  expect(since).toContain(45)
  expect(mail(sent)).toContain('While you slept.')
})

test('a hall without polls is synced every 30 s, and polled once it has them', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  world(on, machineFiles(idleSession))
  const sent = captureSends(on)
  const h = fakeHall(on)
  h.answer = path => (path === '/v1/poll' ? { status: 404, body: { error: 'not_found', message: 'no route POST /v1/poll' } } : undefined)
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: true })
  await clock.advance(1)
  h.deliver(hallMessage('m-1', 'By sync.'))
  for (let i = 0; i < 4; i++) await clock.advance(30_000)
  expect(mail(sent)).toContain('By sync.')
  expect(h.acked).toContain('m-1')
  const syncs = h.calls.filter(c => c.path === '/v1/sync').length
  expect(syncs >= 4 && syncs <= 8).toBe(true)
  h.answer = undefined
  await clock.advance(30_000)
  await clock.advance(1)
  expect(h.open).toBe(1)
})

test('closing the session ends it at hall, and nothing asks again', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  world(on, machineFiles(idleSession))
  const h = fakeHall(on)
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: true })
  await clock.advance(1)
  await $.session.end({ reason: 'other', sessionId: 'me-1', resume: { sessionId: 'me-1' } as never })
  expect(h.calls.at(-1)).toEqual({ path: '/v1/end', body: { sessionId: 'me-1' } })
  const before = h.calls.length
  h.release()
  await clock.advance(60_000)
  expect(h.calls.length).toBe(before)
})

test('/clear, then /resume of the first session, then exit: roster stays on, and each session left is ended at hall', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  const w = world(on, machineFiles(idleSession))
  const h = fakeHall(on)
  const ended = () => h.calls.filter(c => c.path === '/v1/end').map(c => c.body.sessionId)
  const go = async (reason: string, from: string, to: string) => {
    await $.session.end({ reason, sessionId: from, resume: { sessionId: from } } as never)
    w.id = to
    await clock.advance(30_000)
    await clock.advance(30_000)
  }
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: true })
  await clock.advance(1)
  await go('clear', 'me-1', 'me-2')
  expect(ended()).toEqual(['me-1'])
  await go('resume', 'me-2', 'me-1')
  expect(ended()).toEqual(['me-1', 'me-2'])
  expect(w.files.has(`${LIVE}/me-1.json`)).toBe(true)
  expect(polls(h).at(-1)!.body.card.sessionId).toBe('me-1')
  await $.session.end({ reason: 'prompt_input_exit', sessionId: 'me-1', resume: { sessionId: 'me-1' } } as never)
  expect(ended()).toEqual(['me-1', 'me-2', 'me-1'])
})

test('an unchanged card is written every 90 s, a changed one at once', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const w = world(on, machineFiles())
  const writes = () => w.writes.filter(k => k.startsWith(`${LIVE}/me-1`)).length
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  const [first, seen] = [writes(), [] as number[]]
  for (let i = 0; i < 6; i++) { await clock.advance(30_000); seen.push(writes() - first) }
  const per = seen[2]!
  expect(per > 0).toBe(true)
  expect(seen).toEqual([0, 0, per, per, per, 2 * per])
  await $.tool.call({ tool: 'mcp__roster__update', notes: ['rendering'] } as never)
  expect(writes() - first).toBe(3 * per)
})

// ---------- one claim folder for the whole machine ----------

const SHARED_LOCKS = WIN ? 'D:/appdata/roster/locks' : '/data/appdata/roster/locks'

test('lockDir in the user file puts the claims in the machine-wide folder, refreshed every tick', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const w = world(on, machineFiles({ [USER_CONFIG]: JSON.stringify({ ...JSON.parse(gpuConfig), lockDir: SHARED_LOCKS }) }))
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await $.tool.call({ tool: 'mcp__roster__hold', resource: 'gpu' })
  const claim = `${SHARED_LOCKS}/gpu.json`
  expect(JSON.parse(w.files.get(claim)!).sessionId).toBe('me-1')
  expect(w.files.has(`${HOME}/.claude/roster/locks/gpu.json`)).toBe(false)
  const before = w.files.get(claim)
  const writes = w.writes.filter(k => k === claim).length
  await clock.advance(30_000)
  // Rewritten as it stands: the same owner and since, which another user's session reads as live.
  expect(w.writes.filter(k => k === claim).length).toBe(writes + 1)
  expect(w.files.get(claim)).toBe(before)
})

test('a claim from another user or a roster-hold process stands while its file is fresh, and is taken over once it is not', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const claim = `${SHARED_LOCKS}/gpu.json`
  const other = JSON.stringify({ sessionId: 'process:render-box:812', name: 'roster-hold render-profile', since: new Date(T0 - 40 * 60_000).toISOString() })
  const w = world(on, machineFiles({ [USER_CONFIG]: JSON.stringify({ ...JSON.parse(gpuConfig), lockDir: SHARED_LOCKS }), [claim]: other }))
  w.mtimes.set(claim, T0 - 20_000)
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  const held = await $.tool.call({ tool: 'mcp__roster__hold', resource: 'gpu' })
  expect(String(held.result)).toContain('gpu was just taken by roster-hold render-profile')
  expect(JSON.parse(w.files.get(claim)!).sessionId).toBe('process:render-box:812')
  // Its process stopped refreshing it: four minutes on, it is stale and taken over.
  await clock.advance(4 * 60_000)
  const again = await $.tool.call({ tool: 'mcp__roster__hold', resource: 'gpu' })
  expect(String(again.result)).toContain('you hold gpu')
  expect(JSON.parse(w.files.get(claim)!).sessionId).toBe('me-1')
})

test('a takeover in progress elsewhere keeps others off the stale claim; a guard left by a crashed taker is cleared', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const claim = `${SHARED_LOCKS}/gpu.json`
  const stale = JSON.stringify({ sessionId: 'gone-1', name: 'crashed', since: new Date(T0 - 40 * 60_000).toISOString(), pid: 9002, host: 'testhost' })
  const w = world(on, machineFiles({ [USER_CONFIG]: JSON.stringify({ ...JSON.parse(gpuConfig), lockDir: SHARED_LOCKS }), [claim]: stale, [`${claim}.taking`]: 'other-taker' }))
  w.mtimes.set(`${claim}.taking`, T0 - 5_000)
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  const held = await $.tool.call({ tool: 'mcp__roster__hold', resource: 'gpu' })
  expect(String(held.result)).toContain('was just taken by crashed')
  expect(w.files.has(claim)).toBe(true)
  // The other taker crashed: its guard ages out, is cleared, and the next try takes the claim.
  w.mtimes.set(`${claim}.taking`, T0 - 60_000)
  await clock.advance(WIN ? 46_000 : 1_000)
  await $.tool.call({ tool: 'mcp__roster__hold', resource: 'gpu' })
  const again = await $.tool.call({ tool: 'mcp__roster__hold', resource: 'gpu' })
  expect(String(again.result)).toContain('hold gpu')
  expect(JSON.parse(w.files.get(claim)!).sessionId).toBe('me-1')
  expect(w.files.has(`${claim}.taking`)).toBe(false)
})

test('a claim whose process still runs on this host stands however old its file: the machine slept', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  // Windows: processes aren't checked; the two-look window covers a sleep instead (core.test.ts).
  if (WIN) return
  const claim = `${SHARED_LOCKS}/gpu.json`
  const rendering = JSON.stringify({ sessionId: 'process:testhost:777', name: 'roster-hold render', since: new Date(T0 - 60 * 60_000).toISOString(), pid: 777, host: 'testhost' })
  const w = world(on, machineFiles({ [USER_CONFIG]: JSON.stringify({ ...JSON.parse(gpuConfig), lockDir: SHARED_LOCKS }), [claim]: rendering }))
  w.alive.add(777)
  w.mtimes.set(claim, T0 - 50 * 60_000)
  await $.session.start({ cwd: native(ROOT), surface: null, isInteractive: false })
  await clock.advance(5 * 60_000)
  const held = await $.tool.call({ tool: 'mcp__roster__hold', resource: 'gpu' })
  expect(String(held.result)).toContain('was just taken by roster-hold render')
  expect(JSON.parse(w.files.get(claim)!).sessionId).toBe('process:testhost:777')
  // Its process ends: the claim goes on the next look.
  w.alive.delete(777)
  const after = await $.tool.call({ tool: 'mcp__roster__hold', resource: 'gpu' })
  expect(String(after.result)).toContain('hold gpu')
})
