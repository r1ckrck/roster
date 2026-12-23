// hall: the shared directory and messages on homelab. The calls; register.ts decides when.
import type { EngineInterface } from 'claude-code'
import {
  END_TIMEOUT_MS, HALL_API, SYNC_TIMEOUT_MS, applySync, errorText, parseClient, renderCards, renderThread, sendInput, sendText,
} from './hall-core.ts'
import type { HallClient, View } from './hall-core.ts'
import type { Card, Health, Message, SendResponse, SyncResponse } from './hall-types.ts'

type $ = EngineInterface

export type Hall = {
  client: HallClient
  cursor: string | null
  view: View
  /** Returned by hall and not yet shown to the agent, oldest first. */
  inbox: Message[]
  /** The thread of each message this session was handed, so a reply joins it. */
  threads: Map<string, string>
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
  /** Why the last call failed, as the agent and the log read it; null after a success. */
  lastError: string | null
  /** The first failed sync since the last success that hall did not answer, and whether that outage was logged. */
  downSince: number | null
  downLogged: boolean
  /** The last failed sync hall did not answer, and the last refusal logged (a 401, a 403). */
  lastDownAt: number | null
  lastRefusal: string | null
  /** The api /v1/health reported at start, null until it answers. */
  api: string | null
}

/** hall for this session, or null: without a client file and a token for this harness, roster never calls it. */
export async function openHall($: $, home: string): Promise<Hall | null> {
  const path = (await $.env.get('HALL_CLIENT')) ?? `${home}/.config/hall/client.json`
  const client = parseClient(await $.fs.read(path).catch(() => undefined))
  if (!client) return null
  return { client, cursor: null, view: new Map(), threads: new Map(), inbox: [], shown: new Set(), ack: [], synced: new Set(), ended: new Set(), address: null, person: null, inflight: null, lastError: null, downSince: null, downLogged: false, lastDownAt: null, lastRefusal: null, api: null }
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
    if (data?.api && data.api !== HALL_API) $.ui.log(`roster: hall serves api ${data.api}; roster was built for ${HALL_API}.`)
  } catch { /* the next sync says whether hall is there */ }
}

/** How long hall must stay unreachable before it is logged: hall's own online window, when the card shows offline. */
export const OUTAGE_LOG_MS = 120_000

/** Records an answer that says something is wrong (a 401, a 403) once in the debug log, and keeps it for the agent's next send. */
function failed($: $, h: Hall, why: string): false {
  if (h.lastRefusal !== why) $.ui.log(`roster: hall sync failed: ${why}`)
  h.lastRefusal = why
  h.lastError = why
  // hall answered: it is reachable, so any outage ends here.
  h.downSince = null
  h.downLogged = false
  return false
}

/** No answer: a flaky link drops and recovers within a tick or two, so only an outage of OUTAGE_LOG_MS is logged, once. */
async function unreachable($: $, h: Hall, why: string): Promise<false> {
  h.lastError = why
  const now = await $.clock.now()
  // Failures further apart than three ticks (a machine that slept between them) start a new outage.
  if (h.lastDownAt !== null && now - h.lastDownAt > 90_000) { h.downSince = null; h.downLogged = false }
  h.lastDownAt = now
  h.downSince ??= now
  if (!h.downLogged && now - h.downSince >= OUTAGE_LOG_MS) {
    $.ui.log(`roster: hall not reachable for ${Math.round((now - h.downSince) / 60_000)} min: ${why}`)
    h.downLogged = true
  }
  return false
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
    if (status !== 200 || !data?.cursor) return failed($, h, `${status}${data?.error ? ` ${data.error}` : ''}${data?.message ? `: ${data.message}` : ''}`)
    h.ack = h.ack.filter(id => !ack.includes(id))
    h.cursor = data.cursor
    h.view = applySync(h.view, data)
    const own = h.view.get(card.sessionId)
    h.address = own?.address ?? h.address
    h.person = own?.person ?? h.person
    for (const m of data.messages) {
      h.threads.set(m.id, m.thread)
      // Shown already, yet back: hall missed the ack (sent under an id before a /clear). Ack it again.
      if (h.shown.has(m.id)) { if (!h.ack.includes(m.id)) h.ack.push(m.id) }
      else if (!h.inbox.some(x => x.id === m.id)) h.inbox.push(m)
    }
    h.synced.add(card.sessionId)
    h.lastError = null
    h.lastRefusal = null
    if (h.downLogged) $.ui.log('roster: hall reachable again.')
    h.downSince = null
    h.downLogged = false
    h.lastDownAt = null
    return true
  } catch (err) {
    return unreachable($, h, `not reachable (${String(err)})`)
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
  const req = sendInput(input, id => h.threads.get(id))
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
      // A later reply to this message (replyTo its id) joins its thread.
      h.threads.set(data.id, req.thread ?? data.id)
      return sendText(data)
    } catch (err) {
      if (attempt) return `hall: did not answer twice (${String(err)}); the message may or may not have arrived.`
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
    return `hall: not reachable (${String(err)}).`
  }
}

export async function thread($: $, h: Hall, input: Record<string, unknown>): Promise<string> {
  const id = typeof input.thread === 'string' ? input.thread.trim() : ''
  if (!id) return 'hall: give the thread, the id of its first message.'
  try {
    const { status, data } = await call<{ messages: Message[] }>($, h, 'GET', `/v1/threads/${encodeURIComponent(id)}`, undefined, SYNC_TIMEOUT_MS)
    if (status !== 200 || !data) return errorText(status, data as never)
    // A reply to any message read here joins its thread.
    for (const m of data.messages) h.threads.set(m.id, m.thread)
    return renderThread(data.messages)
  } catch (err) {
    return `hall: not reachable (${String(err)}).`
  }
}
