import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import memoryLayeredPlugin, { PLUGIN_COMMAND, PLUGIN_TOOLS } from "../index.ts";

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
		expect(pkg.version).toBe("0.1.0");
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
	test("registers the five tools with correct approval tiers and the slash command", () => {
		const { api, tools, commands } = fakeHost();
		memoryLayeredPlugin(api);
		expect([...tools.keys()].sort()).toEqual(
			[
				PLUGIN_TOOLS.status,
				PLUGIN_TOOLS.search,
				PLUGIN_TOOLS.remember,
				PLUGIN_TOOLS.review,
				PLUGIN_TOOLS.promote,
			].sort(),
		);
		expect(tools.get(PLUGIN_TOOLS.status)?.approval).toBe("read");
		expect(tools.get(PLUGIN_TOOLS.search)?.approval).toBe("read");
		expect(tools.get(PLUGIN_TOOLS.review)?.approval).toBe("read");
		expect(tools.get(PLUGIN_TOOLS.remember)?.approval).toBe("write");
		expect(tools.get(PLUGIN_TOOLS.promote)?.approval).toBe("write");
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
