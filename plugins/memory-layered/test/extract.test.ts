import { describe, expect, test } from "bun:test";
import {
	MAX_EXTRACTION_CORE,
	MAX_EXTRACTION_DIARY,
	applyExtraction,
	buildExtractionPrompt,
	firstJsonObject,
	parseExtraction,
	stripJsonFences,
	validateExtraction,
} from "../src/extract.ts";
import {
	conversationScope,
	dmScope,
	namespaceScope,
	personaScope,
} from "../src/scopes.ts";
import { createMemoryStore } from "../src/store.ts";

const group = conversationScope("inst-1", "profile-1", "group-extract");
const coreUpsert = {
	action: "upsert",
	key: "pref.drink",
	value: "  User prefers green tea\nwith no sugar  ",
	title: "Drink",
	tags: ["pref", "pref", "drink"],
	confidence: 0.8,
	reason: "stated twice",
};
const diaryAdd = {
	action: "add",
	occurred_at: "2026-02-01T10:00:00.000Z",
	summary: "User started a new role",
	title: "Role",
	tags: ["work"],
	confidence: 0.7,
};

describe("extraction parsing", () => {
	test("accepts objects, fenced JSON and the first JSON object", () => {
		const fenced = `Here is the extraction:\n\`\`\`json\n${JSON.stringify({
			core: [coreUpsert],
			diary: [diaryAdd],
		})}\n\`\`\`\ntrailing prose {"core":[]}`;
		const parsed = parseExtraction(fenced);
		expect(parsed.ok).toBe(true);
		expect(parsed.errors).toEqual([]);
		expect(parsed.core).toHaveLength(1);
		expect(parsed.diary).toHaveLength(1);
		const core = parsed.core[0]!;
		expect(core.action).toBe("upsert");
		if (core.action === "upsert") {
			expect(core.value).toBe("User prefers green tea with no sugar");
			expect(core.tags).toEqual(["pref", "drink"]);
			expect(core.title).toBe("Drink");
			expect(core.reason).toBe("stated twice");
		}
		expect(parsed.diary[0]!.occurredAt).toBe("2026-02-01T10:00:00.000Z");

		expect(validateExtraction({ core: [], diary: [] }).ok).toBe(true);
		expect(stripJsonFences("```json\n{\"core\":[]}\n```")).toBe('{"core":[]}');
		expect(firstJsonObject('prefix {"a":{"b":1}} suffix')).toBe('{"a":{"b":1}}');
		expect(firstJsonObject("no braces")).toBeUndefined();
	});

	test("returns structured errors instead of throwing for malformed input", () => {
		for (const [input, code] of [
			["not json", "invalid-json"],
			[[], "malformed-extraction"],
			[null, "malformed-extraction"],
			[{}, "missing-sections"],
			[{ core: "nope" }, "malformed-core"],
			[{ diary: {} }, "malformed-diary"],
			[undefined, "malformed-extraction"],
		] as const) {
			const parsed = parseExtraction(input);
			expect(parsed.ok).toBe(false);
			expect(parsed.errors[0]?.code).toBe(code);
			expect(parsed.core).toEqual([]);
			expect(parsed.diary).toEqual([]);
		}
		expect(parseExtraction('{"core":').errors[0]?.code).toBe("invalid-json");
	});

	test("enforces schema fields, confidence gates, limits and tags", () => {
		const parsed = parseExtraction({
			core: [
				{ ...coreUpsert, key: "Bad Key" },
				{ ...coreUpsert, key: "a".repeat(65) },
				{ ...coreUpsert, key: "pref.ok", confidence: 0.59 },
				{ ...coreUpsert, key: "pref.delete", action: "delete", confidence: 0.89 },
				{ ...coreUpsert, key: "pref.delete.ok", action: "delete", confidence: 0.9 },
			],
			diary: [
				{ ...diaryAdd, confidence: 0.54 },
				{ ...diaryAdd, confidence: 0.55, summary: "ok diary" },
				{ ...diaryAdd, occurred_at: "not-a-date" },
			],
		});
		expect(parsed.ok).toBe(true);
		expect(parsed.core.map(entry => entry.key)).toEqual(["pref.delete.ok"]);
		expect(parsed.diary.map(entry => entry.summary)).toEqual(["ok diary"]);
		const other = parseExtraction({
			core: [
				{ ...coreUpsert, key: "pref.none", action: "none" },
				{ ...coreUpsert, key: "pref.value", value: "x".repeat(1001) },
				{ ...coreUpsert, key: "pref.tags", tags: Array.from({ length: 17 }, (_, i) => `t${i}`) },
			],
			diary: [],
		});
		const codes = [...parsed.skipped, ...other.skipped].map(entry => entry.code);
		expect(codes).toContain("invalid-key");
		expect(codes).toContain("low-confidence");
		expect(codes).toContain("action-none");
		expect(codes).toContain("value-too-long");
		expect(codes).toContain("invalid-tags");
		expect(codes).toContain("invalid-occurred-at");

		const oversized = parseExtraction({
			core: Array.from({ length: MAX_EXTRACTION_CORE + 1 }, (_, index) => ({
				...coreUpsert,
				key: `core.${index}`,
				value: `value ${index}`,
			})),
			diary: Array.from({ length: MAX_EXTRACTION_DIARY + 1 }, (_, index) => ({
				...diaryAdd,
				summary: `diary ${index}`,
			})),
		});
		expect(oversized.core).toHaveLength(MAX_EXTRACTION_CORE);
		expect(oversized.diary).toHaveLength(MAX_EXTRACTION_DIARY);
		expect(oversized.skipped.filter(entry => entry.code === "limit-exceeded")).toHaveLength(2);
		expect(oversized.warnings.join(" ")).toContain("limited");
	});

	test("skips credentials with a warning and never stores them", () => {
		const parsed = parseExtraction({
			core: [
				{
					...coreUpsert,
					key: "secret.token",
					value: "Use api_key: fake-value-12345 for the demo",
				},
				{
					...coreUpsert,
					key: "secret.tag",
					value: "safe value",
					tags: ["ghp_AAAAAAAAAAAAAAAAAAAAAAAA"],
				},
				{ ...coreUpsert, key: "safe.value", value: "safe value" },
			],
			diary: [],
		});
		expect(parsed.ok).toBe(true);
		expect(parsed.core.map(entry => entry.key)).toEqual(["safe.value"]);
		expect(parsed.warnings.length).toBeGreaterThanOrEqual(2);
		expect(parsed.warnings.join(" ")).toContain("credential");
		expect(parsed.skipped.map(entry => entry.code)).toContain("secret");
	});
});

describe("extraction application", () => {
	test("upserts L2 by coreKey and appends L3 with source and timestamp", () => {
		const store = createMemoryStore({ now: () => new Date("2026-01-01T00:00:00.000Z") });
		const parsed = parseExtraction({ core: [coreUpsert], diary: [diaryAdd] });
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		const applied = applyExtraction(store, parsed, {
			scope: group,
			sessionId: "s1",
			now: "2026-02-02T00:00:00.000Z",
			source: "extract-test",
		});
		expect(applied.ok).toBe(true);
		expect(applied.changed).toBe(true);
		expect(applied.applied).toHaveLength(2);
		expect(applied.skipped).toEqual([]);

		const core = store.list({ audience: "group", scopes: [group], sessionId: "s1", layers: ["L2"] });
		expect(core).toHaveLength(1);
		expect(core[0]!.coreKey).toBe("pref.drink");
		expect(core[0]!.content).toBe("User prefers green tea with no sugar");
		expect(core[0]!.source).toBe("extract-test");
		expect(core[0]!.importance).toBe(0.8);
		expect(core[0]!.tags).toEqual(["pref", "drink"]);

		const diary = store.list({ audience: "group", scopes: [group], sessionId: "s1", layers: ["L3"] });
		expect(diary).toHaveLength(1);
		expect(diary[0]!.occurredAt).toBe("2026-02-01T10:00:00.000Z");
		expect(diary[0]!.source).toBe("extract-test");

		const defaulted = parseExtraction({
			diary: [{ action: "add", summary: "No explicit timestamp", confidence: 0.7 }],
		});
		expect(defaulted.ok).toBe(true);
		if (!defaulted.ok) return;
		const second = applyExtraction(store, defaulted, {
			scope: group,
			now: "2026-02-03T00:00:00.000Z",
		});
		expect(second.changed).toBe(true);
		const diaryAfter = store.list({ audience: "group", scopes: [group], sessionId: "s1", layers: ["L3"] });
		expect(diaryAfter.some(record => record.occurredAt === "2026-02-03T00:00:00.000Z")).toBe(true);
	});

	test("deletes core records by key and reports missing deletes", () => {
		const store = createMemoryStore({ now: () => new Date("2026-01-01T00:00:00.000Z") });
		const first = store.remember({
			layer: "L2",
			scope: group,
			coreKey: "pref.delete",
			content: "temporary fact",
		});
		expect(first.ok).toBe(true);
		const parsed = parseExtraction({
			core: [
				{ action: "delete", key: "pref.delete", confidence: 0.95 },
				{ action: "delete", key: "pref.missing", confidence: 0.95 },
			],
			diary: [],
		});
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		const result = applyExtraction(store, parsed, { scope: group, source: "extract-test" });
		expect(result.ok).toBe(true);
		expect(result.changed).toBe(true);
		expect(result.applied).toHaveLength(1);
		expect(result.applied[0]!.kind).toBe("core-delete");
		expect(result.skipped.map(entry => entry.code)).toContain("not-found");
		expect(store.list({ audience: "group", scopes: [group], layers: ["L2"] })).toEqual([]);

		const personaParsed = parseExtraction({ core: [coreUpsert], diary: [] });
		expect(personaParsed.ok).toBe(true);
		if (!personaParsed.ok) return;
		const rejected = applyExtraction(store, personaParsed, {
			scope: personaScope("inst-1", "profile-1"),
		});
		expect(rejected.ok).toBe(false);
		expect(rejected.reason).toBe("persona-scope-reserved");
		expect(rejected.changed).toBe(false);

		const invalid = applyExtraction(store, personaParsed, {
			scope: { kind: "dm", key: "bad" },
		});
		expect(invalid.ok).toBe(false);
		expect(invalid.reason).toBe("invalid-scope");

		const dmParsed = parseExtraction({ diary: [diaryAdd] });
		expect(dmParsed.ok).toBe(true);
		if (!dmParsed.ok) return;
		const dmResult = applyExtraction(store, dmParsed, {
			scope: dmScope("inst-1", "profile-1", "dm-extract"),
		});
		expect(dmResult.ok).toBe(true);
		expect(dmResult.applied[0]!.status).toBe("added");
	});

	test("store.deleteCore rejects persona, validates keys and keeps indexes consistent", () => {
		const store = createMemoryStore();
		const created = store.remember({
			layer: "L2",
			scope: namespaceScope("local-delete"),
			coreKey: "pref.timezone",
			content: "User prefers UTC",
		});
		expect(created.ok).toBe(true);
		expect(store.deleteCore({ scope: personaScope("i", "p"), coreKey: "pref.timezone" })).toEqual({
			deleted: false,
		});
		expect(store.deleteCore({ scope: namespaceScope("local-delete"), coreKey: "bad key" })).toEqual({
			deleted: false,
		});
		expect(store.deleteCore({ scope: namespaceScope("local-delete"), coreKey: "pref.missing" })).toEqual({
			deleted: false,
		});
		const deleted = store.deleteCore({
			scope: namespaceScope("local-delete"),
			coreKey: "pref.timezone",
		});
		expect(deleted.deleted).toBe(true);
		expect(deleted.record?.content).toBe("User prefers UTC");
		const reAdded = store.remember({
			layer: "L2",
			scope: namespaceScope("local-delete"),
			coreKey: "pref.timezone",
			content: "User prefers UTC again",
		});
		expect(reAdded.ok && reAdded.status).toBe("added");
		expect(store.deleteCore({ scope: namespaceScope("local-delete"), coreKey: "pref.timezone" }).deleted).toBe(
			true,
		);
	});
});

describe("extraction prompt", () => {
	test("is bounded, original and includes the transcript and options", () => {
		const prompt = buildExtractionPrompt("User: I like tea.", {
			now: "2026-02-01T00:00:00.000Z",
			context: "Direct message",
			maxCore: 3,
			maxDiary: 2,
			maxTextChars: 8,
		});
		expect(prompt).toContain("User: I");
		expect(prompt).not.toContain("like tea.");
		expect(prompt).toContain("2026-02-01T00:00:00.000Z");
		expect(prompt).toContain("Direct message");
		expect(prompt).toContain("at most 3 core entries");
		expect(prompt).toContain("at most 2 diary entries");
		expect(prompt).toContain('"core"');
		expect(prompt).toContain('"diary"');
		expect(prompt).toContain("Never include passwords");
		expect(buildExtractionPrompt("", { now: "2026-02-01T00:00:00.000Z" })).toContain("Transcript start");
	});
});
