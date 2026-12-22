import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import personaRoleplayPlugin, {
	COMMAND_NAME,
	DECIDE_TOOL,
	MAX_BATCH_MESSAGES,
	PLUGIN_TOOLS,
	STATUS_TOOL,
	configurePersonaRoleplay,
	createPersonaRoleplayExtension,
	getPersonaRoleplayHostConfig,
	type RoleplayEngine,
} from "../index.ts";

const ROOT = path.resolve(import.meta.dir, "..");

function readJson<T>(relative: string): T {
	return JSON.parse(fs.readFileSync(path.join(ROOT, relative), "utf8")) as T;
}

const en = readJson<Record<string, string>>("locales/en.json");
const zh = readJson<Record<string, string>>("locales/zh.json");

interface ToolResultLike {
	content: Array<{ type: string; text: string }>;
	details: Record<string, unknown>;
	isError?: boolean;
}

interface ToolDefLike {
	name: string;
	label?: string;
	description?: string;
	approval?: string;
	parameters?: unknown;
	execute: (
		callId: string,
		params: unknown,
		signal: unknown,
		onUpdate: unknown,
		ctx: unknown,
	) => Promise<ToolResultLike>;
}

interface CommandDefLike {
	description?: string;
	handler: (args: string, ctx: unknown) => Promise<void>;
}

interface FakeHost {
	api: never;
	tools: Map<string, ToolDefLike>;
	commands: Map<string, CommandDefLike>;
}

function fakeHost(): FakeHost {
	const tools = new Map<string, ToolDefLike>();
	const commands = new Map<string, CommandDefLike>();
	const string = (options?: Record<string, unknown>) => ({ type: "string", ...options });
	const boolean = (options?: Record<string, unknown>) => ({ type: "boolean", ...options });
	const number = (options?: Record<string, unknown>) => ({ type: "number", ...options });
	const any = (options?: Record<string, unknown>) => ({ type: "any", ...options });
	const optional = (schema: unknown) => ({ optional: true, schema });
	const array = (items: unknown, options?: Record<string, unknown>) => ({ type: "array", items, ...options });
	const typeboxType = {
		Object: (shape: unknown) => shape,
		String: string,
		Boolean: boolean,
		Number: number,
		Any: any,
		Optional: optional,
		Array: array,
	};
	const api = {
		typebox: { Type: typeboxType },
		registerTool: (tool: ToolDefLike) => {
			tools.set(tool.name, tool);
		},
		registerCommand: (name: string, command: CommandDefLike) => {
			commands.set(name, command);
		},
	};
	return { api: api as never, tools, commands };
}

function makeCtx() {
	const notifications: Array<{ message: string; level?: string }> = [];
	return {
		ui: {
			notify: (message: string, level?: string) => {
				notifications.push({ message, ...(level !== undefined ? { level } : {}) });
			},
		},
		t: (key: string, fallback?: string) => en[key] ?? fallback ?? key,
		notifications,
	};
}

async function callTool(
	host: FakeHost,
	name: string,
	params: Record<string, unknown>,
	ctx: unknown,
): Promise<ToolResultLike> {
	const tool = host.tools.get(name);
	expect(tool).toBeDefined();
	const result = await tool!.execute("call-1", params, undefined, undefined, ctx);
	expect(JSON.parse(result.content[0]!.text)).toEqual(result.details as Record<string, unknown>);
	return result;
}

async function runCommand(host: FakeHost, args: string, ctx: unknown): Promise<void> {
	const command = host.commands.get(COMMAND_NAME);
	expect(command).toBeDefined();
	await command!.handler(args, ctx);
}

function placeholders(value: string): string[] {
	return [...value.matchAll(/\{([a-z_]+)\}/g)].map(match => match[1] ?? "").sort();
}

interface DecisionLike {
	valid: boolean;
	action: string;
	reason: string;
	priority: number;
	delayMs: number;
	probability: number;
	debtBefore: number;
	debtAfter: number;
	roundsUsed: number;
	allowance: number;
	quote: unknown;
	style: unknown;
	batch: { count: number; firstAt: number; lastAt: number; textPreview: string };
	mood: unknown;
	trigger: string;
	mode: string;
	at: number;
}

/** Narrow an ok tool result to the documented decision shape. */
function decisionOf(result: ToolResultLike): DecisionLike {
	expect(result.isError).toBeUndefined();
	const decision = result.details.decision;
	expect(decision).toBeDefined();
	// Tool contract: ok responses always carry the engine RoleplayDecision.
	return decision as DecisionLike;
}

describe("manifest, package and locale contract", () => {
	test("declares the plugin package and catalogue metadata", () => {
		const pkg = readJson<{
			name: string;
			version: string;
			description: string;
			type: string;
			license: string;
			zeta: { version: string; extensions: string[]; locales: Record<string, string> };
			scripts: Record<string, string>;
		}>("package.json");
		expect(pkg.name).toBe("@linxiraos/zeta-plugin-persona-roleplay");
		expect(pkg.version).toBe("0.0.1");
		expect(pkg.type).toBe("module");
		expect(pkg.license).toBe("MIT");
		expect(pkg.description.length).toBeGreaterThan(0);
		expect(pkg.zeta.version).toBe("1.0.0");
		expect(pkg.zeta.extensions).toEqual(["./index.ts"]);
		expect(pkg.zeta.locales).toEqual({ en: "locales/en.json", zh: "locales/zh.json" });
		expect(pkg.scripts.test).toBe("bun test");
		for (const file of Object.values(pkg.zeta.locales)) {
			expect(fs.existsSync(path.join(ROOT, file))).toBe(true);
		}

		const manifest = readJson<{
			id: string;
			name: string;
			description: string;
			category: string;
			official: boolean;
		}>("plugin.json");
		expect(manifest.id).toBe("persona-roleplay");
		expect(manifest.name.length).toBeGreaterThan(0);
		expect(manifest.description.length).toBeGreaterThan(0);
		expect(manifest.category).toBe("roleplay");
		expect(manifest.official).toBe(true);

		for (const file of ["index.ts", "src/roleplay.ts", "README.md", "test/roleplay.test.ts", "test/plugin.test.ts"]) {
			expect(fs.existsSync(path.join(ROOT, file)), file).toBe(true);
		}
	});

	test("en and zh catalogues are key-identical with non-empty values", () => {
		expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
		for (const [key, value] of Object.entries({ ...en, ...zh })) {
			expect(typeof value, key).toBe("string");
			expect(value.trim().length, `${key} is empty`).toBeGreaterThan(0);
		}
		for (const key of [
			"blocked.host_config",
			"error.permission_denied",
			"error.invalid_input",
			"error.invalid_messages",
			"error.batch_too_large",
			"command.status",
			"command.decision",
			"reason.mention",
			"reason.debt_repayment",
			"reason.silent_check_wait",
			"label.none",
		]) {
			expect(en[key], key).toBeDefined();
			expect(zh[key], key).toBeDefined();
		}
		for (const key of Object.keys(en)) {
			expect(placeholders(en[key] ?? ""), key).toEqual(placeholders(zh[key] ?? ""));
		}
	});

	test("README documents the policy and the no-model boundary", () => {
		const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
		expect(readme.length).toBeGreaterThan(500);
		expect(readme).toContain("persona_roleplay_decide");
		expect(readme).toContain("quoteProbability");
		expect(readme).toContain("batch_too_large");
		expect(readme.toLowerCase()).toContain("does not generate text");
	});
});

describe("tools and command registration", () => {
	test("registers status (read) and decide (write) tools plus the command", () => {
		const host = fakeHost();
		const engine = createPersonaRoleplayExtension(host.api, {
			config: { frequency: 0, mode: "stream", cadence: "steady" },
			now: () => 0,
			rng: () => 0.99,
		});
		expect(typeof engine.ingest).toBe("function");
		expect([...host.tools.keys()].sort()).toEqual([...PLUGIN_TOOLS].sort());
		expect(host.tools.get(STATUS_TOOL)?.approval).toBe("read");
		expect(host.tools.get(DECIDE_TOOL)?.approval).toBe("write");
		expect(host.commands.has(COMMAND_NAME)).toBe(true);
	});

	test("status exposes state, config, capabilities and blocked host config", async () => {
		const host = fakeHost();
		createPersonaRoleplayExtension(host.api, {
			config: { frequency: 0, mode: "stream" },
			now: () => 0,
			rng: () => 0.99,
		});
		const ctx = makeCtx();
		const result = await callTool(host, STATUS_TOOL, {}, ctx);
		expect(result.isError).toBeUndefined();
		expect(result.details.ok).toBe(true);
		expect(result.details.plugin).toBe("persona-roleplay");
		const state = result.details.state as {
			mode: string;
			config: { frequency: number };
			pending: { count: number };
			debt: number;
		};
		expect(state.mode).toBe("stream");
		expect(state.config.frequency).toBe(0);
		expect(state.pending.count).toBe(0);
		expect(state.debt).toBe(0);
		const capabilities = result.details.capabilities as Record<string, boolean>;
		expect(capabilities.network).toBe(false);
		expect(capabilities.filesystem).toBe(false);
		expect(capabilities.modelCalls).toBe(false);
		expect(capabilities.textGeneration).toBe(false);
		expect(capabilities.hostOnlyConfig).toBe(true);
		const blocked = result.details.blockedCapabilities as Array<{ id: string }>;
		expect(blocked.map(entry => entry.id)).toContain("host_config");
	});

	test("decide returns mention, wait and invalid outcomes", async () => {
		const host = fakeHost();
		let clock = 0;
		createPersonaRoleplayExtension(host.api, {
			config: { frequency: 0, cadence: "steady" },
			now: () => clock,
			rng: () => 0.99,
		});
		const ctx = makeCtx();

		const mention = await callTool(host, DECIDE_TOOL, { text: "hello", mention: true }, ctx);
		expect(mention.isError).toBeUndefined();
		const mentionDecision = mention.details.decision as {
			action: string;
			reason: string;
			probability: number;
			delayMs: number;
		};
		expect(mentionDecision.action).toBe("speak");
		expect(mentionDecision.reason).toBe("mention");
		expect(mentionDecision.probability).toBe(1);
		expect(mentionDecision.delayMs).toBe(0);

		const wait = await callTool(host, DECIDE_TOOL, { text: "world" }, ctx);
		const waitDecision = wait.details.decision as { action: string; reason: string; delayMs: number };
		expect(waitDecision.action).toBe("wait");
		expect(waitDecision.reason).toBe("debounce");
		expect(waitDecision.delayMs).toBe(2400);

		clock = 2400;
		const timed = await callTool(host, DECIDE_TOOL, { text: "later", trigger: "timed_wait" }, ctx);
		const timedDecision = timed.details.decision as { action: string; reason: string };
		expect(timedDecision.action).toBe("wait");
		expect(timedDecision.reason).toBe("timed_wait");

		const empty = await callTool(host, DECIDE_TOOL, { text: "   " }, ctx);
		expect(empty.isError).toBe(true);
		expect(empty.details.code).toBe("invalid_input");

		const invalidTrigger = await callTool(host, DECIDE_TOOL, { text: "hi", trigger: "bogus" }, ctx);
		expect(invalidTrigger.isError).toBe(true);
		expect(invalidTrigger.details.code).toBe("invalid_trigger");
	});

	test("tool arguments cannot widen host-only configuration", async () => {
		const host = fakeHost();
		const engine = createPersonaRoleplayExtension(host.api, {
			config: { frequency: 0, maxSegments: 1 },
			now: () => 0,
			rng: () => 0.99,
		});
		const ctx = makeCtx();
		for (const params of [
			{ text: "hi", frequency: 1 },
			{ text: "hi", mode: "stream" },
			{ text: "hi", config: { frequency: 1 } },
			{ text: "hi", nested: { maxSegments: 3 } },
			{ text: "hi", now: () => 10 },
			{ messages: [{ id: "m1", text: "hi", mode: "stream" }] },
		]) {
			const result = await callTool(host, DECIDE_TOOL, params, ctx);
			expect(result.isError).toBe(true);
			expect(result.details.code).toBe("permission_denied");
			expect(result.details.field).toBeDefined();
		}
		expect(engine.config.frequency).toBe(0);
		expect(engine.config.maxSegments).toBe(1);

		const status = await callTool(host, STATUS_TOOL, { config: { frequency: 1 } }, ctx);
		expect(status.isError).toBe(true);
		expect(status.details.code).toBe("permission_denied");
	});
});

describe("batch decide input", () => {
	test("ingests a batch, dedupes ids and appends a trailing text", async () => {
		const host = fakeHost();
		const engine = createPersonaRoleplayExtension(host.api, {
			config: { frequency: 0, cadence: "steady" },
			now: () => 0,
			rng: () => 0.99,
		});
		const ctx = makeCtx();

		const first = await callTool(
			host,
			DECIDE_TOOL,
			{
				messages: [
					{ id: "a", text: "one", userName: "Alice" },
					{ id: "b", text: "two" },
				],
			},
			ctx,
		);
		expect(first.isError).toBeUndefined();
		expect(first.details.ingested).toEqual({ accepted: 2, duplicates: 0, invalid: 0, dropped: 0 });
		const firstDecision = decisionOf(first);
		expect(firstDecision.action).toBe("wait");
		expect(firstDecision.reason).toBe("debounce");
		expect(firstDecision.batch.count).toBe(2);

		const second = await callTool(
			host,
			DECIDE_TOOL,
			{
				messages: [
					{ id: "a", text: "one again" },
					{ id: "c", text: "three" },
				],
				text: "four",
			},
			ctx,
		);
		expect(second.isError).toBeUndefined();
		expect(second.details.ingested).toEqual({ accepted: 2, duplicates: 1, invalid: 0, dropped: 0 });
		const secondDecision = decisionOf(second);
		expect(secondDecision.batch.count).toBe(4);
		expect(engine.getState().pending.count).toBe(4);
	});

	test("dedupes repeated ids inside one batch", async () => {
		const host = fakeHost();
		createPersonaRoleplayExtension(host.api, {
			config: { frequency: 0, cadence: "steady" },
			now: () => 0,
			rng: () => 0.99,
		});
		const result = await callTool(
			host,
			DECIDE_TOOL,
			{
				messages: [
					{ id: "dup", text: "one" },
					{ id: "dup", text: "two" },
				],
			},
			makeCtx(),
		);
		expect(result.details.ingested).toEqual({ accepted: 1, duplicates: 1, invalid: 0, dropped: 0 });
		const decision = decisionOf(result);
		expect(decision.batch.count).toBe(1);
	});

	test("mentions and replies inside a batch bypass debounce and the gate", async () => {
		const options = {
			config: { frequency: 0, cadence: "steady" as const },
			now: () => 0,
			rng: () => 0.99,
		};
		const mentionedHost = fakeHost();
		createPersonaRoleplayExtension(mentionedHost.api, options);
		const mentioned = await callTool(
			mentionedHost,
			DECIDE_TOOL,
			{
				messages: [
					{ id: "a", text: "hello" },
					{ id: "b", text: "hey", mentionsBot: true },
				],
			},
			makeCtx(),
		);
		const mentionDecision = decisionOf(mentioned);
		expect(mentionDecision.action).toBe("speak");
		expect(mentionDecision.reason).toBe("mention");
		expect(mentionDecision.probability).toBe(1);
		expect(mentionDecision.delayMs).toBe(0);

		const replyHost = fakeHost();
		createPersonaRoleplayExtension(replyHost.api, options);
		const replied = await callTool(
			replyHost,
			DECIDE_TOOL,
			{ messages: [{ id: "r", text: "hi", replyToBot: true }] },
			makeCtx(),
		);
		expect(decisionOf(replied).reason).toBe("mention");

		const flaggedHost = fakeHost();
		createPersonaRoleplayExtension(flaggedHost.api, options);
		const flagged = await callTool(
			flaggedHost,
			DECIDE_TOOL,
			{ messages: [{ id: "f", text: "hi" }], mention: true },
			makeCtx(),
		);
		expect(decisionOf(flagged).reason).toBe("mention");
	});

	test("rejects malformed entries without mutating engine state", async () => {
		const host = fakeHost();
		const engine = createPersonaRoleplayExtension(host.api, {
			config: { frequency: 0, cadence: "steady" },
			now: () => 0,
			rng: () => 0.99,
		});
		const ctx = makeCtx();
		const cases: Array<{ params: Record<string, unknown>; code: string }> = [
			{ params: { messages: "nope" }, code: "invalid_messages" },
			{ params: { messages: { id: "a", text: "one" } }, code: "invalid_messages" },
			{ params: { messages: [null] }, code: "invalid_messages" },
			{ params: { messages: [{ id: "", text: "one" }] }, code: "invalid_messages" },
			{ params: { messages: [{ id: "a" }] }, code: "invalid_messages" },
			{ params: { messages: [{ id: "a", text: "   " }] }, code: "invalid_messages" },
			{ params: { messages: [{ id: "a", text: 5 }] }, code: "invalid_messages" },
			{ params: {}, code: "invalid_input" },
			{ params: { messages: [] }, code: "invalid_input" },
			{ params: { text: "   " }, code: "invalid_input" },
			{ params: { text: 5 }, code: "invalid_input" },
		];
		for (const entry of cases) {
			const result = await callTool(host, DECIDE_TOOL, entry.params, ctx);
			expect(result.isError, JSON.stringify(entry.params)).toBe(true);
			expect(result.details.code, JSON.stringify(entry.params)).toBe(entry.code);
		}
		expect(engine.getState().pending.count).toBe(0);
		expect(engine.getState().messagesIngested).toBe(0);

		const invalid = await callTool(
			host,
			DECIDE_TOOL,
			{ messages: [{ id: "ok", text: "one" }, { id: "bad" }] },
			ctx,
		);
		expect(invalid.details.code).toBe("invalid_messages");
		expect(invalid.details.invalid).toEqual([{ index: 1, field: "text" }]);
		expect(engine.getState().pending.count).toBe(0);
	});

	test("rejects batches beyond the 64-message boundary", async () => {
		const host = fakeHost();
		createPersonaRoleplayExtension(host.api, {
			config: { frequency: 0, cadence: "steady" },
			now: () => 0,
			rng: () => 0.99,
		});
		const ctx = makeCtx();
		const build = (count: number, prefix: string) =>
			Array.from({ length: count }, (_, index) => ({ id: `${prefix}${index}`, text: "x" }));

		const tooMany = await callTool(host, DECIDE_TOOL, { messages: build(MAX_BATCH_MESSAGES + 1, "m") }, ctx);
		expect(tooMany.isError).toBe(true);
		expect(tooMany.details.code).toBe("batch_too_large");
		expect(tooMany.details.limit).toBe(MAX_BATCH_MESSAGES);
		expect(tooMany.details.count).toBe(MAX_BATCH_MESSAGES + 1);

		const withText = await callTool(
			host,
			DECIDE_TOOL,
			{ messages: build(MAX_BATCH_MESSAGES, "t"), text: "extra" },
			ctx,
		);
		expect(withText.isError).toBe(true);
		expect(withText.details.code).toBe("batch_too_large");
		expect(withText.details.count).toBe(MAX_BATCH_MESSAGES + 1);

		const full = await callTool(host, DECIDE_TOOL, { messages: build(MAX_BATCH_MESSAGES, "f") }, ctx);
		const decision = decisionOf(full);
		expect(decision.batch.count).toBe(MAX_BATCH_MESSAGES);
	});

	test("keeps single-text behavior and the decision shape", async () => {
		const host = fakeHost();
		let clock = 0;
		createPersonaRoleplayExtension(host.api, {
			config: { frequency: 0, cadence: "steady" },
			now: () => clock,
			rng: () => 0.99,
		});
		const ctx = makeCtx();

		const plain = await callTool(host, DECIDE_TOOL, { text: "hello" }, ctx);
		const plainDecision = decisionOf(plain);
		expect(plainDecision.action).toBe("wait");
		expect(plainDecision.reason).toBe("debounce");
		const keys = Object.keys(plainDecision);
		for (const key of [
			"valid",
			"action",
			"reason",
			"priority",
			"delayMs",
			"probability",
			"debtBefore",
			"debtAfter",
			"roundsUsed",
			"allowance",
			"quote",
			"style",
			"batch",
			"mood",
			"trigger",
			"mode",
			"at",
		]) {
			expect(keys, key).toContain(key);
		}

		const mentioned = await callTool(host, DECIDE_TOOL, { text: "hi", mention: true, replyToBot: true }, ctx);
		expect(decisionOf(mentioned).reason).toBe("mention");

		clock = 2400;
		const later = await callTool(host, DECIDE_TOOL, { text: "later", trigger: "timed_wait" }, ctx);
		expect(decisionOf(later).action).toBe("wait");
		expect(decisionOf(later).reason).toBe("timed_wait");
	});
});

describe("slash command", () => {
	test("supports status, decide, reset, help and unknown subcommands", async () => {
		const host = fakeHost();
		const engine = createPersonaRoleplayExtension(host.api, {
			config: { frequency: 0, mode: "stream", botName: "zeta" },
			now: () => 0,
			rng: () => 0.99,
		});
		const ctx = makeCtx();

		await runCommand(host, "", ctx);
		expect(ctx.notifications.at(-1)?.message).toContain("stream");
		expect(ctx.notifications.at(-1)?.message).toContain("debt");

		await runCommand(host, "decide @zeta hello", ctx);
		expect(ctx.notifications.at(-1)?.message).toContain("speak");
		expect(ctx.notifications.at(-1)?.message).toContain("mention");

		await runCommand(host, "decide hello again", ctx);
		expect(ctx.notifications.at(-1)?.message).toContain("wait");
		expect(ctx.notifications.at(-1)?.message).toContain("debounce");

		await runCommand(host, "status", ctx);
		expect(ctx.notifications.at(-1)?.message).toContain("pending: 1");

		await runCommand(host, "reset", ctx);
		expect(ctx.notifications.at(-1)?.message).toBe(en["command.reset"]);
		expect(engine.getState().pending.count).toBe(0);
		expect(engine.getState().debt).toBe(0);

		await runCommand(host, "help", ctx);
		expect(ctx.notifications.at(-1)?.message).toBe(en["command.help"]);

		await runCommand(host, "decide", ctx);
		expect(ctx.notifications.at(-1)?.message).toBe(en["command.decideUsage"]);
		expect(ctx.notifications.at(-1)?.level).toBe("warning");

		await runCommand(host, "wat", ctx);
		expect(ctx.notifications.at(-1)?.message).toContain("wat");
		expect(ctx.notifications.at(-1)?.level).toBe("warning");

		await runCommand(host, undefined as never, ctx);
		expect(ctx.notifications.at(-1)?.message).toContain("Roleplay:");
	});
});

describe("host wiring and security boundary", () => {
	test("configurePersonaRoleplay seeds the default factory", () => {
		const host = fakeHost();
		configurePersonaRoleplay({ config: { frequency: 0.25, mode: "stream" }, now: () => 1234 });
		try {
			const engine: RoleplayEngine = createPersonaRoleplayExtension(host.api);
			expect(engine.config.frequency).toBe(0.25);
			expect(engine.getState().mode).toBe("stream");
			const snapshot = getPersonaRoleplayHostConfig();
			expect(snapshot.config?.frequency).toBe(0.25);
			if (snapshot.config) snapshot.config.frequency = 1;
			expect(getPersonaRoleplayHostConfig().config?.frequency).toBe(0.25);

			const explicit = createPersonaRoleplayExtension(fakeHost().api, { config: { frequency: 0.75 } });
			expect(explicit.config.frequency).toBe(0.75);
		} finally {
			configurePersonaRoleplay({});
		}
	});

	test("the default export registers the extension", () => {
		const host = fakeHost();
		personaRoleplayPlugin(host.api);
		expect([...host.tools.keys()].sort()).toEqual([...PLUGIN_TOOLS].sort());
		expect(host.commands.has(COMMAND_NAME)).toBe(true);
	});

	test("runtime sources import no filesystem, network or model modules", () => {
		for (const relative of ["index.ts", "src/roleplay.ts"]) {
			const source = fs.readFileSync(path.join(ROOT, relative), "utf8");
			for (const pattern of [
				/node:fs/,
				/node:path/,
				/from\s+["']node:/,
				/\bfetch\s*\(/,
				/XMLHttpRequest/,
				/Bun\.file/,
				/openai/i,
				/anthropic/i,
			]) {
				expect(pattern.test(source), `${relative} matched ${pattern}`).toBe(false);
			}
		}
		const core = fs.readFileSync(path.join(ROOT, "src/roleplay.ts"), "utf8");
		expect(core.includes("import ")).toBe(false);
	});
});
