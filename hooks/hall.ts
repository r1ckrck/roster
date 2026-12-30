// hall: the shared directory and messages on homelab. The calls; register.ts decides when.
import type { EngineInterface } from 'claude-code'
import {
  END_TIMEOUT_MS, HALL_API, SYNC_TIMEOUT_MS, applySync, errorText, parseClient, renderCards, renderThread, routeOf, sendInput, sendText, unknownReply,
} from './hall-core.ts'
import { age } from './core.ts'
import type { HallClient, Route, View } from './hall-core.ts'
import type { Card, Health, Message, SendResponse, SyncResponse } from './hall-types.ts'

type $ = EngineInterface

export type Hall = {
  client: HallClient
  cursor: string | null
  view: View
  /** Returned by hall and not yet shown to the agent, oldest first. */
  inbox: Message[]
  /** Where an answer goes, by the id of each message this session was handed, read or sent. */
  routes: Map<string, Route>
  /** Ids shown to the agent: acked at the next sync, and never shown twice. */
  shown: Set<string>
  ack: string[]
  /** Session ids this session synced under; an earlier one (before a /clear) is ended once the new one syncs. */
  synced: Set<string>
  ended: Set<string>
  /** This session's address and person, from its own card in a sync's answer. */
  address: string | null
  person: string | null
  /** The sync under way, which a send waits for rather than racing. */
  inflight: Promise<boolean> | null
  /** Why the last sync failed, as the agent reads it; null after a success. */
  lastError: string | null
  /** The first and the last failed sync since the last success, and whether the person was told. */
  downSince: number | null
  lastDownAt: number | null
  isPersonTold: boolean
  /** The last failure, for /roster: one the person was told of is replaced only by another such. */
  trouble: { since: number; at: number; cause: string; isTold: boolean } | null
  /** The api /v1/health reported at start, null until it answers. */
  api: string | null
}

/** hall for this session, or null: without a client file and a token for this harness, roster never calls it. */
export async function openHall($: $, home: string): Promise<Hall | null> {
  const path = (await $.env.get('HALL_CLIENT')) ?? `${home}/.config/hall/client.json`
  const client = parseClient(await $.fs.read(path).catch(() => undefined))
  if (!client) return null
  return { client, cursor: null, view: new Map(), routes: new Map(), inbox: [], shown: new Set(), ack: [], synced: new Set(), ended: new Set(), address: null, person: null, inflight: null, lastError: null, downSince: null, lastDownAt: null, isPersonTold: false, trouble: null, api: null }
}

/** The technical detail behind a plain line: the debug log alone, never the screen. */
function detail($: $, text: string): void {
  $.ui.log(text, { to: 'debug' })
}

async function call<T>($: $, h: Hall, method: string, path: string, body: unknown, timeoutMs: number): Promise<{ status: number; data: T | null }> {
  const r = await $.http.fetch(`${h.client.url}${path}`, {
    method,
    headers: { Authorization: `Bearer ${h.client.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    timeoutMs,
  })
  let data: T | null = null
  try { data = JSON.parse(r.text) as T } catch { data = null }
  return { status: r.status, data }
}

/** Says in the debug log when hall serves another api than the copied types. */
export async function checkApi($: $, h: Hall): Promise<void> {
  try {
    const { data } = await call<Health>($, h, 'GET', '/v1/health', undefined, SYNC_TIMEOUT_MS)
    h.api = data?.api ?? null
    if (data?.api && data.api !== HALL_API) detail($, `hall serves api ${data.api}; roster was built for ${HALL_API}`)
  } catch { /* the next sync says whether hall is there */ }
}

/** How long syncs must keep failing before the person is told. Measured: dropouts that heal by themselves last up to 6 minutes. */
export const OUTAGE_TELL_MS = 600_000

const MESSAGES_DOWN = "Messages to and from your other devices and Pi agents aren't getting through. A line here will say when they do."
const MESSAGES_REFUSED = "Messages to and from your other devices and Pi agents aren't getting through: hall doesn't accept this device's key, so it needs a new one."
const MESSAGES_BACK = 'Messages to and from your other devices and Pi agents are getting through again.'

/** A sync that failed: the detail goes to the debug log, and the person hears of it once, after OUTAGE_TELL_MS without a success. */
async function failed($: $, h: Hall, why: string, cause: string, isKeyRefused = false): Promise<false> {
  h.lastError = why
  detail($, `hall sync failed: ${cause}`)
  const now = await $.clock.now()
  // Failures further apart than three ticks (a machine that slept between them) start a new outage.
  if (h.lastDownAt !== null && now - h.lastDownAt > 90_000) h.downSince = null
  h.lastDownAt = now
  h.downSince ??= now
  if (!h.isPersonTold && now - h.downSince >= OUTAGE_TELL_MS) {
    $.ui.log(isKeyRefused ? MESSAGES_REFUSED : MESSAGES_DOWN)
    h.isPersonTold = true
  }
  if (h.isPersonTold || !h.trouble?.isTold) h.trouble = { since: h.downSince, at: now, cause, isTold: h.isPersonTold }
  return false
}

/** One line for /roster on when messages last failed and why; null while nothing failed. */
export function troubleLine(h: Hall, now: number): string | null {
  const t = h.trouble
  if (!t) return null
  const isNow = h.lastError !== null && t.at === h.lastDownAt
  const what = isNow ? `haven't been getting through for ${age(now - t.since)}` : `last stopped getting through ${age(now - t.at)} ago, for ${age(t.at - t.since)}`
  return `Messages to and from your other devices and Pi agents ${what}. Detail: ${new Date(t.at).toISOString()}, ${t.cause}`
}

/** The tick's one call: this card and the acks in; changed cards and this session's messages out. False when it failed. */
export function sync($: $, h: Hall, card: Card): Promise<boolean> {
  h.inflight ??= syncNow($, h, card).finally(() => { h.inflight = null })
  return h.inflight
}

async function syncNow($: $, h: Hall, card: Card): Promise<boolean> {
  const ack = h.ack.slice()
  try {
    const { status, data } = await call<SyncResponse & { error?: string; message?: string }>(
      $, h, 'POST', '/v1/sync', { card, cursor: h.cursor, ack }, SYNC_TIMEOUT_MS,
    )
    if (status !== 200 || !data?.cursor) {
      const why = `${status}${data?.error ? ` ${data.error}` : ''}${data?.message ? `: ${data.message}` : ''}`
      return failed($, h, `hall refused (${why})`, why, status === 401)
    }
    h.ack = h.ack.filter(id => !ack.includes(id))
    h.cursor = data.cursor
    h.view = applySync(h.view, data)
    const own = h.view.get(card.sessionId)
    h.address = own?.address ?? h.address
    h.person = own?.person ?? h.person
    for (const m of data.messages) {
      h.routes.set(m.id, routeOf(m, id => h.synced.has(id)))
      // Shown already, yet back: hall missed the ack (sent under an id before a /clear). Ack it again.
      if (h.shown.has(m.id)) { if (!h.ack.includes(m.id)) h.ack.push(m.id) }
      else if (!h.inbox.some(x => x.id === m.id)) h.inbox.push(m)
    }
    h.synced.add(card.sessionId)
    h.lastError = null
    if (h.isPersonTold) $.ui.log(MESSAGES_BACK)
    h.downSince = null
    h.lastDownAt = null
    h.isPersonTold = false
    return true
  } catch (err) {
    return failed($, h, 'hall did not answer', String(err))
  }
}

/** Marks messages as shown to the agent: they are acked at the next sync. */
export function markShown(h: Hall, ms: readonly Message[]): void {
  for (const m of ms) {
    h.shown.add(m.id)
    h.ack.push(m.id)
  }
}

/** Puts messages back for the next chance, when what carried them never reached the agent. */
export function unshow(h: Hall, ms: readonly Message[]): void {
  const ids = new Set(ms.map(m => m.id))
  for (const id of ids) h.shown.delete(id)
  h.ack = h.ack.filter(id => !ids.has(id))
  h.inbox.unshift(...ms.filter(m => !h.inbox.some(x => x.id === m.id)))
}

/** Ends a session at hall; best effort, since a session that stops syncing drops out after 120 s anyway. */
export async function endSession($: $, h: Hall, sessionId: string, timeoutMs = END_TIMEOUT_MS): Promise<void> {
  if (h.ended.has(sessionId)) return
  h.ended.add(sessionId)
  await call($, h, 'POST', '/v1/end', { sessionId }, timeoutMs).catch(() => {})
}

/** hall api 9982b474bb57 (0.1) ignores the mirror flag and would deliver the copy; every later api takes it. */
const takesMirrors = (api: string | null) => api !== null && api !== '9982b474bb57'

export async function send($: $, h: Hall, from: string, input: Record<string, unknown>, newId: string, card: Card): Promise<string> {
  // Not handed to this session (a /clear or a restart since): hall still knows who sent it.
  const unknown = unknownReply(input, h.routes)
  if (unknown) {
    try {
      const { status, data } = await call<Message>($, h, 'GET', `/v1/messages/${encodeURIComponent(unknown)}`, undefined, SYNC_TIMEOUT_MS)
      if (status === 200 && data) h.routes.set(unknown, routeOf(data, id => id === from || h.synced.has(id)))
    } catch (err) {
      detail($, `hall lookup failed: ${String(err)}`)
      return 'hall: nothing was sent: hall did not answer.'
    }
  }
  const req = sendInput(input, h.routes)
  if (typeof req === 'string') return req
  // An older hall ignores the flag and delivers the copy: a mirror goes only to the api it was built for.
  // Checked again while it is unknown or old: hall may have been upgraded since.
  if (req.mirror && !takesMirrors(h.api)) await checkApi($, h)
  if (req.mirror && !takesMirrors(h.api)) return `hall: nothing was sent: this hall (api ${h.api ?? 'unknown'}) does not take mirrors yet, and would deliver it.`
  if (!h.synced.has(from) && !(await sync($, h, card))) return `hall: nothing was sent: ${h.lastError ?? 'hall did not answer'}.`
  // The same id twice: a send that timed out after hall stored it is not sent again.
  for (let attempt = 0; ; attempt++) {
    try {
      const { status, data } = await call<SendResponse & { error?: string; message?: string }>(
        $, h, 'POST', '/v1/messages', { id: newId, from, ...req }, SYNC_TIMEOUT_MS,
      )
      if (status !== 200 || !data) return errorText(status, data)
      // A later message to the same place (replyTo its id) joins its thread.
      h.routes.set(data.id, { thread: req.thread ?? data.id, to: data.to, toSession: data.toSession })
      return sendText(data)
    } catch (err) {
      detail($, `hall send failed: ${String(err)}`)
      if (attempt) return 'hall: did not answer twice; the message may or may not have arrived.'
    }
  }
}

export async function list($: $, h: Hall, input: Record<string, unknown>, mine: string, now: number): Promise<string> {
  const q = new URLSearchParams()
  for (const k of ['scope', 'project', 'device']) if (typeof input[k] === 'string' && input[k]) q.set(k, input[k] as string)
  if (input.online === false) q.set('online', 'false')
  try {
    const { status, data } = await call<{ cards: Card[] }>($, h, 'GET', `/v1/cards${q.toString() ? `?${q}` : ''}`, undefined, SYNC_TIMEOUT_MS)
    if (status !== 200 || !data) return errorText(status, data as never)
    return renderCards(data.cards, now, mine)
  } catch (err) {
    detail($, `hall call failed: ${String(err)}`)
    return 'hall: not reachable right now.'
  }
}

export async function thread($: $, h: Hall, input: Record<string, unknown>): Promise<string> {
  const id = typeof input.thread === 'string' ? input.thread.trim() : ''
  if (!id) return 'hall: give the id of a message in the thread.'
  try {
    const { status, data } = await call<{ messages: Message[] }>($, h, 'GET', `/v1/threads/${encodeURIComponent(h.routes.get(id)?.thread ?? id)}`, undefined, SYNC_TIMEOUT_MS)
    if (status !== 200 || !data) return errorText(status, data as never)
    // A reply to any message read here reaches its sender, in its thread.
    for (const m of data.messages) h.routes.set(m.id, routeOf(m, x => h.synced.has(x)))
    return renderThread(data.messages)
  } catch (err) {
    detail($, `hall call failed: ${String(err)}`)
    return 'hall: not reachable right now.'
  }
}
