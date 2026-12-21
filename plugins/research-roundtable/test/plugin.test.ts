import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import researchRoundtablePlugin, {
	CommandArgsError,
	ROUNDTABLE_COMMAND,
	ROUNDTABLE_TOOL,
	collectNotesAndMemory,
	createHostAdapter,
	createResearchRoundtablePlugin,
	parseCommandArgs,
	type RoundtableHostContext,
} from "../index.ts";
import type { ModelCallRequest } from "../src/roundtable.ts";

const ROOT = path.resolve(import.meta.dir, "..");

function readJson<T>(relative: string): T {
	return JSON.parse(fs.readFileSync(path.join(ROOT, relative), "utf8")) as T;
}

interface CapturedTool {
	name: string;
	approval?: string;
	description: string;
	parameters: unknown;
	execute: (
		callId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: undefined,
		ctx: unknown,
	) => Promise<{ content: Array<{ type: string; text: string }>; details: Record<string, unknown> }>;
}

interface CapturedCommand {
	description?: string;
	handler: (args: string, ctx: unknown) => Promise<void>;
}

function fakeHost(): {
	api: Parameters<typeof researchRoundtablePlugin>[0];
	tools: Map<string, CapturedTool>;
	commands: Map<string, CapturedCommand>;
} {
	const tools = new Map<string, CapturedTool>();
	const commands = new Map<string, CapturedCommand>();
	const optional = (schema: unknown) => ({ optional: true, schema });
	const string = (options?: unknown) => ({ type: "string", options });
	const number = (options?: unknown) => ({ type: "number", options });
	const array = (items: unknown, options?: unknown) => ({ type: "array", items, options });
	const object = (properties: unknown, options?: unknown) => ({ type: "object", properties, options });
	const api = {
		typebox: {
			Type: { Object: object, String: string, Number: number, Array: array, Optional: optional },
		},
		registerTool: (tool: CapturedTool) => {
			tools.set(tool.name, tool);
		},
		registerCommand: (name: string, command: CapturedCommand) => {
			commands.set(name, command);
		},
	};
	return { api: api as unknown as Parameters<typeof researchRoundtablePlugin>[0], tools, commands };
}

interface FakeCtx extends RoundtableHostContext {
	runCalls: Array<Parameters<NonNullable<RoundtableHostContext["runEphemeralTurn"]>>[0]>;
	notifications: string[];
	saved: Array<string | { content: string; context?: string; source?: string }>;
}

function makeCtx(options?: {
	replies?: string[];
	runEphemeralTurn?: RoundtableHostContext["runEphemeralTurn"];
	memory?: RoundtableHostContext["memory"];
}): FakeCtx {
	const runCalls: FakeCtx["runCalls"] = [];
	const notifications: string[] = [];
	const saved: FakeCtx["saved"] = [];
	let replyIndex = 0;
	const ctx: FakeCtx = {
		runCalls,
		notifications,
		saved,
		t: (key, fallback) => fallback ?? key,
		ui: { notify: message => notifications.push(message) },
		memory: options?.memory ?? {
			search: async () => ({ items: [{ content: "Memory note A" }, { content: "Memory note B" }] }),
			save: async input => {
				saved.push(input as string | { content: string; context?: string; source?: string });
				return { stored: 1 };
			},
		},
		runEphemeralTurn:
			options?.runEphemeralTurn ??
			(async runOptions => {
				runCalls.push(runOptions);
				const replies = options?.replies;
				const reply = replies ? (replies[replyIndex] ?? replies[replies.length - 1] ?? "") : `Model reply ${replyIndex} [S1]`;
				replyIndex += 1;
				return {
					replyText: reply,
					assistantMessage: {
						usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.02 } },
					},
				};
			}),
	};
	return ctx;
}

describe("manifest and locale files", () => {
	const pkg = readJson<{
		name: string;
		version: string;
		type: string;
		zeta: { version: string; extensions: string[]; locales: Record<string, string> };
	}>("package.json");
	const plugin = readJson<{ id: string; name: string; category: string; official: boolean }>("plugin.json");

	test("package.json declares the official plugin manifest", () => {
		expect(pkg.name).toBe("@linxiraos/zeta-plugin-research-roundtable");
		expect(pkg.version).toBe("0.0.1");
		expect(pkg.type).toBe("module");
		expect(pkg.zeta.version).toBe("1.0.0");
		expect(pkg.zeta.extensions).toEqual(["./index.ts"]);
		expect(pkg.zeta.locales).toEqual({ en: "locales/en.json", zh: "locales/zh.json" });
		for (const entry of pkg.zeta.extensions) {
			expect(fs.existsSync(path.join(ROOT, entry))).toBe(true);
		}
	});

	test("plugin.json identifies the plugin catalogue entry", () => {
		expect(plugin.id).toBe("research-roundtable");
		expect(plugin.name).toBe("Research Roundtable");
		expect(plugin.category).toBe("research");
		expect(plugin.official).toBe(true);
	});

	test("en and zh locales are key-identical non-empty string catalogs", () => {
		const en = readJson<Record<string, string>>("locales/en.json");
		const zh = readJson<Record<string, string>>("locales/zh.json");
		expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
		expect(Object.keys(en).length).toBeGreaterThan(5);
		for (const [key, value] of Object.entries(en)) {
			expect(typeof value).toBe("string");
			expect(value.trim().length).toBeGreaterThan(0);
			expect(typeof zh[key]).toBe("string");
			expect(zh[key].trim().length).toBeGreaterThan(0);
		}
		expect(Object.keys(en)).toContain("tool.description");
		expect(Object.keys(en)).toContain("command.usage");
	});
});

describe("extension registration and tool execution", () => {
	test("default factory registers the read-only tool and slash command", () => {
		const { api, tools, commands } = fakeHost();
		researchRoundtablePlugin(api);
		expect([...tools.keys()]).toEqual([ROUNDTABLE_TOOL]);
		const tool = tools.get(ROUNDTABLE_TOOL);
		expect(tool?.approval).toBe("read");
		expect(tool?.description).toContain("research roundtable");
		expect(tool?.parameters).toMatchObject({ type: "object" });
		const properties = (tool?.parameters as { properties: Record<string, unknown> }).properties;
		expect(properties).toHaveProperty("topic");
		expect(properties).toHaveProperty("evidence");
		expect(properties).toHaveProperty("participants");
		expect(properties).toHaveProperty("memoryQuery");
		expect([...commands.keys()]).toEqual([ROUNDTABLE_COMMAND]);
	});

	test("tool runs through host side turns with notes, memory, evidence, and usage mapping", async () => {
		const { api, tools } = fakeHost();
		researchRoundtablePlugin(api);
		const tool = tools.get(ROUNDTABLE_TOOL)!;
		const ctx = makeCtx();
		const result = await tool.execute(
			"call-1",
			{
				topic: "Offline sync",
				objective: "Choose an approach",
				notes: ["Seed note"],
				evidence: [{ title: "Design doc", url: "https://example.invalid/doc" }],
				memoryQuery: "prior decisions",
				rounds: 1,
				maxTurns: 12,
			},
			undefined,
			undefined,
			ctx,
		);

		expect(ctx.runCalls).toHaveLength(4);
		for (const call of ctx.runCalls) {
			expect(call.tools).toBe(false);
			expect(call.purpose).toBe("research-roundtable");
			expect(call.signal).toBeInstanceOf(AbortSignal);
			expect("maxTokens" in call).toBe(false);
			expect(typeof call.promptText).toBe("string");
		}
		expect(ctx.runCalls[0].promptText).toContain("Topic: Offline sync");
		expect(ctx.runCalls[0].promptText).toContain("Objective: Choose an approach");
		expect(ctx.runCalls[0].promptText).toContain("- Seed note");
		expect(ctx.runCalls[0].promptText).toContain("- Memory note A");
		expect(ctx.runCalls[0].promptText).toContain("- Memory note B");
		expect(ctx.runCalls[0].promptText).toContain("[S1] Design doc — https://example.invalid/doc");

		expect(result.details.ok).toBe(true);
		expect(result.details.status).toBe("completed");
		expect((result.details.turns as unknown[]).length).toBe(4);
		expect(result.details.report).toMatchObject({
			topic: "Offline sync",
			generatedBy: "adapter",
			text: "Model reply 3 [S1]",
		});
		expect(result.details.usage).toEqual({
			turns: 4,
			okTurns: 4,
			failedTurns: 0,
			inputTokens: 40,
			outputTokens: 20,
			totalTokens: 60,
			costUsd: 0.08,
		});
		const handoff = result.details.handoff as {
			memory: Record<string, unknown>;
			summary: string;
		};
		expect(handoff.memory).toEqual({
			requested: true,
			available: true,
			query: "prior decisions",
			notesAdded: 2,
		});
		expect(handoff.summary).toContain("Research roundtable: Offline sync");
		expect(handoff.summary).toContain("Model reply 3 [S1]");
		expect(result.content[0].text).toContain("Research roundtable: Offline sync");
		expect(result.content[0].text).toContain("Status: completed");
		expect(result.content[0].text).toContain("Model reply 3 [S1]");
	});

	test("custom adapter injection drives the tool without a host side-turn API", async () => {
		const { api, tools } = fakeHost();
		const requests: ModelCallRequest[] = [];
		createResearchRoundtablePlugin(api, {
			createAdapter: () => async request => {
				requests.push(request);
				return { text: `Mock ${request.phase}`, usage: { inputTokens: 2, outputTokens: 3, costUsd: 0.01 } };
			},
		});
		const tool = tools.get(ROUNDTABLE_TOOL)!;
		const result = await tool.execute(
			"call-mock",
			{ topic: "Mocked", participants: [{ id: "solo", name: "Solo", role: "generalist" }] },
			undefined,
			undefined,
			{ t: (_key: string, fallback?: string) => fallback ?? _key },
		);
		expect(requests.map(request => request.phase)).toEqual(["discussion", "critique", "synthesis"]);
		expect(result.details.ok).toBe(true);
		expect(result.details.report).toMatchObject({ text: "Mock synthesis", generatedBy: "adapter" });
	});

	test("tool returns a clear error when the host adapter is unavailable", async () => {
		const { api, tools } = fakeHost();
		researchRoundtablePlugin(api);
		const tool = tools.get(ROUNDTABLE_TOOL)!;
		const result = await tool.execute(
			"call-no-adapter",
			{ topic: "No adapter" },
			undefined,
			undefined,
			{ t: (_key: string, fallback?: string) => fallback ?? _key },
		);
		expect(result.details.ok).toBe(false);
		expect(String(result.details.error)).toContain("Host model adapter is unavailable");
		expect(result.content[0].text).toContain("Host model adapter is unavailable");
	});

	test("tool validates topic and tolerates memory search failures", async () => {
		const { api, tools } = fakeHost();
		researchRoundtablePlugin(api);
		const tool = tools.get(ROUNDTABLE_TOOL)!;
		const ctx = makeCtx();
		const invalid = await tool.execute("call-empty", { topic: "  " }, undefined, undefined, ctx);
		expect(invalid.details.ok).toBe(false);
		expect(String(invalid.details.error)).toContain("topic");
		expect(ctx.runCalls).toHaveLength(0);

		const failingCtx = makeCtx({
			memory: {
				search: async () => {
					throw new Error("memory offline");
				},
			},
		});
		const result = await tool.execute(
			"call-memory-fail",
			{ topic: "Memory failure", participants: [{ id: "solo", role: "generalist" }], memoryQuery: "anything" },
			undefined,
			undefined,
			failingCtx,
		);
		expect(result.details.ok).toBe(true);
		const handoff = result.details.handoff as { memory: Record<string, unknown> };
		expect(handoff.memory).toEqual({
			requested: true,
			available: true,
			query: "anything",
			notesAdded: 0,
			error: "memory offline",
		});
	});

	test("tool records handoff memory unavailable without failing", async () => {
		const { api, tools } = fakeHost();
		researchRoundtablePlugin(api);
		const tool = tools.get(ROUNDTABLE_TOOL)!;
		const ctx = makeCtx();
		ctx.memory = undefined;
		const result = await tool.execute(
			"call-no-memory",
			{ topic: "No memory", participants: [{ id: "solo", role: "generalist" }], memoryQuery: "query" },
			undefined,
			undefined,
			ctx,
		);
		expect(result.details.ok).toBe(true);
		const handoff = result.details.handoff as { memory: Record<string, unknown> };
		expect(handoff.memory).toEqual({ requested: true, available: false, query: "query", notesAdded: 0 });
	});
});

describe("host adapter helpers", () => {
	test("createHostAdapter returns undefined without runEphemeralTurn", () => {
		expect(createHostAdapter({})).toBeUndefined();
	});

	test("collectNotesAndMemory respects abort-safe search and merges notes", async () => {
		const context: RoundtableHostContext = {
			memory: {
				search: async (query, options) => {
					expect(query).toBe("q");
					expect(options?.limit).toBe(5);
					return { items: [{ content: "  first  " }, { content: "" }, { content: 42 }] };
				},
			},
		};
		const collected = await collectNotesAndMemory(context, ["caller note"], "q");
		expect(collected.notes).toEqual(["caller note", "first"]);
		expect(collected.memory).toEqual({ requested: true, available: true, query: "q", notesAdded: 1 });
	});
});

describe("slash command", () => {
	test("parseCommandArgs handles quotes, equals flags, repeated options, and help", () => {
		const parsed = parseCommandArgs(
			`offline sync --rounds 2 --max-turns=8 --max-tokens 500 --max-cost 0.5 --timeout-ms 1000 --note "stay offline" --note='quoted note' --objective "ship it" --model a,b --models c --memory-query "prior work" --save-memory`,
		);
		expect(parsed.topic).toBe("offline sync");
		expect(parsed.rounds).toBe(2);
		expect(parsed.maxTurns).toBe(8);
		expect(parsed.maxTokens).toBe(500);
		expect(parsed.maxCostUsd).toBe(0.5);
		expect(parsed.timeoutMs).toBe(1000);
		expect(parsed.notes).toEqual(["stay offline", "quoted note"]);
		expect(parsed.objective).toBe("ship it");
		expect(parsed.models).toEqual(["a", "b", "c"]);
		expect(parsed.memoryQuery).toBe("prior work");
		expect(parsed.saveMemory).toBe(true);
		expect(parsed.help).toBe(false);

		expect(parseCommandArgs("--help").help).toBe(true);
		expect(parseCommandArgs("").topic).toBe("");
	});

	test("parseCommandArgs rejects malformed flags deterministically", () => {
		expect(() => parseCommandArgs("topic --unknown")).toThrow(CommandArgsError);
		expect(() => parseCommandArgs("topic --rounds")).toThrow(CommandArgsError);
		expect(() => parseCommandArgs("topic --rounds nope")).toThrow(CommandArgsError);
		expect(() => parseCommandArgs("topic --rounds -1")).toThrow(CommandArgsError);
		expect(() => parseCommandArgs('"unterminated')).toThrow(CommandArgsError);
	});

	test("command runs the roundtable and optionally saves the handoff summary to memory", async () => {
		const { api, commands } = fakeHost();
		researchRoundtablePlugin(api);
		const command = commands.get(ROUNDTABLE_COMMAND)!;
		const ctx = makeCtx();
		await command.handler(
			'offline sync --rounds 1 --note "seed note" --memory-query prior --save-memory',
			ctx,
		);
		expect(ctx.runCalls).toHaveLength(4);
		expect(ctx.runCalls[0].promptText).toContain("seed note");
		expect(ctx.runCalls[0].promptText).toContain("Memory note A");
		expect(ctx.saved).toHaveLength(1);
		expect(ctx.saved[0]).toMatchObject({ context: "research-roundtable", source: "roundtable" });
		expect(String((ctx.saved[0] as { content: string }).content)).toContain("Research roundtable: offline sync");
		expect(String((ctx.saved[0] as { content: string }).content)).toContain("Model reply 3 [S1]");
		const joined = ctx.notifications.join("\n");
		expect(joined).toContain("Roundtable summary saved to memory.");
		expect(joined).toContain("Research roundtable: offline sync");
		expect(joined).toContain("Status: completed");
		expect(joined).toContain("Model reply 3 [S1]");
	});

	test("command handles empty topic, invalid arguments, missing adapter, and missing memory", async () => {
		const { api, commands } = fakeHost();
		researchRoundtablePlugin(api);
		const command = commands.get(ROUNDTABLE_COMMAND)!;

		const emptyCtx = makeCtx();
		await command.handler("", emptyCtx);
		expect(emptyCtx.notifications.join("\n")).toContain("Provide a research topic");
		expect(emptyCtx.runCalls).toHaveLength(0);

		const badCtx = makeCtx();
		await command.handler("topic --bogus", badCtx);
		expect(badCtx.notifications[0]).toContain("Invalid roundtable arguments");
		expect(badCtx.notifications.join("\n")).toContain("Usage: /roundtable");

		const noAdapterCtx = makeCtx();
		noAdapterCtx.runEphemeralTurn = undefined;
		await command.handler("topic", noAdapterCtx);
		expect(noAdapterCtx.notifications.join("\n")).toContain("Host model adapter is unavailable");

		const noMemoryCtx = makeCtx();
		noMemoryCtx.memory = undefined;
		await command.handler("topic --save-memory", noMemoryCtx);
		expect(noMemoryCtx.notifications.join("\n")).toContain("Memory save requested");
		expect(noMemoryCtx.notifications.join("\n")).toContain("Status: completed");
	});

	test("command reports memory save errors without hiding the report", async () => {
		const { api, commands } = fakeHost();
		researchRoundtablePlugin(api);
		const command = commands.get(ROUNDTABLE_COMMAND)!;
		const ctx = makeCtx({
			memory: {
				search: async () => ({ items: [] }),
				save: async () => {
					throw new Error("disk full");
				},
			},
		});
		await command.handler("topic --save-memory", ctx);
		const joined = ctx.notifications.join("\n");
		expect(joined).toContain("Could not save roundtable summary to memory: disk full");
		expect(joined).toContain("Status: completed");
	});
});
