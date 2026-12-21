import { describe, expect, test } from "bun:test";
import type { MemoryRecord } from "../src/model.ts";
import {
	DEFAULT_RECALL_MAX_TOKENS,
	MAX_RECALL_TOKENS,
	estimateTokens,
	packRecall,
} from "../src/recall.ts";
import { namespaceScope } from "../src/scopes.ts";
import { createMemoryStore, type LayeredMemoryStore } from "../src/store.ts";

const scope = namespaceScope("recall-test");

function makeClock(start = "2026-01-01T00:00:00.000Z") {
	let ms = Date.parse(start);
	return {
		now: () => new Date(ms),
		advanceDays(days: number) {
			ms += days * 86_400_000;
		},
	};
}

function candidatesFrom(
	store: LayeredMemoryStore,
	sessionId = "session-1",
): Array<{ record: MemoryRecord }> {
	return store.list({ audience: "local", scopes: [scope], sessionId }).map(record => ({ record }));
}

describe("token estimation", () => {
	test("counts CJK as one token and ASCII as four characters per token", () => {
		expect(estimateTokens("")).toBe(0);
		expect(estimateTokens("abcd")).toBe(1);
		expect(estimateTokens("abcde")).toBe(2);
		expect(estimateTokens("abcdefgh")).toBe(2);
		expect(estimateTokens("你好世界")).toBe(4);
		expect(estimateTokens("hello 你好")).toBe(4);
		expect(estimateTokens("😀")).toBe(1);
	});
});

describe("recall packing", () => {
	test("orders sections L1-L4, cites records and bounds usage", () => {
		const clock = makeClock();
		const store = createMemoryStore({ now: clock.now });
		store.setSessionSummary({ scope, sessionId: "session-1", content: "Current session launch notes" });
		store.remember({ layer: "L2", scope, content: "User prefers concise release notes", importance: 0.9 });
		store.remember({ layer: "L3", scope, content: "Launch retro happened on Friday", importance: 0.6 });
		store.remember({ layer: "L4", scope, content: "Release checklist reference", importance: 0.4 });
		const candidates = candidatesFrom(store);
		expect(candidates).toHaveLength(4);

		const packed = packRecall(candidates, {
			query: "launch release",
			maxTokens: 200,
			now: clock.now(),
		});
		expect(packed.sections.map(section => section.layer)).toEqual(["L1", "L2", "L3", "L4"]);
		expect(packed.hits.length).toBeGreaterThan(0);
		for (const hit of packed.hits) {
			expect(packed.context).toContain(`[${hit.record.id}]`);
		}
		expect(packed.usage.maxTokens).toBe(200);
		expect(packed.usage.usedTokens).toBe(estimateTokens(packed.context));
		expect(packed.usage.usedTokens).toBeLessThanOrEqual(200);
		expect(packed.usage.includedCount).toBe(packed.hits.length);
		expect(packed.usage.estimatedTokens).toBe(packed.usage.usedTokens);
		const l1 = packed.hits.findIndex(hit => hit.record.layer === "L1");
		const l2 = packed.hits.findIndex(hit => hit.record.layer === "L2");
		const l3 = packed.hits.findIndex(hit => hit.record.layer === "L3");
		const l4 = packed.hits.findIndex(hit => hit.record.layer === "L4");
		expect(l1).toBeLessThan(l2);
		expect(l2).toBeLessThan(l3);
		expect(l3).toBeLessThan(l4);
	});

	test("deduplicates normalized content and filters layers", () => {
		const clock = makeClock();
		const store = createMemoryStore({ now: clock.now });
		store.remember({ layer: "L2", scope, content: "Same   Fact" });
		store.remember({ layer: "L3", scope, content: "same fact" });
		store.remember({ layer: "L4", scope, content: "Different fact" });
		const candidates = candidatesFrom(store);

		const packed = packRecall(candidates, { query: "", now: clock.now() });
		expect(packed.hits).toHaveLength(2);
		expect(packed.usage.dedupedCount).toBe(1);
		expect(packed.hits[0]!.record.layer).toBe("L2");

		const onlyDiary = packRecall(candidates, {
			query: "",
			layers: ["L3"],
			now: clock.now(),
		});
		expect(onlyDiary.hits.map(hit => hit.record.layer)).toEqual(["L3"]);
		expect(onlyDiary.sections.map(section => section.layer)).toEqual(["L3"]);

		const none = packRecall(candidates, { query: "", layers: [], now: clock.now() });
		expect(none.context).toBe("");
		expect(none.hits).toEqual([]);
		expect(none.usage.includedCount).toBe(0);
	});

	test("combines lexical score, importance and recency", () => {
		const clock = makeClock();
		const store = createMemoryStore({ now: clock.now });
		const exact = store.remember({
			layer: "L2",
			scope,
			title: "TypeScript",
			content: "User prefers TypeScript for services",
			importance: 0.8,
		});
		const partial = store.remember({
			layer: "L2",
			scope,
			content: "A note that mentions typescript once",
			importance: 0.2,
		});
		expect(exact.ok && partial.ok).toBe(true);
		const packed = packRecall(candidatesFrom(store), {
			query: "TypeScript",
			now: clock.now(),
		});
		expect(packed.hits[0]!.record.id).toBe(exact.ok ? exact.record.id : "");
		expect(packed.hits[0]!.lexicalScore).toBeGreaterThan(packed.hits[1]!.lexicalScore);

		const importantFirst = createMemoryStore({ now: clock.now });
		const high = importantFirst.remember({
			layer: "L2",
			scope,
			content: "alpha shared token high importance",
			importance: 0.95,
		});
		const low = importantFirst.remember({
			layer: "L2",
			scope,
			content: "alpha shared token low importance",
			importance: 0.05,
		});
		expect(high.ok && low.ok).toBe(true);
		const importantPacked = packRecall(
			candidatesFrom(importantFirst),
			{ query: "alpha shared token", now: clock.now() },
		);
		expect(importantPacked.hits[0]!.record.id).toBe(high.ok ? high.record.id : "");

		const recency = createMemoryStore({ now: clock.now });
		recency.remember({ layer: "L2", scope, content: "beta shared token old", importance: 0.5 });
		clock.advanceDays(10);
		const fresh = recency.remember({
			layer: "L2",
			scope,
			content: "beta shared token new",
			importance: 0.5,
		});
		expect(fresh.ok).toBe(true);
		const recentPacked = packRecall(candidatesFrom(recency), {
			query: "beta shared token",
			now: clock.now(),
		});
		expect(recentPacked.hits[0]!.record.id).toBe(fresh.ok ? fresh.record.id : "");
	});

	test("clips long records to the token budget and caps maxTokens", () => {
		const clock = makeClock();
		const store = createMemoryStore({ now: clock.now });
		store.remember({ layer: "L4", scope, content: "knowledge ".repeat(400) });
		const packed = packRecall(candidatesFrom(store), {
			query: "knowledge",
			maxTokens: 60,
			now: clock.now(),
		});
		expect(packed.hits).toHaveLength(1);
		expect(packed.hits[0]!.truncated).toBe(true);
		expect(packed.context).toContain("…");
		expect(packed.usage.usedTokens).toBeLessThanOrEqual(60);
		expect(packed.usage.truncated).toBe(true);

		expect(packRecall([], { maxTokens: 99_999 }).usage.maxTokens).toBe(MAX_RECALL_TOKENS);
		expect(packRecall([], {}).usage.maxTokens).toBe(DEFAULT_RECALL_MAX_TOKENS);
		expect(() => packRecall([], { maxTokens: 0 })).toThrow();
		expect(() => packRecall([], { limit: -1 })).toThrow();
		expect(() => packRecall([], { layers: ["L9" as never] })).toThrow();
	});

	test("respects the record limit and reports truncation", () => {
		const clock = makeClock();
		const store = createMemoryStore({ now: clock.now });
		for (let index = 0; index < 4; index += 1) {
			store.remember({ layer: "L3", scope, content: `diary item ${index}` });
		}
		const packed = packRecall(candidatesFrom(store), {
			query: "",
			limit: 2,
			now: clock.now(),
		});
		expect(packed.hits).toHaveLength(2);
		expect(packed.usage.truncated).toBe(true);
		expect(packed.sections[0]!.recordIds).toHaveLength(2);

		const zero = packRecall(candidatesFrom(store), {
			query: "",
			limit: 0,
			now: clock.now(),
		});
		expect(zero.context).toBe("");
		expect(zero.hits).toEqual([]);
	});
});
