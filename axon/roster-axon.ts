// roster-axon: roster for axon, a coding agent built on Pi; plain Pi can load it too. hall (directory and messages) and
// one-at-a-time machine claims (gpu),
// sharing roster's logic through the copies in lib/, which a test keeps identical to roster's hooks/.
// Plain Node: no Pi import at run time, so the tests run outside Pi; index.ts hands in what Pi provides.
import { closeSync, existsSync, fchmodSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { GUARD_STALE_MS, LOOK_MAX_MS, TICK_MS, isLockStale, isShared, matchMachine, mergeConfig, normPath, parseConfig, parseLock, shortHost } from "./lib/core.ts";
import type { Config } from "./lib/core.ts";
import { AXON_HARNESS, END_TIMEOUT_MS, HOLD_S, HOLD_TIMEOUT_MS, SLEPT_MS, SYNC_TIMEOUT_MS, errorText, messagesText, parseClient, projectOf, renderCards, renderThread, retryMs, routeOf, sendInput, sendText, unknownReply } from "./lib/hall-core.ts";
import type { HallClient, Route } from "./lib/hall-core.ts";
import type { Card, Health, Message, PollRequest, PollResponse, SendResponse } from "./lib/hall-types.ts";

export { TICK_MS };
/** A body longer than this (about 2K tokens) goes to the spill folder, with its first lines and a pointer. */
export const SPILL_CHARS = 8_000;
const SPILL_HEAD_LINES = 20;
/** The head's own cap: one long line (a log line, minified JSON) would otherwise be the whole body. */
const SPILL_HEAD_CHARS = 1_000;
const SEND_TOOL = "hall_send";

/** The parts of Pi's extension API roster-axon uses. */
export type Ctx = {
	cwd: string;
	mode?: string;
	isIdle(): boolean;
	sessionManager: { getSessionId(): string; getSessionName?(): string | undefined; getSessionFile(): string | undefined };
};
export type Pi = {
	on(event: string, handler: (event: any, ctx: Ctx) => unknown): void;
	registerTool(tool: { name: string; label: string; description: string; parameters: unknown; execute: (id: string, params: any, signal?: AbortSignal) => Promise<{ content: { type: "text"; text: string }[]; details?: unknown; isError?: boolean }> }): void;
	sendMessage(message: { customType: string; content: string; display: boolean }, options: { deliverAs: "steer" | "followUp" | "nextTurn"; triggerTurn?: boolean }): void;
	getSessionName?(): string | undefined;
	getActiveTools?(): string[];
	setActiveTools?(names: string[]): void;
};
/** TypeBox's builder, as much of it as the tool schemas use. */
export type TypeBuilder = {
	Object(props: Record<string, unknown>): unknown;
	String(opts?: Record<string, unknown>): unknown;
	Boolean(opts?: Record<string, unknown>): unknown;
	Optional(t: unknown): unknown;
	Union(ts: unknown[]): unknown;
	Literal(v: string): unknown;
};

export type Env = { get(name: string): string | undefined; now(): number; fetch: typeof fetch; uuid(): string; pidAlive(pid: number): boolean | null };

/** Whether a process runs: signal 0 answers ESRCH when it is gone, EPERM for another user's live one. Not told on Windows. */
function pidAlive(pid: number): boolean | null {
	if (process.platform === "win32") return null;
	try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === "EPERM" ? true : (err as NodeJS.ErrnoException).code === "ESRCH" ? false : null; }
}

const nodeEnv: Env = { get: n => process.env[n], now: () => Date.now(), fetch: (...a) => fetch(...a), uuid: () => crypto.randomUUID(), pidAlive };

/** What came of asking hall. */
type Asked = "ok" | "failed";

type State = {
	ctx: Ctx;
	sessionId: string;
	name: string;
	root: string;
	startedAt: string;
	config: Config;
	lockDir: string;
	/** Claims this session holds: resource → the tool calls running on it. */
	claims: Map<string, Set<string>>;
	/** Claim file times this session has seen: path → the time, and when it first saw it. */
	looks: Map<string, { mtimeMs: number; at: number }>;
	/** Driven by baton (BATON_TASK): no hall tools, no message turns. */
	isDriven: boolean;
	hall: {
		client: HallClient;
		routes: Map<string, Route>;
		inbox: Message[];
		shown: Set<string>;
		ack: string[];
		person: string | null;
		synced: boolean;
		/** The short sync under way. */
		inflight: Promise<Asked> | null;
		/** The request kept open at hall; aborted to end it. */
		line: AbortController | null;
		/** Whether the last call got through, and the card it carried. */
		isUp: boolean;
		sentCard: string | null;
		lookedAt: number;
	} | null;
	timer: ReturnType<typeof setInterval> | null;
};

function readText(path: string): string | undefined {
	try { return readFileSync(path, "utf8"); } catch { return undefined; }
}

/** The git root above cwd, else cwd: the folder hall groups the session under. */
export function rootOf(cwd: string): string {
	for (let d = cwd; ; d = dirname(d)) {
		if (existsSync(join(d, ".git"))) return d;
		if (dirname(d) === d) return cwd;
	}
}

export function createRosterAxon(pi: Pi, Type: TypeBuilder, env: Env = nodeEnv): void {
	let s: State | null = null;
	const home = env.get("HOME") ?? env.get("USERPROFILE") ?? homedir();
	const claudeDir = env.get("CLAUDE_CONFIG_DIR") ?? join(home, ".claude");
	const agentDir = env.get("PI_CODING_AGENT_DIR") ?? join(home, ".pi", "agent");
	const iso = (ms: number) => new Date(ms).toISOString();
	const myHost = shortHost(hostname());
	const myUser = (() => { try { return userInfo().username; } catch { return ""; } })();

	// ---------- claims ----------

	const claimPath = (st: State, resource: string) => join(st.lockDir, `${resource}.json`);
	const ownerId = (st: State) => `axon:${st.sessionId}`;

	/** Takes a claim by exclusive create; a stale one is taken over under roster's `.taking` guard. Null when taken, else the holder's name. */
	function claim(st: State, resource: string): string | null {
		const path = claimPath(st, resource);
		mkdirSync(st.lockDir, { recursive: true });
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				const fd = openSync(path, "wx");
				// Readable by every user whatever the umask: another user's taker reads an unreadable claim as stale.
				try { fchmodSync(fd, 0o644); } catch { /* Windows */ }
				writeSync(fd, JSON.stringify({ sessionId: ownerId(st), name: `${st.name} (axon)`, since: iso(env.now()), pid: process.pid, host: myHost, user: myUser }));
				closeSync(fd);
				return null;
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== "EEXIST") return `an unreadable claim folder (${String(err)})`;
			}
			const text = readText(path);
			const owner = parseLock(text);
			if (owner?.sessionId === ownerId(st)) return null;
			const isStale = () => { try { return isClaimStale(st, path, statSync(path).mtimeMs); } catch { return false; } };
			if (!isStale()) return owner?.name ?? "another session";
			// Takers take turns through the guard, and remove the claim only if it is still stale under it.
			const guard = `${path}.taking`;
			try { writeFileSync(guard, st.sessionId, { flag: "wx" }); } catch {
				clearGuard(st, guard);
				return owner?.name ?? "another session";
			}
			try { if (isStale()) unlinkSync(path); } catch { /* gone */ } finally { try { unlinkSync(guard); } catch { /* gone */ } }
		}
		return "another session";
	}

	/**
	 * roster's own rule, isLockStale. axon sees no session list or cards, and a /roster free removes the
	 * claim itself, so those signs are empty here: the claim's process on this host, else two looks.
	 */
	function isClaimStale(st: State, path: string, mtimeMs: number): boolean {
		const lock = parseLock(readText(path));
		const now = env.now();
		const seen = st.looks.get(path);
		const earlierLook = seen?.mtimeMs === mtimeMs && now - seen.at <= LOOK_MAX_MS ? seen : null;
		if (!earlierLook) st.looks.set(path, { mtimeMs, at: now });
		const pidAlive = lock?.pid && lock.host === myHost ? env.pidAlive(lock.pid) : null;
		return isLockStale(lock, mtimeMs, { liveIds: null, freshCards: new Set(), freedAt: undefined, now, pidAlive, earlierLook });
	}

	/** A crashed taker's guard: moved aside, removed only if still old; a fresh one moved by mistake is put back. */
	function clearGuard(st: State, guard: string): void {
		try { if (env.now() - statSync(guard).mtimeMs <= GUARD_STALE_MS) return; } catch { return; }
		const aside = `${guard}.${st.sessionId}`;
		try { renameSync(guard, aside); } catch { return; }
		try { if (env.now() - statSync(aside).mtimeMs <= GUARD_STALE_MS) writeFileSync(guard, readFileSync(aside), { flag: "wx" }); } catch { /* another took it */ }
		try { unlinkSync(aside); } catch { /* gone */ }
	}

	function release(st: State, resource: string): void {
		const path = claimPath(st, resource);
		if (parseLock(readText(path))?.sessionId === ownerId(st)) { try { unlinkSync(path); } catch { /* gone */ } }
		st.claims.delete(resource);
	}

	function refreshClaims(st: State): void {
		const now = new Date(env.now());
		for (const resource of st.claims.keys()) {
			const path = claimPath(st, resource);
			if (parseLock(readText(path))?.sessionId === ownerId(st)) { try { utimesSync(path, now, now); } catch { /* next tick */ } }
		}
	}

	// ---------- hall ----------

	async function call<T>(st: State, method: string, path: string, body: unknown, timeoutMs: number, signal?: AbortSignal): Promise<{ status: number; data: T | null }> {
		const h = st.hall!;
		const r = await env.fetch(`${h.client.url}${path}`, {
			method,
			headers: { Authorization: `Bearer ${h.client.token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
			signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
		});
		let data: T | null = null;
		try { data = JSON.parse(await r.text()) as T; } catch { data = null; }
		return { status: r.status, data };
	}

	/** The longest card name hall takes, from its /v1/health's `limits.name`; no card goes to hall before it is known. */
	let nameLimit: number | null = null;
	/** The session's name, or the project's with the start of the session id. */
	const cardName = (name: string | undefined, root: string, sessionId: string) => name || `${basename(root)}-${sessionId.slice(0, 4)}`;

	async function readLimits(st: State): Promise<void> {
		try {
			const { data } = await call<Health>(st, "GET", "/v1/health", undefined, SYNC_TIMEOUT_MS);
			if (typeof data?.limits?.name === "number") nameLimit = data.limits.name;
		} catch { /* asked again before the next call */ }
	}

	function card(st: State, limit: number): Card {
		return {
			sessionId: st.sessionId,
			name: st.name.slice(0, limit),
			project: projectOf(normPath(st.root)),
			root: normPath(st.root),
			cwd: normPath(st.ctx.cwd),
			configDir: normPath(agentDir),
			status: st.ctx.isIdle() ? "idle" : "busy",
			startedAt: st.startedAt,
			holds: [...st.claims.keys()].map(resource => ({ scope: "machine" as const, resource, since: st.startedAt })),
		};
	}

	/** A short call: the card and the acks in, this session's messages out. False when it failed. */
	async function sync(st: State): Promise<boolean> {
		return !!st.hall && (await askNow(st)) !== "failed";
	}

	/** One short call at a time: whoever asks while one runs shares its answer. */
	function askNow(st: State): Promise<Asked> {
		const h = st.hall!;
		h.inflight ??= ask(st, null).finally(() => { h.inflight = null; });
		return h.inflight;
	}

	/** Asks hall for this session's messages: at once, or with `hold` once one arrives or HOLD_S has passed. */
	async function ask(st: State, hold: AbortSignal | null): Promise<Asked> {
		const h = st.hall!;
		if (nameLimit === null) await readLimits(st);
		if (nameLimit === null) return "failed";
		const ack = h.ack.slice();
		const mine = card(st, nameLimit);
		const body: PollRequest = { card: mine, ack, have: h.inbox.map(m => m.id), ...(hold ? { wait: HOLD_S } : {}) };
		try {
			const { status, data } = await call<PollResponse>(st, "POST", "/v1/poll", body, hold ? HOLD_TIMEOUT_MS : SYNC_TIMEOUT_MS, hold ?? undefined);
			h.isUp = status === 200 && !!data?.messages;
			if (!h.isUp) return "failed";
			h.ack = h.ack.filter(id => !ack.includes(id));
			h.sentCard = JSON.stringify(mine);
			h.person = data!.person || h.person;
			for (const m of data!.messages) {
				h.routes.set(m.id, routeOf(m, x => x === st.sessionId));
				if (h.shown.has(m.id)) { if (!h.ack.includes(m.id)) h.ack.push(m.id); }
				else if (!h.inbox.some(x => x.id === m.id)) h.inbox.push(m);
			}
			h.synced = true;
			return "ok";
		} catch {
			if (!hold?.aborted) h.isUp = false;
			return "failed";
		}
	}

	/** Resolves after `ms`, or at once when `signal` aborts; it never keeps axon running. */
	const pause = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
		const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
		const timer = setTimeout(done, ms);
		timer.unref?.();
		signal.addEventListener("abort", done);
	});

	/** Keeps one request open at hall until its line is aborted, so a message arrives the moment it is sent. */
	async function listen(st: State): Promise<void> {
		const h = st.hall!;
		h.line?.abort();
		const line = h.line = new AbortController();
		let canHold = false;
		let failures = 0;
		while (!line.signal.aborted) {
			// Acks go by a short call: one held open would tell this side only at its end that they arrived.
			const hold: AbortSignal | null = canHold && !h.ack.length ? line.signal : null;
			const [askedAt, known] = [env.now(), h.routes.size];
			const r: Asked = await (hold ? ask(st, hold) : askNow(st));
			if (line.signal.aborted) return;
			canHold = r === "ok";
			failures = r === "failed" ? failures + 1 : 0;
			if (r !== "failed") deliver(st);
			if (!canHold) await pause(retryMs(failures), line.signal);
			// Answered early with nothing new: never ask in a tight loop.
			else if (hold && h.routes.size === known && env.now() - askedAt < 1_000) await pause(1_000, line.signal);
		}
	}

	/** A long body goes to the session's spill folder; the agent gets its first lines and where the rest is. */
	function spill(st: State, m: Message): Message {
		const file = st.ctx.sessionManager.getSessionFile();
		if (m.body.length <= SPILL_CHARS || !file) return m;
		const dir = `${file.replace(/\.jsonl$/, "")}/spill`;
		const path = join(dir, `hall-${m.id}.txt`);
		try {
			mkdirSync(dir, { recursive: true });
			writeFileSync(path, m.body);
		} catch {
			return m;
		}
		const lines = m.body.split("\n");
		let head = lines.slice(0, SPILL_HEAD_LINES).join("\n");
		if (head.length > SPILL_HEAD_CHARS) {
			const cut = head.slice(0, SPILL_HEAD_CHARS);
			const at = Math.max(cut.lastIndexOf("\n"), cut.lastIndexOf(" "));
			head = `${at > SPILL_HEAD_CHARS / 2 ? cut.slice(0, at) : cut} …`;
		}
		const pointer = `Full output (${lines.length} lines, about ${Math.round(m.body.length / 4)} tokens): ${path}. Read it with offset and limit if you need more.`;
		return { ...m, body: `${head}\n${pointer}` };
	}

	/** Hands waiting messages to axon as a new turn: only while idle, since an aborted run drops queued follow-ups. */
	function deliver(st: State): void {
		const h = st.hall;
		if (!h?.inbox.length || !st.ctx.isIdle() || st.isDriven) return;
		const ms = h.inbox.splice(0);
		pi.sendMessage(
			{ customType: "hall", content: messagesText(ms.map(m => spill(st, m)), h.person, SEND_TOOL), display: true },
			{ deliverAs: "followUp", triggerTurn: true },
		);
		for (const m of ms) { h.shown.add(m.id); h.ack.push(m.id); }
		void sync(st);
	}

	async function tick(st: State): Promise<void> {
		refreshClaims(st);
		const h = st.hall;
		if (!h) return;
		const now = env.now();
		const slept = now - h.lookedAt > SLEPT_MS;
		h.lookedAt = now;
		// The request that was open when the machine went to sleep may be dead without this side knowing.
		if (slept) { void listen(st); return; }
		// While hall is away the listener asks again, with the card as it is then.
		if (h.isUp && nameLimit !== null && (h.ack.length || JSON.stringify(card(st, nameLimit)) !== h.sentCard)) await sync(st);
		deliver(st);
	}

	// ---------- events ----------

	pi.on("session_start", async (_event, ctx) => {
		if (s?.timer) clearInterval(s.timer);
		s?.hall?.line?.abort();
		s = null;
		// Headless runs and subagents exit when their prompt is done: no sync, no holds.
		if (ctx.mode !== "tui" && ctx.mode !== "rpc") {
			pi.setActiveTools?.((pi.getActiveTools?.() ?? []).filter(n => !n.startsWith("hall_")));
			return;
		}
		const root = rootOf(ctx.cwd);
		const config = mergeConfig(parseConfig(readText(join(claudeDir, "roster.json"))), parseConfig(readText(join(root, ".claude", "roster.json"))));
		const lockDir = env.get("ROSTER_LOCK_DIR") ?? config.lockDir ?? join(claudeDir, "roster", "locks");
		const client = parseClient(readText(env.get("HALL_CLIENT") ?? join(home, ".config", "hall", "client.json")), AXON_HARNESS);
		const sessionId = ctx.sessionManager.getSessionId();
		// Driven by baton over rpc (BATON_TASK): its card and sync stay, but it gets no hall tools and no message
		// turns, which would run work outside baton's task. Unacked, a message stays with this session, then
		// goes to the next session at the address once this one ends.
		const isDriven = !!env.get("BATON_TASK");
		if (isDriven) pi.setActiveTools?.((pi.getActiveTools?.() ?? []).filter(n => !n.startsWith("hall_")));
		const st: State = {
			isDriven,
			ctx, sessionId, root, config, lockDir, claims: new Map(), looks: new Map(), timer: null,
			name: cardName(pi.getSessionName?.() ?? ctx.sessionManager.getSessionName?.(), root, sessionId),
			startedAt: iso(env.now()),
			hall: client ? { client, routes: new Map(), inbox: [], shown: new Set(), ack: [], person: null, synced: false, inflight: null, line: null, isUp: false, sentCard: null, lookedAt: env.now() } : null,
		};
		s = st;
		st.timer = setInterval(() => { void tick(st); }, TICK_MS);
		st.timer.unref?.();
		if (st.hall) void listen(st);
	});

	// A new name reaches hall with the next tick's card.
	pi.on("session_info_changed", async (event: { name: string | undefined }) => { if (s) s.name = cardName(event.name, s.root, s.sessionId); });

	// Closing axon aborts its run before session_shutdown: a message handed over then would hold the close for its answer.
	// Esc looks the same, so after any abort a waiting message is left to the next tick.
	pi.on("agent_settled", async (event: { aborted: boolean }) => { if (s && !event.aborted) deliver(s); });

	pi.on("tool_call", async (event, ctx) => {
		const st = s;
		if (!st || event.toolName !== "bash" || typeof event.input?.command !== "string") return;
		st.ctx = ctx;
		const wanted = matchMachine(event.input.command, st.config).take.map(t => t.resource).filter(r => !isShared(st.config, r));
		const taken: string[] = [];
		for (const resource of new Set(wanted)) {
			const running = st.claims.get(resource);
			if (running) { running.add(event.toolCallId); continue; }
			const holder = claim(st, resource);
			if (holder) {
				for (const r of taken) release(st, r);
				for (const [r, calls] of [...st.claims]) if (calls.delete(event.toolCallId) && !calls.size) release(st, r);
				return { block: true, reason: `roster: wait: ${resource} is held by ${holder}. It is one at a time, so this command has not run, and runs only once ${resource} is free. Do other work and try it later, or ask the holder. If the hold looks stuck, tell your person: they can free it with /roster free ${resource} in Claude Code.` };
			}
			st.claims.set(resource, new Set([event.toolCallId]));
			taken.push(resource);
		}
	});

	// Fires for every call that was finalized, blocked or aborted after tool_call included; tool_result does not.
	pi.on("tool_execution_end", async event => {
		const st = s;
		if (!st) return;
		for (const [resource, calls] of [...st.claims]) {
			if (calls.delete(event.toolCallId) && !calls.size) release(st, resource);
		}
	});

	pi.on("session_shutdown", async () => {
		const st = s;
		s = null;
		if (!st) return;
		if (st.timer) clearInterval(st.timer);
		st.hall?.line?.abort();
		for (const resource of [...st.claims.keys()]) release(st, resource);
		if (st.hall?.synced) await call(st, "POST", "/v1/end", { sessionId: st.sessionId }, END_TIMEOUT_MS).catch(() => {});
	});

	// ---------- tools ----------

	const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: undefined });
	const opt = (t: unknown) => Type.Optional(t);
	const off = () => text("hall is not set up on this device.");

	// No token for axon in hall's client file (a device without hall): no hall tools at all. Judged once, at load;
	// a token added later takes an axon restart.
	const hasHall = parseClient(readText(env.get("HALL_CLIENT") ?? join(home, ".config", "hall", "client.json")), AXON_HARNESS) !== null;
	if (hasHall) {
		pi.registerTool({
			name: SEND_TOOL,
			label: "hall send",
			description: "Message an agent via hall. To answer a message: replyTo (the id in its last line) and body. Else to: person/device/project/name. The receiver's header already names you and your machine: don't sign the body or start it with your name.",
			parameters: Type.Object({ body: Type.String(), to: opt(Type.String()), toSession: opt(Type.String()), replyTo: opt(Type.String()), kind: opt(Type.String()) }),
			async execute(_id, params) {
				const st = s;
				if (!st?.hall) return off();
				// Not handed to this session (a restart since): hall still knows who sent it.
				const unknown = unknownReply(params, st.hall.routes);
				if (unknown) {
					try {
						const { status, data } = await call<Message>(st, "GET", `/v1/messages/${encodeURIComponent(unknown)}`, undefined, SYNC_TIMEOUT_MS);
						if (status === 200 && data) st.hall.routes.set(unknown, routeOf(data, x => x === st.sessionId));
					} catch {
						return text("hall: nothing was sent: hall did not answer.");
					}
				}
				const req = sendInput(params, st.hall.routes);
				if (typeof req === "string") return text(req);
				if (!st.hall.synced && !(await sync(st))) return text("hall: not reachable now; nothing was sent.");
				const id = env.uuid();
				for (let attempt = 0; ; attempt++) {
					try {
						const { status, data } = await call<SendResponse & { error?: string; message?: string }>(st, "POST", "/v1/messages", { id, from: st.sessionId, ...req }, SYNC_TIMEOUT_MS);
						return text(status === 200 && data ? sendText(data) : errorText(status, data));
					} catch (err) {
						if (attempt) return text(`hall: did not answer twice (${String(err)}); the message may or may not have arrived.`);
					}
				}
			},
		});

		pi.registerTool({
			name: "hall_list",
			label: "hall list",
			description: "List agents in hall.",
			parameters: Type.Object({ scope: opt(Type.Union([Type.Literal("mine"), Type.Literal("all")])), project: opt(Type.String()), device: opt(Type.String()), online: opt(Type.Boolean()) }),
			async execute(_id, params) {
				const st = s;
				if (!st?.hall) return off();
				const q = new URLSearchParams();
				for (const k of ["scope", "project", "device"]) if (typeof params[k] === "string" && params[k]) q.set(k, params[k]);
				if (params.online === false) q.set("online", "false");
				try {
					const { status, data } = await call<{ cards: Card[] }>(st, "GET", `/v1/cards${q.toString() ? `?${q}` : ""}`, undefined, SYNC_TIMEOUT_MS);
					return text(status === 200 && data ? renderCards(data.cards, env.now(), st.sessionId) : errorText(status, data as never));
				} catch (err) {
					return text(`hall: not reachable (${String(err)}).`);
				}
			},
		});

		pi.registerTool({
			name: "hall_thread",
			label: "hall thread",
			description: "Show the hall thread of a message id.",
			parameters: Type.Object({ thread: Type.String() }),
			async execute(_id, params) {
				const st = s;
				if (!st?.hall) return off();
				const id = String(params.thread ?? "").trim();
				try {
					const { status, data } = await call<{ messages: Message[] }>(st, "GET", `/v1/threads/${encodeURIComponent(st.hall.routes.get(id)?.thread ?? id)}`, undefined, SYNC_TIMEOUT_MS);
					return text(status === 200 && data ? renderThread(data.messages) : errorText(status, data as never));
				} catch (err) {
					return text(`hall: not reachable (${String(err)}).`);
				}
			},
		});
	}

}
