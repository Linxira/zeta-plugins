import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import bilibiliLivePlugin, {
	COMMAND_NAME,
	DIGEST_TOOL,
	EVENTS_TOOL,
	LIVE_PAGE,
	NORMALIZE_TOOL,
	SEND_TOOL,
	STATUS_TOOL,
	createBilibiliLivePlugin,
	type BilibiliLiveOptions,
} from "../index.ts";
import {
	SEND_GRANT,
	createKeywordModerationHook,
	type BilibiliConnectorAdapter,
	type ModerationHook,
	type OutboundRequest,
} from "../core.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const FIXTURES = JSON.parse(fs.readFileSync(path.join(ROOT, "test/fixtures/events.json"), "utf8")) as Record<
	string,
	Record<string, unknown>
>;
const FIXED_NOW = 1_700_000_000_000;

function readJson<T>(relative: string): T {
	return JSON.parse(fs.readFileSync(path.join(ROOT, relative), "utf8")) as T;
}

function clone<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

interface FakeTool {
	name: string;
	approval?: string;
	parameters?: unknown;
	execute: (
		callId: string,
		params: Record<string, unknown>,
		signal: unknown,
		onUpdate: unknown,
		ctx: unknown,
	) => Promise<{ content: Array<{ type: string; text: string }>; details?: Record<string, unknown> }>;
}

interface Notification {
	message: string;
	level?: string;
}

function fakeHost() {
	const tools = new Map<string, FakeTool>();
	const commands = new Map<string, { description?: string; handler: (args: string, ctx: unknown) => Promise<void> }>();
	const string = (options?: Record<string, unknown>) => ({ type: "string", ...options });
	const number = (options?: Record<string, unknown>) => ({ type: "number", ...options });
	const optional = (schema: unknown) => ({ ...(schema as Record<string, unknown>), optional: true });
	const api = {
		typebox: {
			Type: {
				Object: (shape: unknown) => shape,
				String: string,
				Number: number,
				Optional: optional,
			},
		},
		registerTool: (tool: FakeTool) => {
			tools.set(tool.name, tool);
		},
		registerCommand: (
			name: string,
			command: { description?: string; handler: (args: string, ctx: unknown) => Promise<void> },
		) => {
			commands.set(name, command);
		},
	};
	return {
		api: api as unknown as Parameters<typeof createBilibiliLivePlugin>[0],
		tools,
		commands,
	};
}

function toolContext(translate?: (key: string, fallback?: string) => string) {
	return {
		t: translate ?? ((key: string, fallback?: string) => fallback ?? key),
	};
}

function commandContext(notifications: Notification[], translate?: (key: string, fallback?: string) => string) {
	return {
		t: translate ?? ((key: string, fallback?: string) => fallback ?? key),
		ui: {
			notify(message: string, level?: "info" | "warning" | "error") {
				notifications.push({ message, level });
			},
		},
	};
}

function mockAdapter(options: { grants?: boolean; pushFixtures?: boolean } = {}) {
	const state = {
		subscribed: 0,
		disposed: 0,
		replyCalls: [] as Array<{ request: OutboundRequest; roomId: string }>,
		danmakuCalls: [] as Array<{ request: OutboundRequest; roomId: string }>,
	};
	const adapter: BilibiliConnectorAdapter = {
		...(options.grants !== undefined ? { hasGrant: (scope: string) => options.grants === true && scope === SEND_GRANT } : {}),
		subscribe(onEvent) {
			state.subscribed += 1;
			if (options.pushFixtures !== false) {
				for (const fixture of Object.values(FIXTURES)) onEvent(clone(fixture));
			}
			return () => {
				state.disposed += 1;
			};
		},
		sendReply(request, context) {
			state.replyCalls.push({ request: clone(request), roomId: context.roomId });
			return Object.assign({ id: "sent-reply-1", timestamp: FIXED_NOW }, {
				cookie: "SESSDATA=ADAPTER_SECRET",
			});
		},
		sendDanmaku(request, context) {
			state.danmakuCalls.push({ request: clone(request), roomId: context.roomId });
			return { id: "sent-danmaku-1", timestamp: FIXED_NOW };
		},
	};
	return { adapter, state };
}

async function runTool(
	tools: Map<string, FakeTool>,
	name: string,
	params: Record<string, unknown> = {},
	translate?: (key: string, fallback?: string) => string,
) {
	const tool = tools.get(name);
	if (!tool) throw new Error(`tool not registered: ${name}`);
	return tool.execute("call-1", params, undefined, undefined, toolContext(translate));
}

describe("manifest, locales, and page", () => {
	const pkg = readJson<{
		name?: string;
		version?: string;
		type?: string;
		zeta?: { version?: string; extensions?: string[]; locales?: Record<string, string> };
	}>("package.json");
	const plugin = readJson<{
		id?: string;
		name?: string;
		category?: string;
		official?: boolean;
		ui?: { panels?: Array<{ id: string; kind: string; source?: { tool?: string }; columns?: string[]; entry?: string }> };
	}>("plugin.json");

	test("package manifest is a self-contained Zeta plugin", () => {
		expect(pkg.name).toBe("@linxiraos/zeta-plugin-bilibili-live");
		expect(pkg.version).toBe("0.0.1");
		expect(pkg.type).toBe("module");
		expect(pkg.zeta?.version).toBe("1.0.0");
		expect(pkg.zeta?.extensions).toEqual(["./index.ts"]);
		expect(pkg.zeta?.locales).toEqual({ en: "locales/en.json", zh: "locales/zh.json" });
		for (const entry of [...(pkg.zeta?.extensions ?? []), ...Object.values(pkg.zeta?.locales ?? {})]) {
			expect(fs.existsSync(path.join(ROOT, entry))).toBe(true);
		}
	});

	test("plugin catalogue declares official panels that point at registered tools and the page", () => {
		expect(plugin.id).toBe("bilibili-live");
		expect(plugin.official).toBe(true);
		expect(plugin.category).toBe("live");
		const panels = plugin.ui?.panels ?? [];
		const statusPanel = panels.find(panel => panel.id === "status");
		const eventsPanel = panels.find(panel => panel.id === "events");
		const htmlPanel = panels.find(panel => panel.kind === "html");
		expect(statusPanel?.kind).toBe("list");
		expect(statusPanel?.source?.tool).toBe(STATUS_TOOL);
		expect(statusPanel?.columns).toEqual(["field", "value"]);
		expect(eventsPanel?.kind).toBe("list");
		expect(eventsPanel?.source?.tool).toBe(EVENTS_TOOL);
		expect(eventsPanel?.columns).toEqual(["seq", "kind", "user", "content"]);
		expect(htmlPanel?.entry).toBe(LIVE_PAGE);
		expect(fs.existsSync(path.join(ROOT, LIVE_PAGE))).toBe(true);
	});

	test("en and zh catalogues have identical non-empty keys", () => {
		const en = readJson<Record<string, string>>("locales/en.json");
		const zh = readJson<Record<string, string>>("locales/zh.json");
		expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
		for (const [key, value] of Object.entries({ ...en, ...zh })) {
			expect(typeof value).toBe("string");
			expect(value.trim().length, `${key} is empty`).toBeGreaterThan(0);
		}
	});

	test("page is self-contained with no CDN or network calls", () => {
		const html = fs.readFileSync(path.join(ROOT, LIVE_PAGE), "utf8");
		expect(html).not.toContain("http://");
		expect(html).not.toContain("https://");
		expect(html).not.toContain("<script src");
		expect(html).not.toContain("fetch(");
		expect(html).not.toContain("XMLHttpRequest");
		expect(html).toContain("__zetaPage");
		expect(html).toContain("callTool");
		expect(html).toContain("bilibili_live_status");
		expect(html).toContain("bilibili_live_events");
	});
});

describe("extension registration and offline behaviour", () => {
	test("default factory registers tools, command, and stays offline", async () => {
		const host = fakeHost();
		bilibiliLivePlugin(host.api);
		expect([...host.tools.keys()].sort()).toEqual(
			[DIGEST_TOOL, EVENTS_TOOL, NORMALIZE_TOOL, SEND_TOOL, STATUS_TOOL].sort(),
		);
		expect([...host.commands.keys()]).toEqual([COMMAND_NAME]);
		expect(host.tools.get(STATUS_TOOL)?.approval).toBe("read");
		expect(host.tools.get(EVENTS_TOOL)?.approval).toBe("read");
		expect(host.tools.get(DIGEST_TOOL)?.approval).toBe("read");
		expect(host.tools.get(NORMALIZE_TOOL)?.approval).toBe("read");
		expect(host.tools.get(SEND_TOOL)?.approval).toBe("exec");

		const status = await runTool(host.tools, STATUS_TOOL);
		expect(status.details?.ok).toBe(true);
		expect(status.details?.connection).toBe("none");
		expect(status.details?.grants).toEqual({ externalSend: false });
		expect(status.details?.queue).toEqual({ size: 0, maxSize: 200, dropped: 0 });
		const rows = status.details?.rows as Array<{ field: string; value: string }>;
		expect(rows.find(row => row.field === "Connector")?.value).toBe("No host connector");
		expect(rows.find(row => row.field === "External send grant")?.value).toBe("no");
	});

	test("localizes status rows through ctx.t", async () => {
		const host = fakeHost();
		const zh = readJson<Record<string, string>>("locales/zh.json");
		createBilibiliLivePlugin(host.api, { roomId: "12345", now: () => FIXED_NOW });
		const status = await runTool(host.tools, STATUS_TOOL, {}, (key, fallback) => zh[key] ?? fallback ?? key);
		const rows = status.details?.rows as Array<{ field: string; value: string }>;
		expect(rows.find(row => row.field === zh["field.room"])?.value).toBe("12345");
		expect(rows.find(row => row.field === zh["field.grant"])?.value).toBe(zh["value.no"]);
	});

	test("subscribes to Host connector callbacks and exposes normalized events", async () => {
		const host = fakeHost();
		const { adapter, state } = mockAdapter();
		const controller = createBilibiliLivePlugin(host.api, {
			roomId: "12345",
			adapter,
			hostGrants: ["external.send"],
			now: () => FIXED_NOW,
		});
		expect(state.subscribed).toBe(1);
		expect(controller.pipeline.cursor).toBe(5);

		const events = await runTool(host.tools, EVENTS_TOOL, {});
		expect(events.details?.ok).toBe(true);
		expect(events.details?.cursor).toBe(5);
		expect(events.details?.reset).toBe(false);
		expect(events.details?.truncated).toBe(false);
		const list = events.details?.events as Array<{ seq: number; kind: string; content: string }>;
		expect(list.map(event => event.kind)).toEqual([
			"danmaku",
			"super_chat",
			"gift",
			"member",
			"room_status",
		]);
		expect(list[2].content).toBe("sent Starlight Parcel x3");
		const rows = events.details?.rows as Array<Record<string, unknown>>;
		expect(rows[0]).toEqual({ seq: 1, kind: "danmaku", user: "alice", content: "hello from fixture" });

		const afterCursor = await runTool(host.tools, EVENTS_TOOL, { since: 3, limit: 2 });
		const afterList = afterCursor.details?.events as Array<{ seq: number }>;
		expect(afterList.map(event => event.seq)).toEqual([4, 5]);
		const digest = await runTool(host.tools, DIGEST_TOOL, {});
		expect(digest.details?.ok).toBe(true);
		const digestPayload = digest.details?.digest as {
			window: { count: number; toSeq: number };
			counts: Record<string, number>;
			highlights: Array<{ kind: string }>;
			questions: Array<unknown>;
			topics: Array<unknown>;
		};
		expect(digestPayload.window).toMatchObject({ count: 5, toSeq: 5 });
		expect(digestPayload.counts).toMatchObject({ danmaku: 1, super_chat: 1, gift: 1, member: 1, room_status: 1 });
		expect(digestPayload.highlights.map(item => item.kind)).toEqual(["super_chat", "gift", "member"]);
		expect(Array.isArray(digestPayload.questions)).toBe(true);
		expect(Array.isArray(digestPayload.topics)).toBe(true);

		const status = await runTool(host.tools, STATUS_TOOL, {});
		expect(status.details?.connection).toBe("host-adapter");
		expect(status.details?.grants).toEqual({ externalSend: true });
		expect((status.details?.room as { liveStatus: string }).liveStatus).toBe("live");
		const statusRows = status.details?.rows as Array<{ field: string; value: string }>;
		expect(statusRows.find(row => row.field === "Live status")?.value).toBe("live");
		expect(statusRows.find(row => row.field === "External send grant")?.value).toBe("yes");

		controller.dispose();
		expect(state.disposed).toBe(1);
		controller.dispose();
		expect(state.disposed).toBe(1);
	});

	test("ingest callback handles Host pushed events directly", () => {
		const host = fakeHost();
		const controller = createBilibiliLivePlugin(host.api, {
			roomId: "12345",
			rateLimit: false,
			now: () => FIXED_NOW,
		});
		const result = controller.ingest(clone(FIXTURES.danmaku));
		expect(result.status).toBe("accepted");
		expect(controller.pipeline.cursor).toBe(1);
	});

	test("normalize tool parses raw JSON without enqueueing", async () => {
		const host = fakeHost();
		const controller = createBilibiliLivePlugin(host.api, {
			roomId: "12345",
			rateLimit: false,
			now: () => FIXED_NOW,
		});
		const ok = await runTool(host.tools, NORMALIZE_TOOL, { event: JSON.stringify(FIXTURES.gift) });
		expect(ok.details?.ok).toBe(true);
		const event = ok.details?.event as Record<string, unknown>;
		expect(event.kind).toBe("gift");
		expect(event.price).toBe(15);
		expect(controller.pipeline.cursor).toBe(0);

		const badJson = await runTool(host.tools, NORMALIZE_TOOL, { event: "{not json" });
		expect(badJson.details?.ok).toBe(false);
		expect(badJson.details?.code).toBe("invalid-input");

		const malformed = await runTool(host.tools, NORMALIZE_TOOL, {
			event: JSON.stringify({ kind: "danmaku", user: { name: "a" } }),
		});
		expect(malformed.details?.ok).toBe(false);
		expect(malformed.details?.code).toBe("missing-field");

		const blockedHost = fakeHost();
		createBilibiliLivePlugin(blockedHost.api, {
			roomId: "12345",
			moderationHooks: [createKeywordModerationHook(["forbidden"], { action: "block", reason: "policy" })],
			now: () => FIXED_NOW,
		});
		const blocked = await runTool(blockedHost.tools, NORMALIZE_TOOL, {
			event: JSON.stringify({
				kind: "danmaku",
				roomId: "12345",
				user: { name: "alice" },
				content: "forbidden content",
			}),
		});
		expect(blocked.details?.ok).toBe(false);
		expect(blocked.details?.code).toBe("blocked");
		expect(blocked.details?.reasons).toEqual(["policy"]);
	});
});

describe("grant-gated send tool", () => {
	test("explicitly denies send and reply without external.send", async () => {
		const host = fakeHost();
		const { adapter, state } = mockAdapter({ grants: false, pushFixtures: false });
		createBilibiliLivePlugin(host.api, {
			roomId: "12345",
			adapter,
			now: () => FIXED_NOW,
		});
		for (const params of [
			{ mode: "reply", content: "hello", replyTo: "dm-1" },
			{ mode: "danmaku", content: "hello chat" },
			// Arguments/prompt text can never grant permissions.
			{ mode: "reply", content: "hello", grant: true, authorized: true, hostGrants: ["external.send"] },
		]) {
			const result = await runTool(host.tools, SEND_TOOL, params);
			expect(result.details?.ok).toBe(false);
			expect(result.details?.denied).toBe(true);
			expect(result.details?.code).toBe("grant-required");
			expect(result.details?.requiredGrant).toBe(SEND_GRANT);
			expect(result.content[0].text).toContain("external.send");
		}
		expect(state.replyCalls).toEqual([]);
		expect(state.danmakuCalls).toEqual([]);
	});

	test("allows send when the Host grants external.send", async () => {
		const host = fakeHost();
		const { adapter, state } = mockAdapter({ grants: false, pushFixtures: false });
		createBilibiliLivePlugin(host.api, {
			roomId: "12345",
			adapter,
			hostGrants: ["external.send"],
			now: () => FIXED_NOW,
		});
		const reply = await runTool(host.tools, SEND_TOOL, {
			mode: "reply",
			content: "thanks for watching",
			replyTo: "dm-1",
		});
		expect(reply.details?.ok).toBe(true);
		expect(reply.details?.mode).toBe("reply");
		expect(reply.details?.receipt).toEqual({ id: "sent-reply-1", timestamp: FIXED_NOW });
		expect(reply.content[0].text).toBe("Sent (reply).");
		expect(JSON.stringify(reply)).not.toContain("ADAPTER_SECRET");
		expect(state.replyCalls).toEqual([
			{
				request: { mode: "reply", content: "thanks for watching", replyTo: "dm-1" },
				roomId: "12345",
			},
		]);

		const danmaku = await runTool(host.tools, SEND_TOOL, { mode: "danmaku", content: "hello everyone" });
		expect(danmaku.details?.ok).toBe(true);
		expect(danmaku.details?.mode).toBe("danmaku");
		expect(state.danmakuCalls).toEqual([
			{ request: { mode: "danmaku", content: "hello everyone" }, roomId: "12345" },
		]);
	});

	test("allows send when adapter.hasGrant returns true", async () => {
		const host = fakeHost();
		const { adapter, state } = mockAdapter({ grants: true, pushFixtures: false });
		createBilibiliLivePlugin(host.api, {
			roomId: "12345",
			adapter,
			now: () => FIXED_NOW,
		});
		const result = await runTool(host.tools, SEND_TOOL, { mode: "danmaku", content: "adapter grant" });
		expect(result.details?.ok).toBe(true);
		expect(state.danmakuCalls.length).toBe(1);
	});

	test("denies when adapter.hasGrant is false or missing", async () => {
		const host = fakeHost();
		const { adapter, state } = mockAdapter({ grants: false, pushFixtures: false });
		createBilibiliLivePlugin(host.api, { roomId: "12345", adapter, now: () => FIXED_NOW });
		const result = await runTool(host.tools, SEND_TOOL, { mode: "reply", content: "denied" });
		expect(result.details?.denied).toBe(true);
		expect(state.replyCalls).toEqual([]);
	});

	test("validates outbound content and applies moderation hooks", async () => {
		const host = fakeHost();
		const { adapter, state } = mockAdapter({ grants: false, pushFixtures: false });
		const hooks: ModerationHook[] = [
			createKeywordModerationHook(["forbidden"], { action: "block", reason: "policy" }),
			createKeywordModerationHook(["classified"], { action: "redact", replacement: "[removed]" }),
		];
		createBilibiliLivePlugin(host.api, {
			roomId: "12345",
			adapter,
			hostGrants: ["external.send"],
			moderationHooks: hooks,
			now: () => FIXED_NOW,
		});

		const empty = await runTool(host.tools, SEND_TOOL, { mode: "reply", content: "   " });
		expect(empty.details?.ok).toBe(false);
		expect(empty.details?.code).toBe("empty");

		const long = await runTool(host.tools, SEND_TOOL, { mode: "reply", content: "x".repeat(600) });
		expect(long.details?.ok).toBe(false);
		expect(long.details?.code).toBe("too-long");

		const badMode = await runTool(host.tools, SEND_TOOL, { mode: "whisper", content: "hi" });
		expect(badMode.details?.ok).toBe(false);
		expect(badMode.details?.code).toBe("invalid-mode");

		const badReply = await runTool(host.tools, SEND_TOOL, {
			mode: "reply",
			content: "hi",
			replyTo: "bad reply target!",
		});
		expect(badReply.details?.ok).toBe(false);
		expect(badReply.details?.code).toBe("invalid-reply-to");

		const blocked = await runTool(host.tools, SEND_TOOL, { mode: "reply", content: "forbidden content" });
		expect(blocked.details?.ok).toBe(false);
		expect(blocked.details?.code).toBe("blocked");
		expect(state.replyCalls).toEqual([]);

		const redacted = await runTool(host.tools, SEND_TOOL, { mode: "reply", content: "classified news" });
		expect(redacted.details?.ok).toBe(true);
		expect(redacted.details?.redacted).toBe(true);
		expect(state.replyCalls.at(-1)?.request.content).toBe("[removed]");
	});
});

describe("slash command", () => {
	test("status, events, normalize, and send subcommands", async () => {
		const host = fakeHost();
		const { adapter, state } = mockAdapter({ pushFixtures: true });
		createBilibiliLivePlugin(host.api, {
			roomId: "12345",
			adapter,
			hostGrants: ["external.send"],
			now: () => FIXED_NOW,
		});
		const command = host.commands.get(COMMAND_NAME);
		expect(command).toBeDefined();

		const statusNotifications: Notification[] = [];
		await command!.handler("status", commandContext(statusNotifications));
		expect(statusNotifications).toHaveLength(1);
		expect(statusNotifications[0].message).toContain("room=12345");
		expect(statusNotifications[0].message).toContain("cursor=5");
		expect(statusNotifications[0].message).toContain("queued=5/200");
		expect(statusNotifications[0].message).toContain("grant=yes");

		const eventNotifications: Notification[] = [];
		await command!.handler("events 2", commandContext(eventNotifications));
		expect(eventNotifications.map(item => item.message)).toEqual([
			"#3 [gift] carol: sent Starlight Parcel x3",
			"#4 [member] dave: Captain x1",
			"#5 [room_status] Fixture stream",
		]);

		const normalizeNotifications: Notification[] = [];
		await command!.handler(
			`normalize ${JSON.stringify(FIXTURES.danmaku)}`,
			commandContext(normalizeNotifications),
		);
		expect(normalizeNotifications[0].message).toBe("Normalized danmaku event.");

		const invalidNotifications: Notification[] = [];
		await command!.handler("normalize {oops", commandContext(invalidNotifications));
		expect(invalidNotifications[0].message).toBe("Event is not valid JSON.");
		expect(invalidNotifications[0].level).toBe("warning");

		const sendNotifications: Notification[] = [];
		await command!.handler("send reply hello viewer", commandContext(sendNotifications));
		expect(sendNotifications[0].message).toBe("Sent (reply).");
		expect(sendNotifications[0].level).toBe("info");
		expect(state.replyCalls.at(-1)).toEqual({
			request: { mode: "reply", content: "hello viewer" },
			roomId: "12345",
		});

		const unknownNotifications: Notification[] = [];
		await command!.handler("bogus", commandContext(unknownNotifications));
		expect(unknownNotifications[0].message).toContain("Unknown subcommand: bogus");
		expect(unknownNotifications[0].level).toBe("warning");
	});

	test("send subcommand is denied without grant and never calls adapter", async () => {
		const host = fakeHost();
		const { adapter, state } = mockAdapter({ grants: false, pushFixtures: false });
		createBilibiliLivePlugin(host.api, { roomId: "12345", adapter, now: () => FIXED_NOW });
		const command = host.commands.get(COMMAND_NAME)!;
		const notifications: Notification[] = [];
		await command.handler("send reply hello", commandContext(notifications));
		expect(notifications[0].message).toContain("external.send");
		expect(notifications[0].level).toBe("warning");
		expect(state.replyCalls).toEqual([]);
	});

	test("events subcommand reports empty stream", async () => {
		const host = fakeHost();
		createBilibiliLivePlugin(host.api, { now: () => FIXED_NOW });
		const command = host.commands.get(COMMAND_NAME)!;
		const notifications: Notification[] = [];
		await command.handler("events", commandContext(notifications));
		expect(notifications[0].message).toBe("No live events yet.");
	});
});

describe("source hygiene", () => {
	test("index and core contain no network, filesystem, or credential access", () => {
		const indexSource = fs.readFileSync(path.join(ROOT, "index.ts"), "utf8");
		const coreSource = fs.readFileSync(path.join(ROOT, "core.ts"), "utf8");
		for (const source of [indexSource, coreSource]) {
			expect(source).not.toMatch(/\bfetch\s*\(/);
			expect(source).not.toMatch(/new\s+WebSocket/);
			expect(source).not.toMatch(/XMLHttpRequest/);
			expect(source).not.toMatch(/\bprocess\.env\b/);
			expect(source).not.toMatch(/from\s+["']node:/);
		}
		const externalImports = [...indexSource.matchAll(/from\s+["']([^"']+)["']/g)].map(match => match[1]);
		expect([...new Set(externalImports)].sort()).toEqual(["./core.ts", "@linxiraos/zeta"]);
		expect(coreSource).not.toMatch(/^\s*import\s/m);
	});
});
