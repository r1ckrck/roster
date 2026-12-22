import { describe, expect, test } from 'claude-code/testing'
import {
  age, aheadInLine, capNotes, diffNotices, drainNotices, estimate, holdWarning, isCardLive, isCardRemovable, isDirty, isInside,
  isLockStale, isPossiblyStale, listFor, labels, machineBlock, machineLine, matchHolds, matchMachine,
  mergeConfig, normPath, parseCard, parseConfig, parseDuration, parseGitStatus, parseMachineCard, parseRegistryEntry, peerLine,
  relPath, renderBoard, renderMachineNote, renderStartNote, snapshot, standingHolds, wakeText,
} from '../hooks/core.ts'
import type { Card, ClaimSigns, Hold, MachineCard, MachinePeer, MachineRun, Peer } from '../hooks/core.ts'

const NOW = Date.parse('2026-10-21T12:00:00.000Z')
const ago = (ms: number) => new Date(NOW - ms).toISOString()

function card(over: Partial<Card> = {}): Card {
  return {
    roster: 1, sessionId: 'aaaaaaaa-1', configDir: 'C:/Users/me/.claude', name: 'art', root: 'C:/p', cwd: 'C:/p', status: 'busy',
    startedAt: ago(3_600_000), updatedAt: ago(5_000), humanAt: ago(120_000), ready: null,
    notes: [], changed: [], changedTotal: 0, holds: [], ...over,
  }
}
const peer = (c: Card): Peer => ({ sessionId: c.sessionId, name: c.name, status: c.status, card: c })

describe('paths', () => {
  test('normalises separators and trailing slashes', () => {
    expect(normPath('C:\\Program Files (x86)\\Mount & Blade\\')).toBe('C:/Program Files (x86)/Mount & Blade')
    expect(normPath('C:/')).toBe('C:/')
    expect(normPath('/')).toBe('/')
    expect(normPath('/Users/me/proj/')).toBe('/Users/me/proj')
  })
  test('compares Windows paths without case, macOS paths with it', () => {
    expect(isInside('c:\\proj\\src\\a.ts', 'C:/Proj', true)).toBe(true)
    expect(isInside('/Users/me/Proj/a.ts', '/Users/me/proj', false)).toBe(false)
    expect(isInside('C:/projector/a', 'C:/proj', true)).toBe(false)
    expect(isInside('C:/proj', 'C:/proj', true)).toBe(true)
  })
  test('gives paths relative to the root, or null outside it', () => {
    expect(relPath('C:\\proj\\src\\a.ts', 'C:/proj', true)).toBe('src/a.ts')
    expect(relPath('/Users/me/proj/src/a.ts', '/Users/me/proj', false)).toBe('src/a.ts')
    expect(relPath('/Users/me/other/a.ts', '/Users/me/proj', false)).toBe(null)
    expect(relPath('C:/proj', 'C:/proj', true)).toBe(null)
  })
})

describe('git status', () => {
  test('reads modified, untracked and renamed entries', () => {
    const z = ' M src/a.ts\0?? notes/\0R  new name.ts\0old name.ts\0A  b.ts\0'
    expect(parseGitStatus(z)).toEqual(['src/a.ts', 'notes/', 'new name.ts', 'b.ts'])
    expect(parseGitStatus('')).toEqual([])
  })
  test('counts a file under an untracked folder as dirty', () => {
    const dirty = ['src/a.ts', 'notes/']
    expect(isDirty('src/a.ts', dirty, false)).toBe(true)
    expect(isDirty('notes/today.md', dirty, false)).toBe(true)
    expect(isDirty('src/b.ts', dirty, false)).toBe(false)
    expect(isDirty('SRC/A.ts', dirty, true)).toBe(true)
    expect(isDirty('SRC/A.ts', dirty, false)).toBe(false)
  })
})

describe('config', () => {
  test('keeps valid resources and patterns, drops the rest', () => {
    const c = parseConfig(JSON.stringify({ holds: { build: ['npm run build', 3, ''], 'bad name!': ['x'], deploy: 'no' } }))
    expect(c).toEqual({ holds: { build: ['npm run build'] }, machines: [], machine: {} })
    expect(parseConfig('not json')).toEqual({ holds: {}, machines: [], machine: {} })
    expect(parseConfig(undefined)).toEqual({ holds: {}, machines: [], machine: {} })
  })
  test('keeps machines with a valid desk, drops the rest, caps the list', () => {
    const c = parseConfig(JSON.stringify({
      machines: [
        { desk: 'server-desk', workers: 'srv-', about: '  Ubuntu server  ' },
        { desk: 'bad desk!' },
        { workers: 'srv-' },
        { desk: 'pc-desk', workers: 'bad prefix!', about: 7 },
        'nope', null, { desk: 'third' }, { desk: 'fourth' },
      ],
    }))
    expect(c.machines).toEqual([
      { desk: 'server-desk', workers: 'srv-', about: 'Ubuntu server' },
      { desk: 'pc-desk', workers: '', about: '' },
      { desk: 'third', workers: '', about: '' },
    ])
    expect(parseConfig(JSON.stringify({ machines: Array.from({ length: 5 }, (_, i) => ({ desk: `d${i}` })) })).machines.length).toBe(3)
  })
  test('the project file wins resource by resource, and its machines replace the user list', () => {
    const desk = { desk: 'server-desk', workers: 'srv-', about: '' }
    const merged = mergeConfig({ holds: { build: ['make'], test: ['npm test'] }, machines: [desk], machine: {} }, { holds: { build: ['Build-All'] }, machines: [], machine: {} })
    expect(merged.holds).toEqual({ build: ['Build-All'], test: ['npm test'] })
    expect(merged.machines).toEqual([desk])
    const other = { desk: 'other-desk', workers: '', about: '' }
    expect(mergeConfig({ holds: {}, machines: [desk], machine: {} }, { holds: {}, machines: [other], machine: {} }).machines).toEqual([other])
  })
  test('matches commands case-insensitively, several resources at once', () => {
    const c = { holds: { build: ['build-all'], deploy: ['Deploy-Module'] }, machines: [], machine: {} }
    expect(matchHolds('& tools\\Build-All.ps1; tools\\Deploy-Module.ps1 -Build', c)).toEqual(['build', 'deploy'])
    expect(matchHolds('git status', c)).toEqual([])
  })
})

describe('cards', () => {
  test('parses a card and fills what is missing', () => {
    const c = parseCard(JSON.stringify({ sessionId: 's1', name: 'art', ready: 'maybe', notes: ['a', 3] }))
    expect(c?.ready).toBe(null)
    expect(c?.notes).toEqual(['a'])
    expect(c?.holds).toEqual([])
    expect(parseCard('')).toBe(null)
    expect(parseCard('{"name":"x"}')).toBe(null)
  })
  test('reads the engine session list', () => {
    expect(parseRegistryEntry('{"sessionId":"abc","name":"agent1","cwd":"C:\\\\p","status":"idle"}')).toEqual({ sessionId: 'abc', name: 'agent1', cwd: 'C:\\p', status: 'idle' })
    expect(parseRegistryEntry('{"pid":1}')).toBe(null)
  })
  test('caps notes at ten short lines', () => {
    const notes = capNotes([...Array.from({ length: 12 }, (_, i) => `note ${i}`), '  ', 'x'.repeat(300)])
    expect(notes.length).toBe(10)
    expect(capNotes(['x'.repeat(300)])[0]?.length).toBe(200)
    expect(capNotes(['  a \n b  '])).toEqual(['a b'])
  })
})

describe('liveness', () => {
  const live = new Set(['aaaaaaaa-1'])
  test('the session list decides when it can be read', () => {
    expect(isCardLive(card(), live, NOW)).toBe(true)
    expect(isCardLive(card({ sessionId: 'gone', updatedAt: ago(5 * 60_000) }), live, NOW)).toBe(false)
    expect(isCardLive(card({ sessionId: 'new', updatedAt: ago(10_000) }), live, NOW)).toBe(true)
  })
  test('the heartbeat decides without it', () => {
    expect(isCardLive(card({ updatedAt: ago(60_000) }), null, NOW)).toBe(true)
    expect(isCardLive(card({ updatedAt: ago(4 * 60_000) }), null, NOW)).toBe(false)
  })
  test('dead cards are removed, at once with the list and after ten minutes without it', () => {
    const dead = card({ sessionId: 'gone', updatedAt: ago(5 * 60_000) })
    expect(isCardRemovable(dead, 0, live, NOW)).toBe(true)
    expect(isCardRemovable(dead, 0, null, NOW)).toBe(false)
    expect(isCardRemovable(card({ updatedAt: ago(11 * 60_000) }), 0, null, NOW)).toBe(true)
    expect(isCardRemovable(card(), 0, live, NOW)).toBe(false)
    expect(isCardRemovable(null, NOW - 120_000, live, NOW)).toBe(true)
    expect(isCardRemovable(null, NOW - 10_000, live, NOW)).toBe(false)
  })
  test('a card from another Claude folder is judged by its heartbeat, not our list', () => {
    const mine = 'C:/Users/me/.claude'
    expect(listFor(card(), mine, live, true)).toBe(live)
    expect(listFor(card({ configDir: 'c:\\users\\ME\\.claude' }), mine, live, true)).toBe(live)
    expect(listFor(card({ configDir: '/home/agent/.claude' }), '/home/me/.claude', live, false)).toBe(null)
    expect(listFor(card({ configDir: '' }), mine, live, true)).toBe(null)
    // Another user's running session: missing from our list, fresh heartbeat, so kept.
    const theirs = card({ sessionId: 'other-user', configDir: '/home/agent/.claude', updatedAt: ago(30_000) })
    const ids = listFor(theirs, '/home/me/.claude', live, false)
    expect(isCardLive(theirs, ids, NOW)).toBe(true)
    expect(isCardRemovable(theirs, 0, ids, NOW)).toBe(false)
  })
})

describe('text', () => {
  test('ages read short', () => {
    expect(age(12_000)).toBe('12s')
    expect(age(3 * 60_000)).toBe('3m')
    expect(age(5 * 3_600_000)).toBe('5h')
    expect(age(3 * 86_400_000)).toBe('3d')
  })
  test('agents that share a name get their id', () => {
    const l = labels([{ sessionId: 'aaaaaa11', name: 'art' }, { sessionId: 'bbbbbb22', name: 'art' }, { sessionId: 'c', name: 'ui' }])
    expect(l.get('aaaaaa11')).toBe('art (aaaaaa)')
    expect(l.get('c')).toBe('ui')
  })
  test('a peer line says status, human, ready, holds and changes', () => {
    const c = card({ ready: 'wip', changedTotal: 2, holds: [{ resource: 'build', since: ago(600_000), how: 'command', command: 'npm run build', files: [], filesTotal: 2 }] })
    expect(peerLine(peer(c), 'art', NOW)).toBe('art · busy · human 2m ago · work in progress · holds build for 10m (npm run build) · 2 changed files')
    expect(peerLine({ sessionId: 'x', name: 'old', status: 'idle', card: null }, 'old', NOW)).toBe('old · idle · no roster card')
  })
  test('the start note stays short and points at the cards and tools', () => {
    const peers = Array.from({ length: 8 }, (_, i) => peer(card({ sessionId: `s${i}`, name: `agent${i}` })))
    const note = renderStartNote({ name: 'me', liveDir: 'C:/p/.claude/live' }, peers, NOW)
    expect(note.split('\n').length <= 10).toBe(true)
    expect(note).toContain('You are "me"')
    expect(note).toContain('C:/p/.claude/live/')
    expect(note).toContain('and 4 more')
    expect(note).toContain('mcp__roster__board')
    expect(renderStartNote({ name: 'me', liveDir: 'd' }, [], NOW)).toContain('No other agents are here now.')
  })
  test('the start note gains one line per configured machine and is unchanged without one', () => {
    const plain = renderStartNote({ name: 'me', liveDir: 'd' }, [], NOW)
    expect(renderStartNote({ name: 'me', liveDir: 'd' }, [], NOW, [])).toBe(plain)
    const withDesk = renderStartNote({ name: 'me', liveDir: 'd' }, [], NOW, [{ desk: 'server-desk', workers: 'srv-', about: 'Ubuntu server' }])
    expect(withDesk.startsWith(plain + '\n')).toBe(true)
    const line = withDesk.slice(plain.length + 1)
    expect(line.includes('\n')).toBe(false)
    expect(line).toContain('Other machine (Ubuntu server)')
    expect(line).toContain('message "server-desk"')
    expect(line).toContain('srv-<task>')
    expect(line).toContain('not reachable yet, list peers with ListAgents and retry')
    expect(line).toContain('closes itself after its report')
    expect(line).toContain('several exchanges')
    expect(line).toContain('whole task is done')
    expect(machineLine({ desk: 'pc-desk', workers: '', about: '' })).toBe('Other machine: for work there, message "pc-desk" (SendMessage). Tell it once the whole task is done, not after each step.')
  })
  test('the board lists everyone, their files, notes and the last runs', () => {
    const me = card({ sessionId: 'me', name: 'me', changed: ['a.ts'], changedTotal: 1 })
    const other = card({ notes: ['renamed X to Y'], changed: Array.from({ length: 10 }, (_, i) => `f${i}.ts`), changedTotal: 12 })
    const text = renderBoard({ card: me, liveDir: 'L' }, [peer(other)], [{
      resource: 'build', by: 'art', sessionId: 'aaaaaaaa-1', how: 'command', startedAt: ago(700_000), endedAt: ago(600_000), ok: true, files: [], filesTotal: 3,
    }], NOW)
    expect(text).toContain('me (you)')
    expect(text).toContain('(+4 more)')
    expect(text).toContain('note: renamed X to Y')
    expect(text).toContain('- build: art, ended 10m ago, ok, 3 changed files in')
  })
})

describe('notices', () => {
  const hold = (resource: string) => ({ resource, since: ago(1000), how: 'manual' as const, files: [], filesTotal: 0 })
  test('says joins, leaves, holds taken and freed, once each', () => {
    const before = snapshot([peer(card({ sessionId: 'a', name: 'art', holds: [hold('build')] })), peer(card({ sessionId: 'b', name: 'ui' }))])
    const after = snapshot([peer(card({ sessionId: 'a', name: 'art', holds: [hold('deploy')] })), peer(card({ sessionId: 'c', name: 'docs' }))])
    expect(diffNotices(before, after)).toEqual([
      'roster: art took deploy.',
      'roster: build is free (art released it).',
      'roster: docs joined.',
      'roster: ui left.',
    ])
    expect(diffNotices(after, after)).toEqual([])
  })
  test('drains at most six lines, deduplicated', () => {
    const q = ['a', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']
    const text = drainNotices(q)
    expect(q.length).toBe(0)
    expect(text?.split('\n').length).toBe(7)
    expect(text).toContain('2 more changes')
    expect(drainNotices([])).toBe(null)
  })
  test('a hold warning names the holder and says what happens next', () => {
    const holder = peer(card({ name: 'art', holds: [{ resource: 'build', since: ago(120_000), how: 'command', command: 'make', files: [], filesTotal: 0 }] }))
    // No going ahead: it waits for roster's note or the holder; a stuck hold is the person's to free.
    expect(holdWarning('build', [holder], NOW, 'pause')).toBe('roster: wait: build is held by art for 2m (make). This command has not run, and runs only once build is free. roster tells you when it is free, and wakes you if your turn is over: run it then. Or ask art (SendMessage) to release it when done. If it does not answer and the hold looks stuck, the person can run `/roster free build`.')
    expect(holdWarning('build', [holder], NOW, 'warn')).toBe('roster: build is held by art for 2m (make). This ran alongside it.')
  })
})

describe('machine', () => {
  const user = (machine: unknown, holds: unknown = {}) => parseConfig(JSON.stringify({ machine, holds }))
  const none = parseConfig(undefined)
  const gpuHold = (over: Partial<Hold> = {}): Hold => ({ resource: 'gpu', since: ago(40 * 60_000), how: 'manual', files: [], filesTotal: 0, ...over })
  const mcard = (over: Partial<MachineCard> = {}): MachineCard => ({
    roster: 1, sessionId: 'c1', configDir: '/h/.claude', name: 'comfy-pc', root: '/p/comfy-studio', updatedAt: ago(5_000), holds: [], waiting: [], ...over,
  })
  const mpeer = (c: MachineCard): MachinePeer => ({ sessionId: c.sessionId, name: c.name, card: c })

  test('reads a list as run patterns and an object as run, start, stop and shared', () => {
    const c = user({ gpu: ['bl.cmd run', 3], ram: { shared: false, start: ['wan'] }, 'bad name!': ['x'], vram: 'no' })
    expect(c.machine).toEqual({ gpu: { run: ['bl.cmd run'], start: [], stop: [] }, ram: { shared: false, run: [], start: ['wan'], stop: [] } })
  })
  test('built-ins: gpu one at a time, ram and cpu shared, with no config at all', () => {
    const m = mergeConfig(none, none).machine
    expect(m.gpu?.shared).toBe(false)
    expect(m.ram?.shared).toBe(true)
    expect(m.cpu?.shared).toBe(true)
  })
  test('the user decides shared; a project adds patterns but cannot change it', () => {
    const m = mergeConfig(user({ gpu: ['bl run'], render: { start: ['farm'] } }), user({ gpu: { shared: true, run: ['qgraphs'] }, render: { shared: true } })).machine
    expect(m.gpu).toEqual({ shared: false, run: ['bl run', 'qgraphs'], start: [], stop: [] })
    expect(m.render?.shared).toBe(false)
    expect(mergeConfig(none, user({ lab: { shared: true } })).machine.lab?.shared).toBe(true)
  })
  test('a holds entry named like a machine resource stays a machine resource', () => {
    const c = mergeConfig(none, user({}, { gpu: ['render.sh'], build: ['make'] }))
    expect(c.holds).toEqual({ build: ['make'] })
    expect(c.machine.gpu?.run).toEqual(['render.sh'])
  })
  test('a stop pattern wins over a start, a start over a run, all ignoring case', () => {
    const c = mergeConfig(user({ gpu: { run: ['main.py'], start: ['main.py --port'], stop: ['stop-process'] } }), none)
    expect(matchMachine('python MAIN.PY --port 8199', c)).toEqual({ take: [{ resource: 'gpu', pattern: 'main.py --port', how: 'started' }], stop: [] })
    expect(matchMachine('python main.py --cpu', c).take[0]?.how).toBe('command')
    expect(matchMachine('Get-NetTCPConnection | Stop-Process', c)).toEqual({ take: [], stop: ['gpu'] })
    expect(matchMachine('git status', c)).toEqual({ take: [], stop: [] })
  })
  test('durations read as people write them', () => {
    expect(parseDuration('3h')).toBe(3 * 3_600_000)
    expect(parseDuration('1h30m')).toBe(90 * 60_000)
    expect(parseDuration('90s')).toBe(90_000)
    expect(parseDuration(' 20 m ')).toBe(20 * 60_000)
    expect(parseDuration('45')).toBe(45 * 60_000)
    expect(parseDuration(10)).toBe(10 * 60_000)
    for (const bad of ['soon', '3x', '', '0m', -5, undefined, '1h soon']) expect(parseDuration(bad)).toBe(null)
  })
  test('an estimate is the longest of the last five good runs of the same pattern', () => {
    const run = (secs: number, pattern = 'bl run', ok: boolean | null = true): MachineRun => ({
      resource: 'gpu', pattern, by: 'x', root: '/p', ok, startedAt: ago(1_000_000), endedAt: ago(1_000_000 - secs * 1000),
    })
    expect(estimate([run(900), run(10), run(95), run(90), run(100), run(30), run(2000, 'bl run', false), run(9000, 'other')], 'bl run')).toBe(100_000)
    // A quick command sharing the pattern does not shorten a long job's estimate.
    expect(estimate([run(46), run(1)], 'bl run')).toBe(46_000)
    expect(estimate([run(60)], 'other run')).toBe(null)
    expect(estimate([run(60)], undefined)).toBe(null)
  })
  test('possibly stale: a quarter past its estimate (five minutes at least), or an hour with none', () => {
    expect(isPossiblyStale(gpuHold({ since: ago(4 * 60_000), expectMs: 95_000 }), NOW)).toBe(false)
    expect(isPossiblyStale(gpuHold({ since: ago(7 * 60_000), expectMs: 95_000 }), NOW)).toBe(true)
    expect(isPossiblyStale(gpuHold({ since: ago(3.5 * 3_600_000), expectMs: 3 * 3_600_000 }), NOW)).toBe(false)
    expect(isPossiblyStale(gpuHold({ since: ago(3.9 * 3_600_000), expectMs: 3 * 3_600_000 }), NOW)).toBe(true)
    expect(isPossiblyStale(gpuHold({ since: ago(59 * 60_000) }), NOW)).toBe(false)
    expect(isPossiblyStale(gpuHold({ since: ago(61 * 60_000) }), NOW)).toBe(true)
  })
  test('the block says who, how long, and what to do next', () => {
    const holder = (hold: Hold) => [{ sessionId: 'c1', name: 'comfy-pc', root: '/p/comfy-studio', hold }]
    const soon = machineBlock('gpu', holder(gpuHold({ since: ago(60_000), expectMs: 3 * 60_000 })), NOW)
    expect(soon).toContain('gpu held by comfy-pc in comfy-studio for 1m, expects ~3m.')
    expect(soon).toContain('call mcp__roster__wait with resource "gpu" to wait here')
    expect(machineBlock('gpu', holder(gpuHold({ expectMs: 3 * 3_600_000 })), NOW)).toContain('To wait here, call mcp__roster__wait (up to 60m); or do other work.')
    expect(machineBlock('gpu', holder(gpuHold({ since: ago(4 * 60_000), expectMs: 3 * 60_000 })), NOW)).toContain('It is due to be free about now')
    const stale = machineBlock('gpu', holder(gpuHold({ since: ago(2 * 3_600_000) })), NOW)
    expect(stale).toContain('possibly stale')
    expect(stale).toContain('Ask comfy-pc (SendMessage) whether it still needs gpu. If it does not answer, the person can run `/roster free gpu`.')
  })
  test('first in line: the earliest wait, until it has seen the resource free for three minutes', () => {
    const early = mpeer(mcard({ sessionId: 'a', name: 'early', waiting: [{ resource: 'gpu', since: ago(300_000) }] }))
    const late = mpeer(mcard({ sessionId: 'b', name: 'late', waiting: [{ resource: 'gpu', since: ago(100_000) }] }))
    expect(aheadInLine([late, early], 'gpu', undefined, NOW)?.name).toBe('early')
    expect(aheadInLine([late], 'gpu', { resource: 'gpu', since: ago(200_000) }, NOW)).toBe(null)
    const lapsed = mpeer(mcard({ waiting: [{ resource: 'gpu', since: ago(600_000), freeSeenAt: ago(4 * 60_000) }] }))
    expect(aheadInLine([lapsed], 'gpu', undefined, NOW)).toBe(null)
    expect(aheadInLine([early], 'ram', undefined, NOW)).toBe(null)
  })
  test('a hold the person freed no longer stands; one taken after does', () => {
    const c = mcard({ holds: [gpuHold({ since: ago(600_000) }), gpuHold({ resource: 'ram', since: ago(600_000) })] })
    expect(standingHolds(c, { gpu: ago(60_000) }).map(h => h.resource)).toEqual(['ram'])
    expect(standingHolds(mcard({ holds: [gpuHold({ since: ago(10_000) })] }), { gpu: ago(60_000) }).length).toBe(1)
  })
  test('the start note costs nothing while nothing on the machine is held or awaited, patterns or not', () => {
    const configured = mergeConfig(user({ gpu: ['bl run'] }), none)
    expect(renderMachineNote(configured, [], { holds: [], waiting: [] }, {}, NOW)).toEqual([])
    const lines = renderMachineNote(configured, [mpeer(mcard({ holds: [gpuHold({ expectMs: 3 * 3_600_000 })] }))], { holds: [], waiting: [] }, {}, NOW)
    expect(lines[0]).toBe('This machine, across all folders (gpu one at a time; commands that use them hold them on their own):')
    expect(lines[1]).toBe('- gpu held by comfy-pc in comfy-studio for 40m, expects ~3h')
  })
  test('a wake message tells the first in line it has three minutes', () => {
    expect(wakeText('gpu', 'comfy-pc', 'released')).toBe('roster: gpu is free now (comfy-pc released it). You are first in line: if you have not run your command yet, run it within 3m, or the next in line gets it.')
    expect(wakeText('gpu', 'FC-main', 'passed')).toContain('(FC-main let its turn pass)')
    expect(wakeText('gpu', 'old', 'ended')).toContain("(old's session ended)")
  })
  test('a claim stands while its owner lives; it can be taken over once the owner is gone or the person freed it', () => {
    const lock = { sessionId: 'c1', name: 'comfy-pc', since: ago(10 * 60_000) }
    const sign = (over: Partial<ClaimSigns> = {}): ClaimSigns => ({ liveIds: new Set(['other']), freshCards: new Set(), freedAt: undefined, now: NOW, pidAlive: null, earlierLook: null, ...over })
    const twoLooks = { earlierLook: { mtimeMs: 0, at: NOW - 50_000 } }
    expect(isLockStale(lock, 0, sign({ liveIds: new Set(['c1']), ...twoLooks }))).toBe(false)
    expect(isLockStale(lock, 0, sign(twoLooks))).toBe(true)
    // One look is not enough, nor two looks less than 45 s apart, nor a file refreshed between them.
    expect(isLockStale(lock, 0, sign())).toBe(false)
    expect(isLockStale(lock, 0, sign({ earlierLook: { mtimeMs: 0, at: NOW - 10_000 } }))).toBe(false)
    expect(isLockStale(lock, 5, sign(twoLooks))).toBe(false)
    // A first look from before a sleep, over 2 minutes ago, does not count.
    expect(isLockStale(lock, 0, sign({ earlierLook: { mtimeMs: 0, at: NOW - 150_000 } }))).toBe(false)
    // A claim made a moment ago stands even before its owner shows anywhere.
    expect(isLockStale({ ...lock, since: ago(10_000) }, 0, sign(twoLooks))).toBe(false)
    // A fresh machine card keeps it, even when the session list misses its owner.
    expect(isLockStale(lock, 0, sign({ freshCards: new Set(['c1']), ...twoLooks }))).toBe(false)
    expect(isLockStale(lock, 0, sign({ liveIds: null, freshCards: new Set(['c1']), ...twoLooks }))).toBe(false)
    // Its process on this host decides at once, either way, whatever the file's age.
    expect(isLockStale(lock, 0, sign({ pidAlive: true, ...twoLooks }))).toBe(false)
    expect(isLockStale(lock, 0, sign({ liveIds: new Set(['c1']), pidAlive: false }))).toBe(true)
    expect(isLockStale(lock, 0, sign({ liveIds: new Set(['c1']), freedAt: ago(60_000) }))).toBe(true)
    expect(isLockStale(null, NOW - 120_000, sign())).toBe(true)
    expect(isLockStale(null, NOW - 10_000, sign())).toBe(false)
  })

  test('a machine card parses and fills what is missing', () => {
    expect(parseMachineCard(JSON.stringify({ sessionId: 's', name: 'n', holds: [{ resource: 'gpu' }], waiting: [{ resource: 'gpu', since: ago(1) }] }))?.holds).toEqual([])
    expect(parseMachineCard('{}')).toBe(null)
  })
})
