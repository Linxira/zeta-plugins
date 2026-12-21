import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import memoryLayeredPlugin, {
	PLUGIN_COMMAND,
	PLUGIN_TOOLS,
	createMemoryLayeredPlugin,
} from "../index.ts";
import { createMemoryStore } from "../src/store.ts";
import { namespaceScope } from "../src/scopes.ts";

const ROOT = path.resolve(import.meta.dir, "..");

function readJson<T>(relative: string): T {
	return JSON.parse(fs.readFileSync(path.join(ROOT, relative), "utf8")) as T;
}

const en = readJson<Record<string, string>>("locales/en.json");
const zh = readJson<Record<string, string>>("locales/zh.json");

interface FakeTool {
	readonly name: string;
	readonly approval?: string;
	readonly execute: (
		callId: string,
		params: unknown,
		signal: unknown,
		onUpdate: unknown,
		ctx: unknown,
	) => Promise<{ content: Array<{ type: string; text: string }>; details: Record<string, unknown> }>;
}

interface FakeCommand {
	readonly handler: (args: string, ctx: unknown) => Promise<void>;
}

function fakeHost() {
	const tools = new Map<string, FakeTool>();
	const commands = new Map<string, FakeCommand>();
	const string = (options?: Record<string, unknown>) => ({ type: "string", ...options });
	const number = (options?: Record<string, unknown>) => ({ type: "number", ...options });
	const boolean = (options?: Record<string, unknown>) => ({ type: "boolean", ...options });
	const array = (items: unknown, options?: Record<string, unknown>) => ({ type: "array", items, ...options });
	const optional = (schema: unknown) => schema;
	const api = {
		typebox: { Type: { Object: (shape: unknown) => shape, String: string, Number: number, Boolean: boolean, Array: array, Optional: optional } },
		registerTool: (tool: FakeTool) => {
			tools.set(tool.name, tool);
		},
		registerCommand: (name: string, command: FakeCommand) => {
			commands.set(name, command);
		},
	};
	return { api: api as never, tools, commands };
}

const personaRef = { kind: "persona", key: "im-persona:i1:p1" };
const groupRef = { kind: "conversation", key: "im-conversation:i1:p1:g1" };
const dmRef = { kind: "private-dm", key: "im-dm:i1:p1:d1" };
const groupScopes = {
	persona: personaRef,
	conversation: groupRef,
	read: [personaRef, groupRef],
	write: groupRef,
};
const dmScopes = {
	persona: personaRef,
	conversation: dmRef,
	read: [personaRef, dmRef],
	write: dmRef,
};

function makeCtx(options: {
	scopes?: unknown;
	namespace?: string;
	sessionId?: string;
	invalidScopes?: boolean;
} = {}) {
	const notifications: Array<{ message: string; type?: string }> = [];
	const sessionManager: Record<string, unknown> = {};
	if (options.invalidScopes === true) {
		sessionManager.getMemoryScopes = () => ({
			persona: personaRef,
			conversation: groupRef,
			read: [personaRef, dmRef],
			write: groupRef,
		});
	} else if (options.scopes !== undefined) {
		sessionManager.getMemoryScopes = () => options.scopes;
	}
	if (options.namespace !== undefined) sessionManager.getMemoryNamespace = () => options.namespace;
	if (options.sessionId !== undefined) sessionManager.getSessionId = () => options.sessionId;
	return {
		sessionManager,
		ui: {
			notify: (message: string, type?: string) => {
				notifications.push({ message, ...(type !== undefined ? { type } : {}) });
			},
		},
		t: (key: string, fallback?: string) => en[key] ?? fallback ?? key,
		notifications,
	};
}

async function callTool(
	tools: Map<string, FakeTool>,
	name: string,
	params: Record<string, unknown> | undefined,
	ctx: unknown,
): Promise<Record<string, unknown>> {
	const tool = tools.get(name);
	expect(tool).toBeDefined();
	const result = await tool!.execute("call-1", params ?? {}, undefined, undefined, ctx);
	expect(JSON.parse(result.content[0]!.text)).toEqual(result.details);
	return result.details;
}

async function runCommand(commands: Map<string, FakeCommand>, args: string, ctx: unknown): Promise<void> {
	const command = commands.get(PLUGIN_COMMAND);
	expect(command).toBeDefined();
	await command!.handler(args, ctx);
}

describe("manifest, package and locale contract", () => {
	test("declares the plugin package manifest and catalogue metadata", () => {
		const pkg = readJson<{
			name: string;
			version: string;
			type: string;
			zeta: { version: string; extensions: string[]; locales: Record<string, string> };
		}>("package.json");
		expect(pkg.name).toBe("@linxiraos/zeta-plugin-memory-layered");
		expect(pkg.version).toBe("0.0.1");
		expect(pkg.type).toBe("module");
		expect(pkg.zeta.version).toBe("1.0.0");
		expect(pkg.zeta.extensions).toEqual(["./index.ts"]);
		expect(pkg.zeta.locales).toEqual({ en: "locales/en.json", zh: "locales/zh.json" });
		for (const file of Object.values(pkg.zeta.locales)) {
			expect(fs.existsSync(path.join(ROOT, file))).toBe(true);
		}
		const manifest = readJson<{ id: string; name: string; description: string; category: string; official: boolean }>(
			"plugin.json",
		);
		expect(manifest.id).toBe("memory-layered");
		expect(manifest.name.length).toBeGreaterThan(0);
		expect(manifest.description.length).toBeGreaterThan(0);
		expect(manifest.category).toBe("memory");
		expect(manifest.official).toBe(true);
	});

	test("en and zh catalogues are key-identical with non-empty values", () => {
		expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
		for (const [key, value] of Object.entries({ ...en, ...zh })) {
			expect(typeof value, key).toBe("string");
			expect(value.trim().length, `${key} is empty`).toBeGreaterThan(0);
		}
		for (const key of [
			"layer.L1.description",
			"layer.L2.description",
			"layer.L3.description",
			"layer.L4.description",
			"reason.persona-scope-reserved",
			"reason.review-required",
			"tool.promote.success",
		]) {
			expect(en[key]).toBeDefined();
			expect(zh[key]).toBeDefined();
		}
	});

	test("extension and model sources use no node/network imports or hidden network calls", () => {
		const files = ["index.ts", ...fs.readdirSync(path.join(ROOT, "src")).map(file => path.join("src", file))];
		for (const file of files) {
			const source = fs.readFileSync(path.join(ROOT, file), "utf8");
			expect(source, file).not.toMatch(/from\s+["']node:/);
			expect(source, file).not.toMatch(/require\(/);
			expect(source, file).not.toMatch(/\bfetch\s*\(/);
			expect(source, file).not.toMatch(/\bXMLHttpRequest\b/);
			expect(source, file).not.toMatch(/\bWebSocket\b/);
		}
		const indexSource = fs.readFileSync(path.join(ROOT, "index.ts"), "utf8");
		expect(indexSource).toContain('import type { ExtensionAPI } from "@linxiraos/zeta";');
		const externalImports = [...indexSource.matchAll(/from\s+["']([^"']+)["']/g)]
			.map(match => match[1]!)
			.filter(specifier => !specifier.startsWith("."));
		expect(externalImports).toEqual(["@linxiraos/zeta"]);
	});
});

describe("extension registration and tool behaviour", () => {
	test("registers the seven tools with correct approval tiers and the slash command", () => {
		const { api, tools, commands } = fakeHost();
		memoryLayeredPlugin(api);
		expect([...tools.keys()].sort()).toEqual(
			[
				PLUGIN_TOOLS.status,
				PLUGIN_TOOLS.search,
				PLUGIN_TOOLS.remember,
				PLUGIN_TOOLS.review,
				PLUGIN_TOOLS.promote,
				PLUGIN_TOOLS.extract,
				PLUGIN_TOOLS.recall,
			].sort(),
		);
		expect(tools.get(PLUGIN_TOOLS.status)?.approval).toBe("read");
		expect(tools.get(PLUGIN_TOOLS.search)?.approval).toBe("read");
		expect(tools.get(PLUGIN_TOOLS.review)?.approval).toBe("read");
		expect(tools.get(PLUGIN_TOOLS.recall)?.approval).toBe("read");
		expect(tools.get(PLUGIN_TOOLS.remember)?.approval).toBe("write");
		expect(tools.get(PLUGIN_TOOLS.promote)?.approval).toBe("write");
		expect(tools.get(PLUGIN_TOOLS.extract)?.approval).toBe("write");
		expect([...commands.keys()]).toEqual([PLUGIN_COMMAND]);
	});

	test("enforces group/DM scope isolation and explicit promotion through the tools", async () => {
		const { api, tools } = fakeHost();
		memoryLayeredPlugin(api);
		const groupCtx = makeCtx({ scopes: groupScopes, sessionId: "sess-1" });
		const dmCtx = makeCtx({ scopes: dmScopes, sessionId: "sess-dm" });

		const groupRemember = await callTool(
			tools,
			PLUGIN_TOOLS.remember,
			{
				layer: "L2",
				content: "group fact about apples",
				title: "Apples",
				tags: ["fruit"],
				coreKey: "fact.apples",
			},
			groupCtx,
		);
		expect(groupRemember.ok).toBe(true);
		expect(groupRemember.status).toBe("added");
		expect((groupRemember.record as { scope: { kind: string; key: string } }).scope).toEqual(groupRef);

		const l1 = await callTool(
			tools,
			PLUGIN_TOOLS.remember,
			{ layer: "L1", content: "session summary about apples" },
			groupCtx,
		);
		expect(l1.ok).toBe(true);
		expect((l1.record as { sessionId: string }).sessionId).toBe("sess-1");

		const status = await callTool(tools, PLUGIN_TOOLS.status, undefined, groupCtx);
		expect(status.ok).toBe(true);
		expect(status.total).toBe(2);
		expect(status.byLayer).toEqual({ L1: 1, L2: 1, L3: 0, L4: 0 });
		expect((status.access as { audience: string }).audience).toBe("group");
		expect((status.access as { write: unknown }).write).toEqual(groupRef);
		expect((status.access as { promotion: unknown }).promotion).toEqual(personaRef);

		const search = await callTool(tools, PLUGIN_TOOLS.search, { query: "apples" }, groupCtx);
		expect(search.ok).toBe(true);
		expect(search.count).toBe(2);
		const searchL2 = await callTool(
			tools,
			PLUGIN_TOOLS.search,
			{ query: "apples", layers: ["L2"] },
			groupCtx,
		);
		expect(searchL2.count).toBe(1);
		expect((searchL2.hits as Array<{ record: { content: string } }>)[0]!.record.content).toBe(
			"group fact about apples",
		);
		expect(
			(await callTool(tools, PLUGIN_TOOLS.search, { query: "apples", layers: ["L9"] }, groupCtx)).ok,
		).toBe(false);

		const reviewed = await callTool(tools, PLUGIN_TOOLS.review, {}, groupCtx);
		expect(reviewed.ok).toBe(true);
		expect(reviewed.count).toBe(2);
		const promotable = await callTool(
			tools,
			PLUGIN_TOOLS.review,
			{ promotableOnly: true },
			groupCtx,
		);
		expect(promotable.count).toBe(1);

		const dmRemember = await callTool(
			tools,
			PLUGIN_TOOLS.remember,
			{ layer: "L2", content: "private dm fact about bananas" },
			dmCtx,
		);
		expect(dmRemember.ok).toBe(true);
		expect((dmRemember.record as { scope: unknown }).scope).toEqual({
			kind: "dm",
			key: "im-dm:i1:p1:d1",
		});
		expect((await callTool(tools, PLUGIN_TOOLS.search, { query: "bananas" }, groupCtx)).count).toBe(0);
		expect((await callTool(tools, PLUGIN_TOOLS.search, { query: "bananas" }, dmCtx)).count).toBe(1);
		expect((await callTool(tools, PLUGIN_TOOLS.status, undefined, groupCtx)).total).toBe(2);
		expect((await callTool(tools, PLUGIN_TOOLS.review, { promotableOnly: true }, groupCtx)).count).toBe(1);

		// Promotion gate: reviewed must be literally true and a reviewer is required.
		const noReview = await callTool(
			tools,
			PLUGIN_TOOLS.promote,
			{ fact: "User likes apples", reviewed: false, reviewer: "alice" },
			groupCtx,
		);
		expect(noReview).toMatchObject({ ok: false, reason: "review-required" });
		const missingReviewer = await callTool(
			tools,
			PLUGIN_TOOLS.promote,
			{ fact: "User likes apples", reviewed: true, reviewer: "   " },
			groupCtx,
		);
		expect(missingReviewer).toMatchObject({ ok: false, reason: "reviewer-required" });
		const transcript = await callTool(
			tools,
			PLUGIN_TOOLS.promote,
			{ fact: "line one\nline two", reviewed: true, reviewer: "alice" },
			groupCtx,
		);
		expect(transcript).toMatchObject({ ok: false, reason: "conversation-only-details" });
		const secret = await callTool(
			tools,
			PLUGIN_TOOLS.promote,
			{ fact: "The password is hunter2", reviewed: true, reviewer: "alice" },
			groupCtx,
		);
		expect(secret).toMatchObject({ ok: false, reason: "secret" });

		const promoted = await callTool(
			tools,
			PLUGIN_TOOLS.promote,
			{ fact: "User likes apples", reviewed: true, reviewer: "alice", note: "checked" },
			groupCtx,
		);
		expect(promoted.ok).toBe(true);
		expect((promoted.record as { scope: unknown }).scope).toEqual(personaRef);
		expect((promoted.audit as { reviewer: string }).reviewer).toBe("alice");
		expect((promoted.audit as { note: string }).note).toBe("checked");
		expect((await callTool(tools, PLUGIN_TOOLS.status, undefined, groupCtx)).total).toBe(3);
		// Persona fact is visible to group and DM read sets; DM fact remains private.
		const groupPromotedSearch = await callTool(
			tools,
			PLUGIN_TOOLS.search,
			{ query: "User likes apples" },
			groupCtx,
		);
		expect(groupPromotedSearch.count).toBe(3);
		expect(
			(groupPromotedSearch.hits as Array<{ record: { scope: unknown } }>)[0]!.record.scope,
		).toEqual(personaRef);
		expect((await callTool(tools, PLUGIN_TOOLS.search, { query: "User likes apples" }, dmCtx)).count).toBe(1);
		expect((await callTool(tools, PLUGIN_TOOLS.search, { query: "bananas" }, groupCtx)).count).toBe(0);
	});

	test("legacy sessions use the local namespace and cannot promote to persona", async () => {
		const { api, tools } = fakeHost();
		memoryLayeredPlugin(api);
		const localCtx = makeCtx({ namespace: "legacy-ns" });
		const remember = await callTool(
			tools,
			PLUGIN_TOOLS.remember,
			{ layer: "L2", content: "local note" },
			localCtx,
		);
		expect(remember.ok).toBe(true);
		expect((remember.record as { scope: unknown }).scope).toEqual({ kind: "namespace", key: "legacy-ns" });
		const status = await callTool(tools, PLUGIN_TOOLS.status, undefined, localCtx);
		expect(status.ok).toBe(true);
		expect(status.total).toBe(1);
		expect((status.access as { source: string }).source).toBe("namespace");
		expect((status.access as { promotion: unknown }).promotion).toBeNull();
		const promote = await callTool(
			tools,
			PLUGIN_TOOLS.promote,
			{ fact: "User likes tea", reviewed: true, reviewer: "alice" },
			localCtx,
		);
		expect(promote).toMatchObject({ ok: false, reason: "no-persona-scope" });

		const defaultCtx = makeCtx();
		await callTool(tools, PLUGIN_TOOLS.remember, { layer: "L4", content: "default namespace note" }, defaultCtx);
		const defaultStatus = await callTool(tools, PLUGIN_TOOLS.status, undefined, defaultCtx);
		expect((defaultStatus.access as { write: unknown }).write).toEqual({ kind: "namespace", key: "local" });
	});

	test("uses local-session for L1 writes, reads, review, status, search and commands", async () => {
		const { api, tools, commands } = fakeHost();
		memoryLayeredPlugin(api);
		const localCtx = makeCtx({ namespace: "local-l1" });
		const stored = await callTool(
			tools,
			PLUGIN_TOOLS.remember,
			{ layer: "L1", content: "local only summary" },
			localCtx,
		);
		expect(stored.ok).toBe(true);
		expect((stored.record as { sessionId: string }).sessionId).toBe("local-session");
		expect((await callTool(tools, PLUGIN_TOOLS.status, undefined, localCtx)).total).toBe(1);
		expect((await callTool(tools, PLUGIN_TOOLS.search, { query: "summary" }, localCtx)).count).toBe(1);
		expect((await callTool(tools, PLUGIN_TOOLS.review, {}, localCtx)).count).toBe(1);

		const otherCtx = makeCtx({ namespace: "local-l1", sessionId: "other-session" });
		expect((await callTool(tools, PLUGIN_TOOLS.status, undefined, otherCtx)).total).toBe(0);
		expect((await callTool(tools, PLUGIN_TOOLS.search, { query: "summary" }, otherCtx)).count).toBe(0);
		expect((await callTool(tools, PLUGIN_TOOLS.review, {}, otherCtx)).count).toBe(0);

		await runCommand(commands, "remember L1 command local summary", localCtx);
		expect(localCtx.notifications.at(-1)?.message).toBe(en["tool.remember.updated"]);
		await runCommand(commands, "status", localCtx);
		expect(localCtx.notifications.at(-1)?.message).toContain("Total 1");
		await runCommand(commands, "search command local", localCtx);
		expect(localCtx.notifications.at(-1)?.message).toContain("command local summary");
		await runCommand(commands, "search command local", otherCtx);
		expect(otherCtx.notifications.at(-1)?.message).toBe(en["command.search.empty"]);
	});

	test("extracts bounded core/diary entries and never touches persona", async () => {
		const { api, tools } = fakeHost();
		memoryLayeredPlugin(api);
		const ctx = makeCtx({ scopes: groupScopes, sessionId: "sess-extract" });
		const extraction = {
			core: [
				{
					action: "upsert",
					key: "pref.drink",
					value: "User prefers matcha latte",
					tags: ["pref"],
					confidence: 0.8,
				},
				{
					action: "upsert",
					key: "pref.too.low",
					value: "not confident",
					confidence: 0.2,
				},
			],
			diary: [
				{
					action: "add",
					occurred_at: "2026-02-01T10:00:00.000Z",
					summary: "User started a new role",
					confidence: 0.7,
				},
				{
					action: "add",
					summary: "leaked api_key: fake-value-12345",
					confidence: 0.7,
				},
			],
		};
		const applied = await callTool(tools, PLUGIN_TOOLS.extract, { extraction }, ctx);
		expect(applied.ok).toBe(true);
		expect((applied.applied as unknown[]).length).toBe(2);
		expect((applied.skipped as Array<{ code: string }>).map(entry => entry.code)).toContain(
			"low-confidence",
		);
		expect((applied.warnings as string[]).join(" ")).toContain("credential");
		expect(applied.changed).toBe(true);

		const coreSearch = await callTool(tools, PLUGIN_TOOLS.search, { query: "matcha", layers: ["L2"] }, ctx);
		expect(coreSearch.count).toBe(1);
		expect((coreSearch.hits as Array<{ record: { coreKey: string; source?: string } }>)[0]!.record.coreKey).toBe(
			"pref.drink",
		);
		expect((coreSearch.hits as Array<{ record: { source?: string } }>)[0]!.record.source).toBe(
			"memory-extraction",
		);
		const diarySearch = await callTool(tools, PLUGIN_TOOLS.search, { query: "new role", layers: ["L3"] }, ctx);
		expect(diarySearch.count).toBe(1);
		expect((diarySearch.hits as Array<{ record: { occurredAt: string } }>)[0]!.record.occurredAt).toBe(
			"2026-02-01T10:00:00.000Z",
		);

		const fenced = `\`\`\`json\n${JSON.stringify({
			core: [{ action: "upsert", key: "pref.tea", value: "Green tea only", confidence: 0.6 }],
			diary: [],
		})}\n\`\`\``;
		const fromString = await callTool(tools, PLUGIN_TOOLS.extract, { extraction: fenced }, ctx);
		expect(fromString.ok).toBe(true);

		const deleted = await callTool(
			tools,
			PLUGIN_TOOLS.extract,
			{ extraction: { core: [{ action: "delete", key: "pref.drink", confidence: 0.95 }], diary: [] } },
			ctx,
		);
		expect(deleted.ok).toBe(true);
		expect((deleted.applied as Array<{ status: string }>)[0]!.status).toBe("deleted");
		expect((await callTool(tools, PLUGIN_TOOLS.search, { query: "matcha", layers: ["L2"] }, ctx)).count).toBe(0);

		const failures = await callTool(
			tools,
			PLUGIN_TOOLS.extract,
			{ extraction: { core: "nope" } },
			ctx,
		);
		expect(failures).toMatchObject({ ok: false, reason: "invalid-extraction" });
		expect((failures.errors as Array<{ code: string }>)[0]!.code).toBe("malformed-core");
	});

	test("extract uses a host side-turn when text is supplied", async () => {
		const { api, tools } = fakeHost();
		memoryLayeredPlugin(api);
		const ctx = makeCtx({ scopes: groupScopes, sessionId: "sess-turn" });
		const prompts: string[] = [];
		Object.assign(ctx, {
			runEphemeralTurn: async (options: { promptText: string }) => {
				prompts.push(options.promptText);
				return {
					replyText: JSON.stringify({
						core: [{ action: "upsert", key: "pref.editor", value: "User prefers Vim", confidence: 0.9 }],
						diary: [],
					}),
				};
			},
		});
		const result = await callTool(
			tools,
			PLUGIN_TOOLS.extract,
			{ text: "User: I use Vim every day.", context: "profile interview" },
			ctx,
		);
		expect(result.ok).toBe(true);
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("I use Vim every day.");
		expect(prompts[0]).toContain("profile interview");
		expect(result.applied).toHaveLength(1);

		const noTurn = makeCtx({ scopes: groupScopes, sessionId: "sess-turn" });
		expect(await callTool(tools, PLUGIN_TOOLS.extract, { text: "some text" }, noTurn)).toMatchObject({
			ok: false,
			reason: "extraction-unavailable",
		});
		expect(await callTool(tools, PLUGIN_TOOLS.extract, {}, noTurn)).toMatchObject({
			ok: false,
			reason: "invalid-request",
		});
	});

	test("recalls cited context in L1-L4 order with L1 scoped to the local session", async () => {
		const { api, tools } = fakeHost();
		memoryLayeredPlugin(api);
		const ctx = makeCtx({ namespace: "recall-local" });
		await callTool(tools, PLUGIN_TOOLS.remember, { layer: "L1", content: "local session roadmap" }, ctx);
		await callTool(
			tools,
			PLUGIN_TOOLS.remember,
			{ layer: "L2", content: "User prefers dark mode", importance: 0.9 },
			ctx,
		);
		await callTool(tools, PLUGIN_TOOLS.remember, { layer: "L3", content: "Roadmap review on Friday" }, ctx);
		await callTool(tools, PLUGIN_TOOLS.remember, { layer: "L4", content: "Dark mode reference doc" }, ctx);
		const recalled = await callTool(
			tools,
			PLUGIN_TOOLS.recall,
			{ query: "roadmap dark mode", maxTokens: 300 },
			ctx,
		);
		expect(recalled.ok).toBe(true);
		const context = String(recalled.context);
		expect(context).toContain("[mem_");
		expect(context.indexOf("[mem_")).toBeGreaterThanOrEqual(0);
		const sections = recalled.sections as Array<{ layer: string }>;
		expect(sections.map(section => section.layer)).toEqual(["L1", "L2", "L3", "L4"]);
		const usage = recalled.usage as { maxTokens: number; usedTokens: number; includedCount: number };
		expect(usage.maxTokens).toBe(300);
		expect(usage.usedTokens).toBeLessThanOrEqual(300);
		expect(usage.includedCount).toBeGreaterThan(0);

		const onlyCore = await callTool(
			tools,
			PLUGIN_TOOLS.recall,
			{ query: "", layers: ["L2"], maxTokens: 100 },
			ctx,
		);
		expect((onlyCore.sections as Array<{ layer: string }>).map(section => section.layer)).toEqual(["L2"]);

		const capped = await callTool(tools, PLUGIN_TOOLS.recall, { query: "roadmap", maxTokens: 99_999 }, ctx);
		expect((capped.usage as { maxTokens: number }).maxTokens).toBe(4000);
		expect(await callTool(tools, PLUGIN_TOOLS.recall, { query: "x", maxTokens: 0 }, ctx)).toMatchObject({
			ok: false,
			reason: "invalid-request",
		});

		const otherCtx = makeCtx({ namespace: "recall-local", sessionId: "other-session" });
		const otherRecall = await callTool(
			tools,
			PLUGIN_TOOLS.recall,
			{ query: "local session roadmap", layers: ["L1"] },
			otherCtx,
		);
		expect(otherRecall.context).toBe("");
	});

	test("fails closed on malformed host scope bindings and invalid remember input", async () => {
		const { api, tools } = fakeHost();
		memoryLayeredPlugin(api);
		const badCtx = makeCtx({ invalidScopes: true });
		const status = await callTool(tools, PLUGIN_TOOLS.status, undefined, badCtx);
		expect(status).toMatchObject({ ok: false, reason: "invalid-request" });
		expect(String(status.message)).toContain("private");
		const ctx = makeCtx({ scopes: groupScopes, sessionId: "s1" });
		expect(await callTool(tools, PLUGIN_TOOLS.remember, { layer: "L9", content: "x" }, ctx)).toMatchObject({
			ok: false,
			reason: "invalid-layer",
		});
		expect(
			await callTool(tools, PLUGIN_TOOLS.remember, { layer: "L2", content: "   " }, ctx),
		).toMatchObject({ ok: false, reason: "empty-content" });
		expect(
			await callTool(tools, PLUGIN_TOOLS.remember, { layer: "L2", content: "x", tags: [1] }, ctx),
		).toMatchObject({ ok: false, reason: "invalid-tags" });
		expect(
			await callTool(tools, PLUGIN_TOOLS.remember, { layer: "L2", content: "x", importance: 2 }, ctx),
		).toMatchObject({ ok: false, reason: "invalid-importance" });
		expect(await callTool(tools, PLUGIN_TOOLS.search, { query: "x", limit: -1 }, ctx)).toMatchObject({
			ok: false,
			reason: "invalid-request",
		});
	});
});

describe("slash command behaviour", () => {
	test("supports remember/search/status/review/promote in a scoped session", async () => {
		const { api, commands } = fakeHost();
		memoryLayeredPlugin(api);
		const ctx = makeCtx({ scopes: groupScopes, sessionId: "sess-1" });
		await runCommand(commands, "help", ctx);
		expect(ctx.notifications.at(-1)?.message).toContain("Usage: /memory-layered");
		await runCommand(commands, "remember L2 command fact about pears", ctx);
		expect(ctx.notifications.at(-1)?.message).toBe(en["tool.remember.added"]);
		await runCommand(commands, "status", ctx);
		expect(ctx.notifications.at(-1)?.message).toContain("Total 1");
		await runCommand(commands, "search pears", ctx);
		expect(ctx.notifications.at(-1)?.message).toContain("command fact about pears");
		await runCommand(commands, "review", ctx);
		expect(ctx.notifications.at(-1)?.message).toContain("L2");
		await runCommand(commands, "promote User likes pears", ctx);
		expect(ctx.notifications.at(-1)?.message).toBe(en["tool.promote.success"]);
		await runCommand(commands, "promote User likes\npears", ctx);
		expect(ctx.notifications.at(-1)?.message).toBe(en["reason.conversation-only-details"]);
		await runCommand(commands, "remember L2", ctx);
		expect(ctx.notifications.at(-1)?.type).toBe("warning");
		await runCommand(commands, "search", ctx);
		expect(ctx.notifications.at(-1)?.type).toBe("warning");
		await runCommand(commands, "promote", ctx);
		expect(ctx.notifications.at(-1)?.message).toContain("Usage:");
		await runCommand(commands, "bogus", ctx);
		expect(ctx.notifications.at(-1)?.message).toContain("Unknown subcommand: bogus");
		await runCommand(commands, "import {} ", ctx);
		expect(ctx.notifications.at(-1)?.type).toBe("warning");
		await runCommand(commands, "prune", ctx);
		expect(ctx.notifications.at(-1)?.type).toBe("warning");
	});

	test("supports local export/import/prune and rejects scoped import/prune", async () => {
		const { api, commands } = fakeHost();
		memoryLayeredPlugin(api);
		const localCtx = makeCtx({ namespace: "local-command" });
		await runCommand(commands, "remember L2 local command fact", localCtx);
		await runCommand(commands, "export", localCtx);
		const exportedText = localCtx.notifications.at(-1)?.message ?? "";
		const payload = JSON.parse(exportedText) as {
			format: string;
			version: number;
			records: Array<{ content: string; scope: { kind: string } }>;
		};
		expect(payload.format).toBe("zeta-memory-layered");
		expect(payload.records).toHaveLength(1);
		expect(payload.records[0]!.content).toBe("local command fact");

		await runCommand(commands, "import not-json", localCtx);
		expect(localCtx.notifications.at(-1)?.type).toBe("error");
		await runCommand(commands, "import", localCtx);
		expect(localCtx.notifications.at(-1)?.message).toContain("Usage:");

		const incoming = JSON.stringify({
			format: "zeta-memory-layered",
			version: 1,
			exportedAt: "2026-01-01T00:00:00.000Z",
			records: [
				{
					layer: "L3",
					scope: { kind: "namespace", key: "local-command" },
					content: "imported diary",
					createdAt: "2026-01-01T00:00:00.000Z",
				},
				{
					layer: "L2",
					scope: { kind: "persona", key: "im-persona:i1:p1" },
					content: "persona import must be skipped",
					createdAt: "2026-01-01T00:00:00.000Z",
				},
			],
		});
		await runCommand(commands, `import ${incoming}`, localCtx);
		expect(localCtx.notifications.at(-1)?.type).toBe("info");
		expect(localCtx.notifications.at(-1)?.message).toContain("Imported 1");
		await runCommand(commands, "search imported diary", localCtx);
		expect(localCtx.notifications.at(-1)?.message).toContain("imported diary");
		await runCommand(commands, "prune", localCtx);
		expect(localCtx.notifications.at(-1)?.message).toContain("remain");

		const scopedCtx = makeCtx({ scopes: groupScopes, sessionId: "s1" });
		await runCommand(commands, "import {}", scopedCtx);
		expect(scopedCtx.notifications.at(-1)?.type).toBe("warning");
		expect(scopedCtx.notifications.at(-1)?.message).toContain("local");
		await runCommand(commands, "prune", scopedCtx);
		expect(scopedCtx.notifications.at(-1)?.message).toContain("local");
	});

	test("reports malformed host scope bindings in commands", async () => {
		const { api, commands } = fakeHost();
		memoryLayeredPlugin(api);
		const badCtx = makeCtx({ invalidScopes: true });
		await runCommand(commands, "status", badCtx);
		expect(badCtx.notifications.at(-1)?.type).toBe("error");
		expect(badCtx.notifications.at(-1)?.message).toContain("Invalid host scope binding");
	});
});

describe("plugin persistence lifecycle", () => {
	test("hydrates once lazily through handle.ready and before operations", async () => {
		const seed = createMemoryStore({ now: () => new Date("2026-01-01T00:00:00.000Z") });
		seed.remember({
			layer: "L2",
			scope: namespaceScope("persist-local"),
			content: "hydrated fact",
		});
		const saved = JSON.stringify(seed.exportData());
		let loads = 0;
		const adapter = {
			load: () => {
				loads += 1;
				return saved;
			},
			save: () => undefined,
		};
		const { api, tools } = fakeHost();
		const handle = createMemoryLayeredPlugin(api, { adapter });
		expect(loads).toBe(0);
		await handle.ready;
		expect(loads).toBe(1);
		await handle.ready;
		expect(loads).toBe(1);
		expect(handle.store.size).toBe(1);

		const ctx = makeCtx({ namespace: "persist-local" });
		const status = await callTool(tools, PLUGIN_TOOLS.status, undefined, ctx);
		expect(status.ok).toBe(true);
		expect(status.total).toBe(1);
		expect(loads).toBe(1);
		expect((await callTool(tools, PLUGIN_TOOLS.search, { query: "hydrated" }, ctx)).count).toBe(1);
	});

	test("persists after remember, extract, promote, deleteCore, import and prune", async () => {
		let saved = "";
		let saves = 0;
		const adapter = {
			load: () => (saved.length > 0 ? saved : undefined),
			save: (serialized: string) => {
				saved = serialized;
				saves += 1;
			},
		};
		const { api, tools, commands } = fakeHost();
		createMemoryLayeredPlugin(api, {
			adapter,
			now: () => new Date("2026-02-01T00:00:00.000Z"),
		});
		const ctx = makeCtx({ scopes: groupScopes, sessionId: "persist-session" });
		await callTool(tools, PLUGIN_TOOLS.remember, { layer: "L2", content: "persisted core" }, ctx);
		expect(saves).toBe(1);
		const extracted = await callTool(
			tools,
			PLUGIN_TOOLS.extract,
			{
				extraction: {
					core: [
						{ action: "upsert", key: "pref.persist", value: "persisted extraction", confidence: 0.8 },
					],
					diary: [],
				},
			},
			ctx,
		);
		expect(extracted.ok).toBe(true);
		expect(saves).toBe(2);
		await callTool(
			tools,
			PLUGIN_TOOLS.promote,
			{ fact: "User prefers persistence", reviewed: true, reviewer: "rev" },
			ctx,
		);
		expect(saves).toBe(3);
		const deleted = await callTool(
			tools,
			PLUGIN_TOOLS.extract,
			{ extraction: { core: [{ action: "delete", key: "pref.persist", confidence: 0.95 }], diary: [] } },
			ctx,
		);
		expect(deleted.ok).toBe(true);
		expect(saves).toBe(4);

		const localCtx = makeCtx({ namespace: "persist-command" });
		const payload = {
			format: "zeta-memory-layered",
			version: 1,
			exportedAt: "2026-02-01T00:00:00.000Z",
			records: [
				{
					layer: "L4",
					scope: namespaceScope("persist-command"),
					content: "imported persist fact",
					createdAt: "2026-02-01T00:00:00.000Z",
				},
			],
		};
		await runCommand(commands, `import ${JSON.stringify(payload)}`, localCtx);
		expect(localCtx.notifications.at(-1)?.type).toBe("info");
		expect(saves).toBe(5);
		await runCommand(commands, "prune", localCtx);
		expect(saves).toBe(6);
		await runCommand(commands, "remember L4 command persisted", localCtx);
		expect(saves).toBe(7);
		expect(saved).toContain("command persisted");
		expect(saved).toContain("imported persist fact");
		expect(saved).toContain("persisted core");

		const restored = createMemoryStore({ now: () => new Date("2026-02-01T00:00:00.000Z") });
		const summary = restored.importData(saved);
		expect(summary.imported).toBeGreaterThanOrEqual(3);
	});

	test("treats hydration and persistence failures as warnings without data loss", async () => {
		const failingLoad = {
			load: () => {
				throw new Error("load boom");
			},
			save: () => undefined,
		};
		const firstHost = fakeHost();
		const firstHandle = createMemoryLayeredPlugin(firstHost.api, { adapter: failingLoad });
		const ctx = makeCtx({ namespace: "persist-failure" });
		const status = await callTool(firstHost.tools, PLUGIN_TOOLS.status, undefined, ctx);
		expect(status.ok).toBe(true);
		expect((status.warnings as string[]).join(" ")).toContain("hydration failed");
		const remembered = await callTool(
			firstHost.tools,
			PLUGIN_TOOLS.remember,
			{ layer: "L2", content: "survives save failure" },
			ctx,
		);
		expect(remembered.ok).toBe(true);
		expect(firstHandle.store.size).toBe(1);

		const failingSave = {
			load: () => undefined,
			save: () => {
				throw new Error("disk full");
			},
		};
		const secondHost = fakeHost();
		const secondHandle = createMemoryLayeredPlugin(secondHost.api, { adapter: failingSave });
		const secondCtx = makeCtx({ namespace: "persist-failure" });
		const savedWithFailure = await callTool(
			secondHost.tools,
			PLUGIN_TOOLS.remember,
			{ layer: "L2", content: "still in memory" },
			secondCtx,
		);
		expect(savedWithFailure.ok).toBe(true);
		expect((savedWithFailure.warnings as string[]).join(" ")).toContain("persistence failed");
		expect(secondHandle.store.size).toBe(1);
		expect(
			(await callTool(secondHost.tools, PLUGIN_TOOLS.search, { query: "still in memory" }, secondCtx)).count,
		).toBe(1);
	});

	test("honours injected store, maxRecords and now options", async () => {
		const customStore = createMemoryStore({ now: () => new Date("2026-03-01T00:00:00.000Z") });
		const { api, tools } = fakeHost();
		const handle = createMemoryLayeredPlugin(api, { store: customStore });
		expect(handle.store).toBe(customStore);
		const ctx = makeCtx({ namespace: "options-local" });
		await callTool(tools, PLUGIN_TOOLS.remember, { layer: "L1", content: "option summary" }, ctx);
		const summary = customStore.list({
			audience: "local",
			scopes: [namespaceScope("options-local")],
			sessionId: "local-session",
			layers: ["L1"],
		});
		expect(summary).toHaveLength(1);
		expect(summary[0]!.createdAt).toBe("2026-03-01T00:00:00.000Z");

		const cappedHost = fakeHost();
		createMemoryLayeredPlugin(cappedHost.api, { maxRecords: 1, now: () => new Date("2026-01-01T00:00:00.000Z") });
		const cappedCtx = makeCtx({ namespace: "capped-local" });
		expect(
			(await callTool(cappedHost.tools, PLUGIN_TOOLS.remember, { layer: "L4", content: "one" }, cappedCtx)).ok,
		).toBe(true);
		expect(
			await callTool(cappedHost.tools, PLUGIN_TOOLS.remember, { layer: "L4", content: "two" }, cappedCtx),
		).toMatchObject({ ok: false, reason: "store-full" });
	});
});
