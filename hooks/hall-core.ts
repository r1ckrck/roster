// hall: the shared directory and messages on homelab. Pure logic: no `$`, no I/O.
import type { Card as RosterCard, Hold as RosterHold, Wait } from './core.ts'
import type { Card, Candidate, Hold, Message, PollResponse, SendResponse, SyncResponse } from './hall-types.ts'

/** The api hash of hall-types.ts's first line; /v1/health's `api` must match it. */
export const HALL_API = 'd004bfdb7c97'
export const HALL_HARNESS = 'claude-code'
export const SYNC_TIMEOUT_MS = 5_000
/** How long hall is asked to hold a poll open, its own maximum, and how long to wait for that answer. */
export const HOLD_S = 45
export const HOLD_TIMEOUT_MS = 55_000
/** Two looks at the clock further apart than this, from a 30 s timer: the machine slept between them. */
export const SLEPT_MS = 90_000
export const END_TIMEOUT_MS = 700
const MAX_BODY = 64 * 1024

export type HallClient = { url: string; token: string }

/** The names axon's token has in `client.json`, and its harness in a message or a card. */
export const AXON_HARNESSES = ['axon', 'pi'] as const

/**
 * `client.json` as written: `{ url, tokens: { "claude-code": "…" } }`; null when this harness has no token.
 * With several names for it, the first that has a token counts.
 */
export function parseClient(text: string | undefined, harnesses: readonly string[] = [HALL_HARNESS]): HallClient | null {
  if (!text) return null
  try {
    const c = JSON.parse(text) as { url?: unknown; tokens?: Record<string, unknown> }
    const token = harnesses.map(h => c.tokens?.[h]).find(t => typeof t === 'string' && t !== '')
    if (typeof c.url !== 'string' || !/^https?:\/\//.test(c.url) || typeof token !== 'string') return null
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

/** The wait before asking hall again after `failures` failures in a row: 1 s, doubling to 30 s. */
export const retryMs = (failures: number) => Math.min(30_000, 1_000 * 2 ** (failures - 1))

/** A hall from before /v1/poll: its sync's answer, read as a poll's. */
export function fromSync(r: SyncResponse, sessionId: string): PollResponse {
  const own = r.cards.find(c => c.sessionId === sessionId)
  return { address: own?.address ?? '', person: own?.person ?? '', now: r.now, messages: r.messages }
}

/**
 * How a hall message reaches the agent: a fixed first line naming the sender and its machine, whether it is
 * an axon agent, and its person only when that is not this session's (the trust rule turns on it: hall
 * stamps both from the sender's token), then the body indented two spaces, so no body line can pass for a header or the reply line.
 * The reply line names this client's send tool and the message: the tool knows who sent it (`Route`).
 */
export function messageText(m: Message, myPerson: string | null, sendTool: string): string {
  const name = m.from.address.slice(m.from.address.lastIndexOf('/') + 1)
  const whose = m.from.person === myPerson ? '' : ` · ${m.from.person}'s agent`
  const axon = (AXON_HARNESSES as readonly string[]).includes(m.from.harness) ? ' · axon' : ''
  const kind = m.kind ? ` · ${m.kind}` : ''
  return [
    `[message from ${name} on ${m.from.device}${whose}${axon}${kind}]`,
    m.body.split('\n').map(line => `  ${line}`).join('\n'),
    `[to reply: ${sendTool}, replyTo ${m.id}]`,
  ].join('\n')
}

export const messagesText = (ms: readonly Message[], myPerson: string | null, sendTool: string) =>
  ms.map(m => messageText(m, myPerson, sendTool)).join('\n\n')

/** Where an answer to a message goes: its thread, and the other side's address and session. */
export type Route = { thread: string; to: string; toSession: string | null }

/** An answer goes to the sender; one to a message this session sent goes where that went. */
export function routeOf(m: Message, isMine: (sessionId: string) => boolean): Route {
  return isMine(m.from.sessionId)
    ? { thread: m.thread, to: m.to, toSession: m.toSession }
    : { thread: m.thread, to: m.from.address, toSession: m.from.sessionId }
}

/** The message id whose route a send needs from hall: a reply that names no address, to a message not known here. */
export function unknownReply(input: Record<string, unknown>, routes: ReadonlyMap<string, Route>): string | null {
  const id = typeof input.replyTo === 'string' ? input.replyTo.trim() : ''
  const hasAddress = typeof input.to === 'string' && input.to.trim() !== ''
  return id && !hasAddress && !routes.has(id) ? id : null
}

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
  // baton reads the id at the end of a mirror's result.
  if (r.state === 'mirrored') return `hall: recorded in the thread for ${r.to}; shown there, never delivered. Message id ${r.id}.`
  const [, device, ...rest] = r.to.split('/')
  const who = `${rest.at(-1)} on ${device}`
  return r.state === 'delivered' ? `Sent to ${who}.` : `${who} is offline and gets the message once back online.`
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
 * message it answers, and goes to that message's `Route` unless the input names an address; naming a
 * session means that session while it is online, then any session at the address (fallThrough).
 */
export function sendInput(input: Record<string, unknown>, routes: ReadonlyMap<string, Route> = new Map()): { to: string; body: string; toSession?: string; replyTo?: string; thread?: string; kind?: string; fallThrough?: boolean; mirror?: boolean } | string {
  const str = (k: string) => (typeof input[k] === 'string' && (input[k] as string).trim() ? (input[k] as string).trim() : undefined)
  const replyTo = str('replyTo')
  const route = replyTo ? routes.get(replyTo) : undefined
  const to = str('to') ?? route?.to
  const toSession = str('toSession') ?? (str('to') ? undefined : route?.toSession ?? undefined)
  const body = typeof input.body === 'string' ? input.body : ''
  if (!to && replyTo) return `hall: nothing was sent: message ${replyTo} is not known. Give to as well, the full address (the list tool shows them).`
  if (!to || to.split('/').length !== 4) return 'hall: give to as a full address, person/device/project/name (the list tool shows them).'
  if (!body.trim()) return 'hall: give a body.'
  if (new TextEncoder().encode(body).length > MAX_BODY) return `hall: the body is over ${MAX_BODY / 1024} KiB.`
  if (input.mirror !== undefined && typeof input.mirror !== 'boolean') return 'hall: mirror is true or false; nothing was sent.'
  // A reply joins the thread of the message it answers; one unknown here started its own thread.
  const thread = replyTo ? route?.thread ?? replyTo : undefined
  return {
    to, body,
    ...(toSession ? { toSession, fallThrough: true } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(thread ? { thread } : {}),
    ...(str('kind') ? { kind: str('kind') } : {}),
    ...(input.mirror === true ? { mirror: true } : {}),
  }
}
