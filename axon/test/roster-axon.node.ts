// roster-axon against a fake Pi, a fake hall and a temporary home folder. Run: node --test axon/test/roster-axon.node.ts
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, mock, test } from "node:test";
import { createRosterAxon } from "../roster-axon.ts";
import { HALL_API } from "../lib/hall-core.ts";
import type { Ctx, Env, Pi } from "../roster-axon.ts";

const here = import.meta.dirname;
const fakeType = {
	Object: (p: Record<string, unknown>) => ({ type: "object", properties: p }),
	String: () => ({ type: "string" }),
	Boolean: () => ({ type: "boolean" }),
	Optional: (t: unknown) => t,
	Union: (ts: unknown[]) => ({ anyOf: ts }),
	Literal: (v: string) => ({ const: v }),
};

type Sent = { content: string; deliverAs: string; triggerTurn?: boolean };

const homes: string[] = [];
after(() => { for (const h of homes) rmSync(h, { recursive: true, force: true }); });

function setup(opts: { hall?: boolean; mode?: string; claudeConfig?: object; env?: Record<string, string> } = {}) {
	const home = mkdtempSync(join(tmpdir(), "roster-axon-"));
	homes.push(home);
	const proj = join(home, "proj");
	mkdirSync(join(proj, ".git"), { recursive: true });
	if (opts.hall !== false) {
		mkdirSync(join(home, ".config", "hall"), { recursive: true });
		writeFileSync(join(home, ".config", "hall", "client.json"), JSON.stringify({ url: "http://hall.test", tokens: { axon: "tok-axon" } }));
	}
	const claudeConfig = opts.claudeConfig ?? { machine: { gpu: ["comfy-run"] }, lockDir: join(home, "locks") };
	mkdirSync(join(home, ".claude"), { recursive: true });
	writeFileSync(join(home, ".claude", "roster.json"), JSON.stringify(claudeConfig));

	const handlers = new Map<string, (e: any, ctx: Ctx) => unknown>();
	const tools = new Map<string, any>();
	let active: string[] = [];
	const sent: Sent[] = [];
	const pi: Pi = {
		on: (event, h) => { handlers.set(event, h); },
		registerTool: t => { tools.set(t.name, t); active.push(t.name); },
		getActiveTools: () => active,
		setActiveTools: names => { active = names; },
		sendMessage: (m, o) => { sent.push({ content: m.content, deliverAs: o.deliverAs, triggerTurn: o.triggerTurn }); },
		getSessionName: () => "drafter",
	};
	const wake: (() => void)[] = [];
	const hall = {
		calls: [] as { path: string; body: any }[], inbox: [] as any[], acked: [] as string[],
		/** Polls held open now. */
		open: 0,
		isAway: false,
		/** What /v1/health answers; null: not found. */
		health: { ok: true, version: "x", api: HALL_API, limits: { name: 100 } } as object | null,
		deliver(m: any) { hall.inbox.push(m); hall.release(); },
		/** Answers the held polls as things stand. */
		release() { for (const w of wake.splice(0)) w(); },
	};
	let now = Date.parse("2026-12-18T12:00:00.000Z");
	const alive = new Set<number>([process.pid]);
	const env: Env = {
		pidAlive: pid => alive.has(pid),
		get: n => ({ HOME: home, ...opts.env } as Record<string, string>)[n],
		now: () => now,
		uuid: () => "u-1",
		fetch: (async (url: string, init: RequestInit) => {
			const path = url.replace("http://hall.test", "");
			const body = init.body ? JSON.parse(String(init.body)) : null;
			hall.calls.push({ path, body });
			if (hall.isAway) throw new TypeError("fetch failed");
			const reply = (status: number, b: unknown) => new Response(JSON.stringify(b), { status });
			const address = `sam/render-box/proj/${body?.card?.name}`;
			const take = () => hall.inbox.filter(m => !(body.have ?? []).includes(m.id));
			if (path === "/v1/health" && hall.health) return reply(200, hall.health);
			if (path === "/v1/poll") {
				hall.acked.push(...(body.ack ?? []));
				hall.inbox = hall.inbox.filter(m => !hall.acked.includes(m.id));
				if (body.wait && !take().length) {
					hall.open++;
					await new Promise<void>((resolve, reject) => {
						wake.push(resolve);
						init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
					}).finally(() => { hall.open--; });
					if (hall.isAway) throw new TypeError("terminated");
				}
				return reply(200, { address, person: "sam", now: "", messages: take() });
			}
			if (path === "/v1/end") return reply(200, { ok: true });
			if (path === "/v1/messages") return reply(200, { id: body.id, state: "delivered", to: body.to, toSession: null });
			if (path === "/v1/messages/m-old") return reply(200, message("m-old", "Earlier."));
			return reply(404, { error: "not_found", message: path });
		}) as typeof fetch,
	};
	let idle = true;
	const sessionFile = join(home, "sessions", "s1.jsonl");
	const ctx: Ctx = {
		cwd: proj,
		mode: opts.mode ?? "tui",
		isIdle: () => idle,
		sessionManager: { getSessionId: () => "p-1", getSessionFile: () => sessionFile },
	};
	createRosterAxon(pi, fakeType, env);
	const fire = async (event: string, e: unknown = {}) => handlers.get(event)?.(e, ctx);
	const settle = () => new Promise(r => setTimeout(r, 20));
	return { home, proj, tools, sent, hall, ctx, fire, settle, alive, active: () => active, setIdle: (v: boolean) => { idle = v; }, advance: (ms: number) => { now += ms; }, sessionFile };
}

const message = (id: string, body: string) => ({
	id, thread: id, replyTo: null, kind: null, to: "sam/render-box/proj/drafter", toSession: null, fallThrough: false,
	from: { address: "alex/alex-laptop/garden/planner", sessionId: "c-7", person: "alex", device: "alex-laptop", harness: "claude-code" },
	body, state: "delivered", sentAt: "", deliveredAt: null, ackedAt: null,
});

test("the copies in lib/ match roster's hooks/", () => {
	for (const f of ["core.ts", "hall-core.ts", "hall-types.ts"]) {
		assert.equal(readFileSync(join(here, "..", "lib", f), "utf8"), readFileSync(join(here, "..", "..", "hooks", f), "utf8"), `axon/lib/${f} differs from hooks/${f}: copy it again`);
	}
});

test("hall-types.ts is hall's own src/types.ts, when the hall project is beside roster", (t) => {
	const hall = join(here, "..", "..", "..", "hall", "src", "types.ts");
	if (!existsSync(hall)) return t.skip("no hall project beside roster");
	assert.equal(readFileSync(join(here, "..", "..", "hooks", "hall-types.ts"), "utf8"), readFileSync(hall, "utf8"), "copy hall's src/types.ts into hooks/ and axon/lib/, and set HALL_API");
});

test("HALL_API is the hash on hall-types.ts's first line", () => {
	const first = readFileSync(join(here, "..", "..", "hooks", "hall-types.ts"), "utf8").split("\n")[0]!;
	assert.equal(first.slice(first.lastIndexOf("@") + 1), HALL_API);
});

test("driven by baton (BATON_TASK), axon keeps its card and sync but gets no hall tools and no message turns", async () => {
	const t = setup({ mode: "rpc", env: { BATON_TASK: "task-1" } });
	t.hall.inbox.push(message("m-9", "Can you look at the logs?"));
	await t.fire("session_start");
	await t.settle();
	await t.fire("agent_settled");
	await t.settle();
	assert.ok(t.hall.calls.some(c => c.path === "/v1/poll"), "the card reaches hall");
	assert.deepEqual(t.active().filter(n => n.startsWith("hall_")), []);
	assert.equal(t.sent.length, 0);
	assert.deepEqual(t.hall.acked, []);
	await t.fire("session_shutdown");
});

test("without a token for axon in hall's client file, roster-axon registers no hall tools", async () => {
	const none = setup({ hall: false });
	assert.deepEqual([...none.tools.keys()].filter(n => n.startsWith("hall_")), []);
	const other = setup({ hall: false });
	mkdirSync(join(other.home, ".config", "hall"), { recursive: true });
	writeFileSync(join(other.home, ".config", "hall", "client.json"), JSON.stringify({ url: "http://hall.test", tokens: { "claude-code": "tok-cc" } }));
	assert.deepEqual([...setup({ hall: false, env: { HOME: other.home } }).tools.keys()].filter(n => n.startsWith("hall_")), []);
	writeFileSync(join(other.home, ".config", "hall", "client.json"), JSON.stringify({ url: "http://hall.test", tokens: { axon: "tok-axon" } }));
	assert.equal([...setup({ hall: false, env: { HOME: other.home } }).tools.keys()].filter(n => n.startsWith("hall_")).length, 3);
	assert.deepEqual([...setup().tools.keys()].filter(n => n.startsWith("hall_")).sort(), ["hall_list", "hall_send", "hall_thread"]);
});

test("headless, or without a client file, roster-axon makes no call; headless, its tools are off", async () => {
	for (const o of [{ mode: "print" }, { hall: false }]) {
		const t = setup(o);
		await t.fire("session_start");
		await t.settle();
		assert.deepEqual(t.hall.calls, []);
		if (o.mode === "print") assert.deepEqual(t.active().filter(n => n.startsWith("hall_")), []);
		await t.fire("session_shutdown");
	}
});

test("a message wakes an idle axon session, labelled with whose agent sent it, and is acked", async () => {
	const t = setup();
	t.hall.inbox.push(message("m-1", "Take the render queue."));
	await t.fire("session_start");
	await t.settle();
	assert.equal(t.sent.length, 1);
	assert.equal(t.sent[0]!.deliverAs, "followUp");
	assert.equal(t.sent[0]!.triggerTurn, true);
	assert.match(t.sent[0]!.content, /^\[message from planner on alex-laptop · alex's agent\]\n {2}Take the render queue\.\n\[to reply: hall_send, replyTo m-1\]$/);
	const card = t.hall.calls.find(c => c.path === "/v1/poll")!.body.card;
	assert.equal(card.project, "proj");
	assert.ok(t.hall.acked.includes("m-1"));
	await t.fire("session_shutdown");
	assert.deepEqual(t.hall.calls.at(-1), { path: "/v1/end", body: { sessionId: "p-1" } });
});

test("one request stays open at hall: a message through it wakes an idle axon at once; closing axon ends it", async () => {
	const t = setup();
	await t.fire("session_start");
	await t.settle();
	assert.equal(t.hall.open, 1);
	assert.deepEqual(t.hall.calls.filter(c => c.path === "/v1/poll").map(c => c.body.wait), [undefined, 45]);
	t.hall.deliver(message("m-1", "Now?"));
	await t.settle();
	assert.equal(t.sent.length, 1);
	assert.deepEqual([t.hall.acked, t.hall.open], [["m-1"], 1]);
	await t.fire("session_shutdown");
	await t.settle();
	assert.equal(t.hall.open, 0);
	assert.equal(t.hall.calls.at(-1)!.path, "/v1/end");
});

test("a message a busy or driven axon holds is not sent to it again", async () => {
	const t = setup({ mode: "rpc", env: { BATON_TASK: "task-1" } });
	await t.fire("session_start");
	await t.settle();
	t.hall.deliver(message("m-1", "Later."));
	await t.settle();
	assert.deepEqual(t.hall.calls.at(-1)!.body.have, ["m-1"]);
	assert.equal(t.hall.open, 1);
	await t.fire("session_shutdown");
});

test("hall restarted: axon asks again after a second, by a short call first, and gets what came meanwhile", async () => {
	const t = setup();
	await t.fire("session_start");
	await t.settle();
	t.hall.isAway = true;
	t.hall.release();
	await t.settle();
	const before = t.hall.calls.length;
	await new Promise(r => setTimeout(r, 500));
	assert.equal(t.hall.calls.length, before, "no hammering");
	t.hall.isAway = false;
	t.hall.inbox.push(message("m-1", "While hall was away."));
	await new Promise(r => setTimeout(r, 700));
	assert.equal(t.hall.calls[before]!.body.wait, undefined);
	assert.equal(t.sent.length, 1);
	assert.equal(t.hall.open, 1);
	await t.fire("session_shutdown");
});

test("after the machine slept, the request that was open is given up and hall is asked anew", async t0 => {
	t0.mock.timers.enable({ apis: ["setInterval"] });
	const t = setup();
	await t.fire("session_start");
	await t.settle();
	const before = t.hall.calls.length;
	// The open request never answers: its connection died while the lid was closed.
	t.hall.inbox.push(message("m-1", "While you slept."));
	t.advance(8 * 3_600_000);
	t0.mock.timers.tick(30_000);
	await t.settle();
	assert.equal(t.hall.calls[before]!.body.wait, undefined);
	assert.equal(t.sent.length, 1);
	assert.equal(t.hall.open, 1);
	await t.fire("session_shutdown");
});

test("a reply needs only the message id and a body; after a restart hall is asked who sent it", async () => {
	const t = setup();
	t.hall.inbox.push({ ...message("m-1", "Take the render queue."), thread: "t-1" });
	await t.fire("session_start");
	await t.settle();
	const send = (params: unknown) => t.tools.get("hall_send")!.execute("c", params);
	const reply = { to: "alex/alex-laptop/garden/planner", toSession: "c-7", fallThrough: true };
	await send({ replyTo: "m-1", body: "On it." });
	await send({ replyTo: "m-old", body: "Done." });
	const sends = t.hall.calls.filter(c => c.path === "/v1/messages").map(c => c.body);
	assert.partialDeepStrictEqual(sends[0], { ...reply, replyTo: "m-1", thread: "t-1", body: "On it." });
	assert.partialDeepStrictEqual(sends[1], { ...reply, replyTo: "m-old", thread: "m-old", body: "Done." });
	assert.equal(t.hall.calls.some(c => c.path === "/v1/messages/m-1"), false);
	const r = await send({ replyTo: "m-gone", body: "Hello?" });
	assert.match(r.content[0].text, /^hall: nothing was sent: message m-gone is not known\. Give to as well/);
	assert.equal(t.hall.calls.filter(c => c.path === "/v1/messages").length, 2);
	await t.fire("session_shutdown");
});

/** An axon session whose run is aborted while hall message m-1 waits. */
async function abortedWithMessage() {
	const t = setup();
	t.setIdle(false);
	t.hall.inbox.push(message("m-1", "Take the render queue."));
	await t.fire("session_start");
	await t.settle();
	t.setIdle(true);
	await t.fire("agent_settled", { aborted: true });
	await t.settle();
	assert.deepEqual([t.sent, t.hall.acked], [[], []]);
	return t;
}

test("axon closed during a run: a waiting message starts no turn and stays at hall, unacked", async () => {
	const t = await abortedWithMessage();
	await t.fire("session_shutdown");
	await t.settle();
	assert.deepEqual([t.sent, t.hall.acked, t.hall.inbox.map(m => m.id)], [[], [], ["m-1"]]);
	assert.equal(t.hall.calls.at(-1)!.path, "/v1/end");
});

test("Esc during a run: a waiting message comes at the next tick, once", async () => {
	mock.timers.enable({ apis: ["setInterval"] });
	try {
		const t = await abortedWithMessage();
		mock.timers.tick(30_000);
		await t.settle();
		assert.equal(t.sent.length, 1);
		assert.deepEqual(t.hall.acked, ["m-1"]);
		mock.timers.tick(30_000);
		await t.settle();
		assert.equal(t.sent.length, 1);
		await t.fire("session_shutdown");
	} finally {
		mock.timers.reset();
	}
});

test("a session renamed while it runs has its new name on the card at the next tick; a cleared name falls back", async t0 => {
	t0.mock.timers.enable({ apis: ["setInterval"] });
	const t = setup();
	await t.fire("session_start");
	await t.settle();
	const last = () => t.hall.calls.filter(c => c.path === "/v1/poll").at(-1)!.body.card;
	const { name: _, ...rest } = last();
	for (const [name, shown] of [["proofreader", "proofreader"], ["x".repeat(120), "x".repeat(100)], [undefined, "proj-p-1"]] as const) {
		await t.fire("session_info_changed", { type: "session_info_changed", name });
		t0.mock.timers.tick(30_000);
		await t.settle();
		assert.deepEqual(last(), { ...rest, name: shown });
	}
	await t.fire("session_shutdown");
	await t.fire("session_info_changed", { type: "session_info_changed", name: "late" });
});

test("a card name is cut at hall's limits.name from /v1/health", async t0 => {
	t0.mock.timers.enable({ apis: ["setInterval"] });
	const t = setup();
	t.hall.health = { ok: true, version: "x", api: HALL_API, limits: { name: 5 } };
	await t.fire("session_start");
	await t.settle();
	t0.mock.timers.tick(30_000);
	await t.settle();
	assert.equal(t.hall.calls.filter(c => c.path === "/v1/poll").at(-1)!.body.card.name, "draft");
	await t.fire("session_shutdown");
});

test("a busy session gets its messages when its run settles, and a long body goes to the spill folder", async () => {
	const t = setup();
	t.setIdle(false);
	const long = Array.from({ length: 400 }, (_, i) => `line ${i} ${"x".repeat(30)}`).join("\n");
	t.hall.inbox.push(message("m-2", long));
	await t.fire("session_start");
	await t.settle();
	assert.equal(t.sent.length, 0);
	t.setIdle(true);
	await t.fire("agent_settled", { aborted: false });
	assert.equal(t.sent.length, 1);
	const spilled = join(t.sessionFile.replace(/\.jsonl$/, ""), "spill", "hall-m-2.txt");
	assert.equal(readFileSync(spilled, "utf8"), long);
	assert.match(t.sent[0]!.content, /Full output \(400 lines, about \d+ tokens\): .*hall-m-2\.txt\. Read it with offset and limit if you need more\./);
	assert.ok(!t.sent[0]!.content.includes("line 25 "));
	await t.fire("session_shutdown");
});

test("a long body on one line is cut to about 1,000 characters before the pointer", async () => {
	const t = setup();
	t.hall.inbox.push(message("m-5", `${"filler ".repeat(1700)}SPILLWORD`));
	await t.fire("session_start");
	await t.settle();
	assert.equal(t.sent.length, 1);
	assert.ok(t.sent[0]!.content.length < 1_600, `delivered ${t.sent[0]!.content.length} characters`);
	assert.match(t.sent[0]!.content, /filler …\n {2}Full output \(1 lines, about \d+ tokens\): .*hall-m-5\.txt/);
	assert.ok(!t.sent[0]!.content.includes("SPILLWORD"));
	await t.fire("session_shutdown");
});

test("a gpu command takes the shared claim, with its process, and frees it when the call ends", async () => {
	const t = setup();
	await t.fire("session_start");
	const claim = join(t.home, "locks", "gpu.json");
	assert.equal(await t.fire("tool_call", { toolName: "bash", toolCallId: "a", input: { command: "comfy-run job.json" } }), undefined);
	const c = JSON.parse(readFileSync(claim, "utf8"));
	assert.equal(c.sessionId, "axon:p-1");
	assert.equal(c.pid, process.pid);
	// Readable by every user whatever the umask (not on Windows, which has no such modes).
	if (process.platform !== "win32") assert.equal(statSync(claim).mode & 0o777, 0o644);
	// tool_execution_end fires for a call blocked or aborted after tool_call too; tool_result does not.
	await t.fire("tool_execution_end", { toolCallId: "a" });
	assert.equal(existsSync(claim), false);
	await t.fire("tool_call", { toolName: "bash", toolCallId: "b", input: { command: "ls" } });
	assert.equal(existsSync(claim), false);
	await t.fire("session_shutdown");
});

test("a claim whose process runs stands however old its file; one with no process goes after two looks 45 s apart", async () => {
	const t = setup();
	await t.fire("session_start");
	const claim = join(t.home, "locks", "gpu.json");
	const host = (await import("node:os")).hostname().toLowerCase().split(".")[0];
	t.alive.add(777);
	mkdirSync(join(t.home, "locks"), { recursive: true });
	writeFileSync(claim, JSON.stringify({ sessionId: "process:x:777", name: "roster-hold render", since: "2026-12-18T11:00:00.000Z", pid: 777, host }));
	const old = new Date(Date.parse("2026-12-18T12:00:00.000Z") - 50 * 60_000);
	utimesSync(claim, old, old);
	const blocked = await t.fire("tool_call", { toolName: "bash", toolCallId: "a", input: { command: "comfy-run job.json" } }) as { block: boolean; reason: string };
	assert.equal(blocked.block, true);
	assert.match(blocked.reason, /gpu is held by roster-hold render/);

	writeFileSync(claim, JSON.stringify({ sessionId: "c-9", name: "old session", since: "2026-12-18T11:00:00.000Z" }));
	utimesSync(claim, old, old);
	assert.ok(await t.fire("tool_call", { toolName: "bash", toolCallId: "b", input: { command: "comfy-run job.json" } }));
	t.advance(46_000);
	assert.equal(await t.fire("tool_call", { toolName: "bash", toolCallId: "c", input: { command: "comfy-run job.json" } }), undefined);
	assert.equal(JSON.parse(readFileSync(claim, "utf8")).sessionId, "axon:p-1");
	assert.equal(existsSync(`${claim}.taking`), false);
	await t.fire("session_shutdown");
	assert.equal(existsSync(claim), false);
});
