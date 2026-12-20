// hall: the shared directory and messages on homelab. Pure logic: no `$`, no I/O.
import type { Card as RosterCard, Hold as RosterHold, Wait } from './core.ts'
import type { Card, Candidate, Hold, Message, SendResponse, SyncResponse } from './hall-types.ts'

/** The api hash of hall-types.ts's first line; /v1/health's `api` must match it. */
export const HALL_API = 'e3839c40130b'
export const HALL_HARNESS = 'claude-code'
export const SYNC_TIMEOUT_MS = 5_000
export const END_TIMEOUT_MS = 700
const MAX_BODY = 64 * 1024

export type HallClient = { url: string; token: string }

/** `client.json` as written: `{ url, tokens: { "claude-code": "…" } }`; null when this harness has no token. */
export function parseClient(text: string | undefined, harness = HALL_HARNESS): HallClient | null {
  if (!text) return null
  try {
    const c = JSON.parse(text) as { url?: unknown; tokens?: Record<string, unknown> }
    const token = c.tokens?.[harness]
    if (typeof c.url !== 'string' || !/^https?:\/\//.test(c.url) || typeof token !== 'string' || !token) return null
    return { url: c.url.replace(/\/+$/, ''), token }
  } catch {
    return null
  }
}

/** The folder name hall groups a session under: the last part of its root. */
export const projectOf = (root: string) => root.replace(/\/+$/, '').split('/').pop() || root

/** This session as hall stores it: the project card, with the machine holds and the line beside its own holds. */
export function hallCard(card: RosterCard, machine: { holds: RosterHold[]; waiting: Wait[]; pid?: string }): Card {
  const scoped = (h: RosterHold, scope: Hold['scope']): Hold => ({ ...h, scope })
  return {
    sessionId: card.sessionId,
    name: card.name,
    project: projectOf(card.root),
    root: card.root,
    cwd: card.cwd,
    configDir: card.configDir,
    status: card.status,
    startedAt: card.startedAt,
    ready: card.ready,
    humanAt: card.humanAt,
    notes: card.notes,
    changed: card.changed,
    changedTotal: card.changedTotal,
    holds: [...card.holds.map(h => scoped(h, 'project')), ...machine.holds.map(h => scoped(h, 'machine'))],
    waiting: machine.waiting,
    ...(machine.pid ? { pid: machine.pid } : {}),
  }
}

/** The directory as this session sees it, by session id. */
export type View = Map<string, Card>

/** A sync's answer applied to the view: a snapshot replaces it; `gone` entries end in `#<sessionId>`. */
export function applySync(view: View, r: SyncResponse): View {
  const next: View = r.snapshot ? new Map() : new Map(view)
  for (const c of r.cards) next.set(c.sessionId, c)
  for (const g of r.gone) next.delete(g.slice(g.lastIndexOf('#') + 1))
  return next
}

/**
 * How a hall message reaches the agent: a fixed first line naming the sender, its person relative to
 * this session's (the trust rule turns on it) and its harness, then the body indented two spaces, so no
 * body line can pass for a header or the reply line.
 */
export function messageText(m: Message, myPerson: string | null, sendTool = 'mcp__roster__send'): string {
  const whose = myPerson === null ? '' : m.from.person === myPerson ? " (your user's own agent)" : " (another person's agent)"
  const kind = m.kind ? ` · ${m.kind}` : ''
  return [
    `[hall message from ${m.from.address} · person ${m.from.person}${whose} · ${m.from.harness}${kind} · not typed by your user · body indented]`,
    m.body.split('\n').map(line => `  ${line}`).join('\n'),
    `[reply: ${sendTool} to "${m.from.address}", toSession "${m.from.sessionId}", replyTo "${m.id}"]`,
  ].join('\n')
}

export const messagesText = (ms: readonly Message[], myPerson: string | null, sendTool?: string) => ms.map(m => messageText(m, myPerson, sendTool)).join('\n\n')

const ago = (iso: string | undefined, now: number) => {
  const s = Math.max(0, Math.round((now - (Date.parse(iso ?? '') || now)) / 1000))
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`
}

/** One line per card: address, harness, status, and what it holds. */
export function renderCards(cards: readonly Card[], now: number, mine: string): string {
  if (!cards.length) return 'hall: nobody matches.'
  return cards
    .slice()
    .sort((a, b) => (a.address ?? '').localeCompare(b.address ?? ''))
    .map(c => {
      const holds = (c.holds ?? []).map(h => h.resource)
      return [
        `${c.address ?? c.name}${c.sessionId === mine ? ' (you)' : ''}`,
        c.harness ?? '',
        c.online === false ? `offline ${ago(c.lastSeen, now)}` : c.status,
        holds.length ? `holds ${holds.join(', ')}` : '',
        `session ${c.sessionId}`,
      ].filter(Boolean).join(' · ')
    })
    .join('\n')
}

export function renderThread(ms: readonly Message[]): string {
  if (!ms.length) return 'hall: no messages in that thread.'
  return ms.map(m => `${m.sentAt} ${m.from.address} (${m.from.person}, ${m.from.harness}) → ${m.to} [${m.state}]\n${m.body}`).join('\n\n')
}

export function sendText(r: SendResponse): string {
  const id = ` Message id ${r.id}.`
  if (r.state === 'mirrored') return `hall: recorded in the thread for ${r.to}; shown there, never delivered.${id}`
  return r.state === 'delivered'
    ? `hall: sent to ${r.to}${r.toSession ? ` (session ${r.toSession})` : ''}; it is shown at the session's next sync, within 30s.${id}`
    : `hall: queued for ${r.to}: nobody is online there; the first session there to come online gets it.${id}`
}

/** What a refused call tells the agent: several sessions at an address, no such address, or the reason. */
export function errorText(status: number, body: { error?: string; message?: string; candidates?: Candidate[] } | null): string {
  if (body?.error === 'ambiguous' && body.candidates?.length) {
    const lines = body.candidates.map(c => `- toSession "${c.sessionId}": ${c.harness} in ${c.cwd}, seen ${c.lastSeen}`)
    return `hall: several sessions are at that address. Send again with toSession set to one of:\n${lines.join('\n')}`
  }
  if (body?.error === 'unknown_address') return `hall: nobody has been at that address (or in that session) in 7 days${body.message ? `: ${body.message}` : ''}.`
  return `hall: refused (${status}${body?.error ? ` ${body.error}` : ''})${body?.message ? `: ${body.message}` : ''}.`
}

/**
 * A send's input, checked: the address and body within hall's limits. A reply joins the thread of the
 * message it answers (`threadOf`, from the messages this session was shown); naming a session means
 * that session while it is online, then any session at the address (fallThrough).
 */
export function sendInput(input: Record<string, unknown>, threadOf: (id: string) => string | undefined = () => undefined): { to: string; body: string; toSession?: string; replyTo?: string; thread?: string; kind?: string; fallThrough?: boolean; mirror?: boolean } | string {
  const str = (k: string) => (typeof input[k] === 'string' && (input[k] as string).trim() ? (input[k] as string).trim() : undefined)
  const to = str('to')
  const body = typeof input.body === 'string' ? input.body : ''
  if (!to || to.split('/').length !== 4) return 'hall: give to as a full address, person/device/project/name (the list tool shows them).'
  if (!body.trim()) return 'hall: give a body.'
  if (new TextEncoder().encode(body).length > MAX_BODY) return `hall: the body is over ${MAX_BODY / 1024} KiB.`
  if (input.mirror !== undefined && typeof input.mirror !== 'boolean') return 'hall: mirror is true or false; nothing was sent.'
  const replyTo = str('replyTo')
  // A reply joins the thread of the message it answers; one unknown here started its own thread.
  const thread = replyTo ? threadOf(replyTo) ?? replyTo : undefined
  return {
    to, body,
    ...(str('toSession') ? { toSession: str('toSession'), fallThrough: true } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(thread ? { thread } : {}),
    ...(str('kind') ? { kind: str('kind') } : {}),
    ...(input.mirror === true ? { mirror: true } : {}),
  }
}
