import { describe, expect, test } from "bun:test";
import {
	LAYER_SPECS,
	MEMORY_LAYERS,
	normalizeForDedupe,
	normalizeRememberInput,
	scoreRecord,
	tokenizeQuery,
	type MemoryLayer,
	type MemoryRecord,
} from "../src/model.ts";
import {
	assertSafeReadSet,
	conversationScope,
	dmScope,
	isValidScope,
	namespaceScope,
	personaScope,
	resolveHostScopeAccess,
	resolveScopeContext,
	scopeEquals,
	scopeSegment,
	teamScope,
	type MemoryScope,
} from "../src/scopes.ts";
import { LayeredMemoryStore, createMemoryStore } from "../src/store.ts";
import { MemoryTransferError, type ImportOptions } from "../src/transfer.ts";

function makeClock(start = "2026-01-01T00:00:00.000Z") {
	let ms = Date.parse(start);
	return {
		now: () => new Date(ms),
		advanceDays(days: number) {
			ms += days * 86_400_000;
		},
		set(iso: string) {
			ms = Date.parse(iso);
		},
	};
}

const persona = personaScope("inst-1", "profile-1");
const groupA = conversationScope("inst-1", "profile-1", "group-a");
const groupB = conversationScope("inst-1", "profile-1", "group-b");
const threadA = conversationScope("inst-1", "profile-1", "group-a", "thread-1");
const dm1 = dmScope("inst-1", "profile-1", "dm-a");
const dm2 = dmScope("inst-1", "profile-1", "dm-b");
const team1 = teamScope("team-1");
const local = namespaceScope("local");

function groupAccess(scope: MemoryScope = groupA, sessionId?: string) {
	return {
		audience: "group" as const,
		scopes: [persona, scope],
		...(sessionId !== undefined ? { sessionId } : {}),
	};
}

function dmAccess(scope: MemoryScope = dm1, sessionId?: string) {
	return {
		audience: "dm" as const,
		scopes: [persona, scope],
		...(sessionId !== undefined ? { sessionId } : {}),
	};
}

describe("scope keys and privacy policy", () => {
	test("builds Zeta-aligned scope keys and distinguishes all tuples", () => {
		expect(persona).toEqual({ kind: "persona", key: "im-persona:inst-1:profile-1" });
		expect(groupA).toEqual({ kind: "conversation", key: "im-conversation:inst-1:profile-1:group-a" });
		expect(threadA.key).toBe("im-conversation:inst-1:profile-1:group-a:thread:thread-1");
		expect(dm1).toEqual({ kind: "dm", key: "im-dm:inst-1:profile-1:dm-a" });
		expect(team1).toEqual({ kind: "team", key: "team:team-1" });
		expect(namespaceScope().key).toBe("local");

		expect(scopeSegment("a:b")).not.toBe(scopeSegment("a~3Ab"));
		expect(scopeSegment("a:b")).not.toBe(scopeSegment("a-b"));
		expect(scopeSegment("a b")).toContain("~20");
		expect(scopeSegment("")).toBe("_");
		expect(scopeSegment(".")).toBe("_.");
		expect(scopeSegment("..")).toBe("_..");
		expect(conversationScope("a:b", "c", "d").key).not.toBe(conversationScope("a", "b:c", "d").key);
		expect(personaScope("Inst", "Prof").key).not.toBe(personaScope("inst", "prof").key);
		expect(() => personaScope("  ", "p")).toThrow();
		expect(() => conversationScope("i", "p", "c", "  ")).toThrow();
	});

	test("validates scope kinds against key prefixes", () => {
		expect(isValidScope(persona)).toBe(true);
		expect(isValidScope(groupA)).toBe(true);
		expect(isValidScope(dm1)).toBe(true);
		expect(isValidScope(team1)).toBe(true);
		expect(isValidScope(local)).toBe(true);
		expect(isValidScope({ kind: "persona", key: dm1.key })).toBe(false);
		expect(isValidScope({ kind: "dm", key: groupA.key })).toBe(false);
		expect(isValidScope({ kind: "conversation", key: "im-conversation:only-two" })).toBe(false);
		expect(isValidScope({ kind: "namespace", key: "   " })).toBe(false);
		expect(isValidScope({ kind: "unknown", key: "x" })).toBe(false);
		expect(isValidScope(null)).toBe(false);
	});

	test("resolves group, DM and Team contexts with ordered safe read sets", () => {
		const group = resolveScopeContext({
			instanceId: "inst-1",
			profileId: "profile-1",
			conversationId: "group-a",
		});
		expect(group.audience).toBe("group");
		expect(group.read).toEqual([persona, groupA]);
		expect(group.write).toEqual(groupA);
		expect(group.promotion).toEqual(persona);
		expect(group.teamSafe).toEqual([persona, groupA]);

		const thread = resolveScopeContext({
			instanceId: "inst-1",
			profileId: "profile-1",
			conversationId: "group-a",
			threadId: "thread-1",
		});
		expect(thread.read).toEqual([persona, threadA]);

		const dm = resolveScopeContext({
			instanceId: "inst-1",
			profileId: "profile-1",
			conversationId: "dm-a",
			kind: "dm",
		});
		expect(dm.audience).toBe("dm");
		expect(dm.read).toEqual([persona, dm1]);
		expect(dm.write).toEqual(dm1);
		expect(dm.teamSafe).toEqual([persona]);
		expect(() =>
			resolveScopeContext({
				instanceId: "inst-1",
				profileId: "profile-1",
				conversationId: "dm-a",
				kind: "dm",
				threadId: "thread-1",
			}),
		).toThrow();

		const team = resolveScopeContext({
			instanceId: "inst-1",
			profileId: "profile-1",
			conversationId: "group-a",
			kind: "team",
			teamId: "team-1",
		});
		expect(team.audience).toBe("team");
		expect(team.read).toEqual([persona, team1, groupA]);
		expect(team.write).toEqual(groupA);
		expect(team.teamSafe).toEqual([persona, team1, groupA]);
		expect(() =>
			resolveScopeContext({
				instanceId: "inst-1",
				profileId: "profile-1",
				conversationId: "group-a",
				kind: "team",
			}),
		).toThrow();
	});

	test("group and Team read sets can never include a private DM", () => {
		expect(() => assertSafeReadSet("group", [persona, dm1])).toThrow();
		expect(() => assertSafeReadSet("group", [dm1])).toThrow();
		expect(() => assertSafeReadSet("team", [persona, team1, dm1])).toThrow();
		expect(() => assertSafeReadSet("group", [persona, groupA, groupB])).toThrow();
		expect(() => assertSafeReadSet("dm", [persona, groupA])).toThrow();
		expect(() => assertSafeReadSet("dm", [persona, dm1, dm2])).toThrow();
		expect(() => assertSafeReadSet("group", [persona, persona])).toThrow();
		expect(() => assertSafeReadSet("group", [persona, team1])).toThrow();
		expect(assertSafeReadSet("dm", [persona, dm1])).toEqual([persona, dm1]);
		expect(assertSafeReadSet("group", [persona, groupA])).toEqual([persona, groupA]);
		expect(assertSafeReadSet("team", [persona, team1, groupA])).toEqual([persona, team1, groupA]);
		expect(assertSafeReadSet("local", [persona, dm1, team1])).toEqual([persona, dm1, team1]);
	});

	test("maps host Zeta scopes and legacy namespace fallback fail-closed", () => {
		const hostGroup = resolveHostScopeAccess(
			{
				persona: { kind: "persona", key: persona.key },
				conversation: { kind: "conversation", key: groupA.key },
				read: [
					{ kind: "persona", key: persona.key },
					{ kind: "conversation", key: groupA.key },
				],
				write: { kind: "conversation", key: groupA.key },
			},
			undefined,
		);
		expect(hostGroup.audience).toBe("group");
		expect(hostGroup.read).toEqual([persona, groupA]);
		expect(hostGroup.write).toEqual(groupA);
		expect(hostGroup.promotion).toEqual(persona);
		expect(hostGroup.source).toBe("im");

		const hostDm = resolveHostScopeAccess(
			{
				persona: { kind: "persona", key: persona.key },
				conversation: { kind: "private-dm", key: dm1.key },
				read: [
					{ kind: "persona", key: persona.key },
					{ kind: "private-dm", key: dm1.key },
				],
				write: { kind: "private-dm", key: dm1.key },
			},
			undefined,
		);
		expect(hostDm.audience).toBe("dm");
		expect(hostDm.read).toEqual([persona, dm1]);
		expect(hostDm.write).toEqual(dm1);

		const legacy = resolveHostScopeAccess(undefined, "im-old-namespace");
		expect(legacy).toEqual({
			audience: "local",
			read: [{ kind: "namespace", key: "im-old-namespace" }],
			write: { kind: "namespace", key: "im-old-namespace" },
			source: "namespace",
		});
		const fallback = resolveHostScopeAccess(null, undefined);
		expect(fallback.write).toEqual({ kind: "namespace", key: "local" });
		expect(fallback.promotion).toBeUndefined();

		expect(() =>
			resolveHostScopeAccess({
				persona: { kind: "persona", key: persona.key },
				conversation: { kind: "conversation", key: groupA.key },
				read: [
					{ kind: "persona", key: persona.key },
					{ kind: "private-dm", key: dm1.key },
				],
				write: { kind: "conversation", key: groupA.key },
			}),
		).toThrow();
		expect(() =>
			resolveHostScopeAccess({
				persona: { kind: "persona", key: persona.key },
				conversation: { kind: "conversation", key: groupA.key },
				read: [
					{ kind: "persona", key: persona.key },
					{ kind: "conversation", key: groupA.key },
				],
				write: { kind: "persona", key: persona.key },
			}),
		).toThrow();
		expect(() =>
			resolveHostScopeAccess({
				persona: { kind: "persona", key: "bad" },
				conversation: { kind: "conversation", key: groupA.key },
			}),
		).toThrow();
	});
});

describe("layers, validation and deduplication", () => {
	test("exposes the four layer definitions with limits and review windows", () => {
		expect(MEMORY_LAYERS).toEqual(["L1", "L2", "L3", "L4"]);
		expect(LAYER_SPECS.L1.name).toBe("session-summary");
		expect(LAYER_SPECS.L2.name).toBe("core");
		expect(LAYER_SPECS.L3.name).toBe("diary");
		expect(LAYER_SPECS.L4.name).toBe("knowledge");
		expect(LAYER_SPECS.L1.maxContentChars).toBeLessThan(LAYER_SPECS.L4.maxContentChars);
		expect(LAYER_SPECS.L1.reviewWindowDays).toBeLessThan(LAYER_SPECS.L2.reviewWindowDays);
	});

	test("validates remember input and reserves persona writes", () => {
		const ok = normalizeRememberInput({
			layer: "L2",
			scope: groupA,
			content: "  User prefers   tea\n",
			tags: [" Pref ", "pref", "Drinks"],
			coreKey: "pref.drink",
			importance: 0.9,
		});
		expect(ok.ok).toBe(true);
		if (ok.ok) {
			expect(ok.value.content).toBe("User prefers   tea");
			expect(ok.value.tags).toEqual(["Pref", "Drinks"]);
			expect(ok.value.coreKey).toBe("pref.drink");
		}

		expect(normalizeRememberInput({ layer: "L2", scope: persona, content: "x" })).toEqual({
			ok: false,
			reason: "persona-scope-reserved",
		});
		expect(
			normalizeRememberInput({ layer: "L2", scope: persona, content: "x" }, { allowPersonaScope: true }).ok,
		).toBe(true);
		expect(normalizeRememberInput({ layer: "L1", scope: groupA, content: "x" })).toEqual({
			ok: false,
			reason: "session-id-required",
		});
		expect(normalizeRememberInput({ layer: "L1", scope: persona, content: "x", sessionId: "s" })).toEqual({
			ok: false,
			reason: "persona-scope-reserved",
		});
		expect(
			normalizeRememberInput({ layer: "L1", scope: persona, content: "x", sessionId: "s" }, { allowPersonaScope: true }),
		).toEqual({ ok: false, reason: "invalid-scope" });
		expect(
			normalizeRememberInput({ layer: "L1", scope: team1, content: "x", sessionId: "s" }),
		).toEqual({ ok: false, reason: "invalid-scope" });
		expect(
			normalizeRememberInput({ layer: "L2", scope: groupA, content: "x", sessionId: "s" }),
		).toEqual({ ok: false, reason: "session-id-not-allowed" });
		expect(normalizeRememberInput({ layer: "L2", scope: groupA, content: "   " })).toEqual({
			ok: false,
			reason: "empty-content",
		});
		expect(
			normalizeRememberInput({ layer: "L2", scope: groupA, content: "x".repeat(1001) }),
		).toEqual({ ok: false, reason: "content-too-long" });
		expect(normalizeRememberInput({ layer: "L2", scope: groupA, content: "bad\u0001text" })).toEqual({
			ok: false,
			reason: "invalid-content",
		});
		expect(normalizeRememberInput({ layer: "L2", scope: groupA, content: "x", coreKey: "a b" })).toEqual({
			ok: false,
			reason: "invalid-core-key",
		});
		expect(normalizeRememberInput({ layer: "L3", scope: groupA, content: "x", coreKey: "k" })).toEqual({
			ok: false,
			reason: "core-key-not-allowed",
		});
		expect(
			normalizeRememberInput({ layer: "L3", scope: groupA, content: "x", occurredAt: "not-a-date" }),
		).toEqual({ ok: false, reason: "invalid-occurred-at" });
		expect(
			normalizeRememberInput({ layer: "L2", scope: groupA, content: "x", occurredAt: "2026-01-01T00:00:00Z" }),
		).toEqual({ ok: false, reason: "occurred-at-not-allowed" });
		expect(
			normalizeRememberInput({
				layer: "L3",
				scope: groupA,
				content: "x",
				occurredAt: "2026-01-02T00:00:00.000Z",
			}),
		).toMatchObject({ ok: true, value: { occurredAt: "2026-01-02T00:00:00.000Z" } });
		expect(
			normalizeRememberInput({
				layer: "L2",
				scope: groupA,
				content: "x",
				tags: Array.from({ length: 17 }, (_, index) => `t${index}`),
			}),
		).toEqual({ ok: false, reason: "invalid-tags" });
		expect(
			normalizeRememberInput({ layer: "L2", scope: groupA, content: "x", tags: ["a".repeat(49)] }),
		).toEqual({ ok: false, reason: "invalid-tags" });
		expect(normalizeRememberInput({ layer: "L2", scope: groupA, content: "x", importance: 1.1 })).toEqual({
			ok: false,
			reason: "invalid-importance",
		});
		expect(normalizeRememberInput({ layer: "L9" as never, scope: groupA, content: "x" })).toEqual({
			ok: false,
			reason: "invalid-layer",
		});
		expect(normalizeRememberInput({ layer: "L2", scope: { kind: "dm", key: "bad" }, content: "x" })).toEqual({
			ok: false,
			reason: "invalid-scope",
		});
	});

	test("deduplicates content, upserts core keys and replaces L1 summaries", () => {
		const clock = makeClock();
		const store = createMemoryStore({ now: clock.now });

		const core1 = store.remember({
			layer: "L2",
			scope: groupA,
			coreKey: "pref.language",
			content: "User prefers TypeScript",
			tags: ["pref"],
		});
		expect(core1.ok && core1.status).toBe("added");
		const core1Id = core1.ok ? core1.record.id : "";

		const dupCore = store.remember({
			layer: "L2",
			scope: groupA,
			coreKey: "pref.language",
			content: "  user   PREFERS typescript ",
		});
		expect(dupCore.ok && dupCore.status).toBe("duplicate");
		expect(dupCore.ok && dupCore.record.id).toBe(core1Id);

		const updatedCore = store.remember({
			layer: "L2",
			scope: groupA,
			coreKey: "pref.language",
			content: "User prefers Rust",
			tags: ["pref", "lang"],
			importance: 0.95,
		});
		expect(updatedCore.ok && updatedCore.status).toBe("updated");
		expect(updatedCore.ok && updatedCore.record.id).toBe(core1Id);
		expect(updatedCore.ok && updatedCore.record.content).toBe("User prefers Rust");
		expect(updatedCore.ok && updatedCore.record.createdAt).toBe(updatedCore.ok ? updatedCore.record.updatedAt : "");

		const contentDup = store.remember({
			layer: "L2",
			scope: groupA,
			coreKey: "other.key",
			content: "USER PREFERS RUST",
		});
		expect(contentDup.ok && contentDup.status).toBe("duplicate");
		expect(contentDup.ok && contentDup.record.id).toBe(core1Id);

		const diary = store.remember({
			layer: "L3",
			scope: groupA,
			content: "Met the team",
			occurredAt: "2025-12-30T12:00:00.000Z",
		});
		expect(diary.ok && diary.status).toBe("added");
		expect(diary.ok && diary.record.occurredAt).toBe("2025-12-30T12:00:00.000Z");
		const diaryDup = store.remember({ layer: "L3", scope: groupA, content: "met   the team" });
		expect(diaryDup.ok && diaryDup.status).toBe("duplicate");

		const l4 = store.remember({
			layer: "L4",
			scope: groupA,
			title: "Doc",
			content: "Knowledge body",
			tags: ["doc"],
		});
		expect(l4.ok && l4.status).toBe("added");
		const l4Dup = store.remember({ layer: "L4", scope: groupA, content: "knowledge body" });
		expect(l4Dup.ok && l4Dup.status).toBe("duplicate");

		const summary1 = store.setSessionSummary({
			scope: groupA,
			sessionId: "session-1",
			content: "First summary",
		});
		expect(summary1.ok && summary1.status).toBe("added");
		expect(summary1.ok && summary1.record.layer).toBe("L1");
		const summary2 = store.setSessionSummary({
			scope: groupA,
			sessionId: "session-1",
			content: "Second summary",
		});
		expect(summary2.ok && summary2.status).toBe("updated");
		expect(summary2.ok && summary2.record.id).toBe(summary1.ok ? summary1.record.id : "");
		const summary2Dup = store.setSessionSummary({
			scope: groupA,
			sessionId: "session-1",
			content: "second summary",
		});
		expect(summary2Dup.ok && summary2Dup.status).toBe("duplicate");
		const summaryOther = store.setSessionSummary({
			scope: groupA,
			sessionId: "session-2",
			content: "Other summary",
		});
		expect(summaryOther.ok && summaryOther.status).toBe("added");

		const onlyL1 = store.list({ ...groupAccess(groupA, "session-1"), layers: ["L1"] });
		expect(onlyL1.map(record => record.content)).toEqual(["Second summary"]);
	});

	test("redacts credentials and enforces store capacity", () => {
		const store = createMemoryStore({ now: makeClock().now, maxRecords: 2 });
		const syntheticToken = `ghp_${"A".repeat(24)}`;
		const first = store.remember({
			layer: "L2",
			scope: groupA,
			content: `Use api_key: fake-value-12345 and ${syntheticToken} in notes`,
		});
		expect(first.ok).toBe(true);
		if (first.ok) {
			expect(first.record.content).not.toContain("fake-value-12345");
			expect(first.record.content).not.toContain(syntheticToken);
			expect(first.record.content).toContain("[REDACTED]");
		}
		const second = store.remember({ layer: "L4", scope: groupA, content: "second" });
		expect(second.ok).toBe(true);
		const third = store.remember({ layer: "L4", scope: groupA, content: "third" });
		expect(third).toEqual({ ok: false, reason: "store-full" });
		const duplicateWhileFull = store.remember({ layer: "L4", scope: groupA, content: "second" });
		expect(duplicateWhileFull.ok && duplicateWhileFull.status).toBe("duplicate");
	});

	test("normalizes dedupe/search text and tokenizes queries", () => {
		expect(normalizeForDedupe("  A\t B\nC  ")).toBe("a b c");
		expect(tokenizeQuery("Dark-mode, PREFERENCE!")).toEqual(["dark", "mode", "preference"]);
		expect(tokenizeQuery("  ")).toEqual([]);
	});
});

describe("scope isolation in the store", () => {
	test("group, DM, Team and conversation reads never leak across scopes", () => {
		const clock = makeClock();
		const store = createMemoryStore({ now: clock.now });
		const records: Array<{ id: string }> = [];
		for (const [content, scope] of [
			["alpha-marker group A", groupA],
			["bravo-marker group B", groupB],
			["charlie-marker dm one", dm1],
			["delta-marker dm two", dm2],
			["echo-marker team scope", team1],
			["foxtrot-marker local namespace", local],
		] as const) {
			const result = store.remember({ layer: "L2", scope, content });
			expect(result.ok).toBe(true);
			if (result.ok) records.push(result.record);
		}
		expect(records).toHaveLength(6);

		const promoted = store.promote({
			fromScope: groupA,
			toScope: persona,
			fact: "User prefers concise replies",
			reviewed: true,
			reviewer: "reviewer-1",
		});
		expect(promoted.ok).toBe(true);

		const groupARead = (query: string) =>
			store.search({ ...groupAccess(groupA, "s1"), query, layers: ["L2"] });
		expect(groupARead("alpha").map(hit => hit.record.scope)).toEqual([groupA]);
		expect(groupARead("bravo")).toEqual([]);
		expect(groupARead("charlie")).toEqual([]);
		expect(groupARead("echo")).toEqual([]);
		expect(groupARead("foxtrot")).toEqual([]);
		expect(groupARead("concise").map(hit => hit.record.scope)).toEqual([persona]);

		const groupBRead = store.search({ ...groupAccess(groupB, "s1"), query: "bravo", layers: ["L2"] });
		expect(groupBRead.map(hit => hit.record.scope)).toEqual([groupB]);
		expect(store.search({ ...groupAccess(groupB, "s1"), query: "alpha" })).toEqual([]);

		const dm1Read = (query: string) => store.search({ ...dmAccess(dm1, "s-dm"), query, layers: ["L2"] });
		expect(dm1Read("charlie").map(hit => hit.record.scope)).toEqual([dm1]);
		expect(dm1Read("delta")).toEqual([]);
		expect(dm1Read("alpha")).toEqual([]);
		expect(dm1Read("concise").map(hit => hit.record.scope)).toEqual([persona]);
		const dm2Read = store.search({ ...dmAccess(dm2, "s-dm2"), query: "delta", layers: ["L2"] });
		expect(dm2Read.map(hit => hit.record.scope)).toEqual([dm2]);
		expect(store.search({ ...dmAccess(dm2, "s-dm2"), query: "charlie" })).toEqual([]);

		const teamRead = store.search({
			audience: "team",
			scopes: [persona, team1, groupA],
			query: "marker",
			layers: ["L2"],
		});
		expect(teamRead.map(hit => hit.record.content).sort()).toEqual([
			"alpha-marker group A",
			"echo-marker team scope",
		]);
		expect(() =>
			store.search({ audience: "group", scopes: [persona, team1, groupA], query: "echo" }),
		).toThrow();
		expect(() => store.search({ audience: "group", scopes: [persona, dm1], query: "charlie" })).toThrow();
		expect(() => store.list({ audience: "group", scopes: [dm1] })).toThrow();
		expect(() => store.status({ audience: "team", scopes: [persona, dm1] })).toThrow();

		const groupStatus = store.status(groupAccess(groupA, "s1"));
		expect(groupStatus.total).toBe(2);
		expect(groupStatus.byScope.map(entry => entry.scope.key).sort()).toEqual([persona.key, groupA.key].sort());
		const dmStatus = store.status(dmAccess(dm1, "s-dm"));
		expect(dmStatus.total).toBe(2);

		const localRead = store.list({
			audience: "local",
			scopes: [local],
		});
		expect(localRead).toHaveLength(1);
		expect(localRead[0]!.content).toBe("foxtrot-marker local namespace");
	});

	test("L1 session summaries are visible only in their own session", () => {
		const store = createMemoryStore({ now: makeClock().now });
		store.setSessionSummary({ scope: groupA, sessionId: "s1", content: "summary for session one" });
		store.setSessionSummary({ scope: groupA, sessionId: "s2", content: "summary for session two" });

		expect(store.search({ ...groupAccess(groupA, "s1"), query: "summary" }).map(hit => hit.record.content)).toEqual([
			"summary for session one",
		]);
		expect(store.search({ ...groupAccess(groupA, "s2"), query: "summary" }).map(hit => hit.record.content)).toEqual([
			"summary for session two",
		]);
		expect(store.search({ ...groupAccess(groupA), query: "summary" })).toEqual([]);
		expect(store.list(groupAccess(groupA, "s1"))).toHaveLength(1);
	});
});

describe("search ranking and review", () => {
	test("ranks exact phrases above partial token matches and filters deterministically", () => {
		const clock = makeClock();
		const store = createMemoryStore({ now: clock.now });
		const exact = store.remember({
			layer: "L2",
			scope: groupA,
			title: "Theme",
			tags: ["ui"],
			content: "dark mode preference for the editor",
			importance: 0.8,
		});
		clock.advanceDays(1);
		const partial = store.remember({
			layer: "L3",
			scope: groupA,
			content: "switched to dark mode after lunch",
			importance: 0.5,
		});
		clock.advanceDays(1);
		const unrelated = store.remember({
			layer: "L4",
			scope: groupA,
			content: "keyboard shortcuts reference",
			importance: 1,
		});
		expect(exact.ok && partial.ok && unrelated.ok).toBe(true);
		const exactId = exact.ok ? exact.record.id : "";
		const partialId = partial.ok ? partial.record.id : "";

		const hits = store.search({ ...groupAccess(groupA, "s1"), query: "dark mode preference" });
		expect(hits.map(hit => hit.record.id)).toEqual([exactId, partialId]);
		expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
		expect(hits[0]!.matchedTerms).toEqual(["dark", "mode", "preference"]);
		expect(hits[1]!.matchedTerms).toEqual(["dark", "mode"]);

		const layerFiltered = store.search({
			...groupAccess(groupA, "s1"),
			query: "dark",
			layers: ["L3"],
		});
		expect(layerFiltered.map(hit => hit.record.id)).toEqual([partialId]);

		const limited = store.search({ ...groupAccess(groupA, "s1"), query: "dark", limit: 1 });
		expect(limited).toHaveLength(1);
		expect(store.search({ ...groupAccess(groupA, "s1"), query: "dark", limit: 0 })).toEqual([]);
		expect(() => store.search({ ...groupAccess(groupA, "s1"), query: "dark", limit: -1 })).toThrow();
		expect(() =>
			store.search({ ...groupAccess(groupA, "s1"), query: "dark", layers: ["L9" as MemoryLayer] }),
		).toThrow();
		expect(store.search({ ...groupAccess(groupA, "s1"), query: "nonexistent-term" })).toEqual([]);

		const recent = store.search({ ...groupAccess(groupA, "s1"), query: "   " });
		expect(recent.map(hit => hit.score)).toEqual([0, 0, 0]);
		expect(recent[0]!.record.id).toBe(partialId === "" ? "" : unrelated.ok ? unrelated.record.id : "");

		const record = exact.ok ? exact.record : undefined;
		expect(record).toBeDefined();
		const scored = scoreRecord(record!, "dark mode preference", tokenizeQuery("dark mode preference"));
		expect(scored?.score).toBeGreaterThan(0);
		expect(scoreRecord(record!, "zzz", tokenizeQuery("zzz"))).toBeUndefined();
	});

	test("reports review-due items and promotable L2 candidates", () => {
		const clock = makeClock();
		const store = createMemoryStore({ now: clock.now });
		const core = store.remember({ layer: "L2", scope: groupA, content: "candidate core fact" });
		expect(core.ok).toBe(true);
		store.remember({ layer: "L3", scope: groupA, content: "diary entry" });
		store.setSessionSummary({ scope: groupA, sessionId: "s1", content: "session summary" });
		store.remember({ layer: "L2", scope: groupB, content: "other conversation fact" });
		const promoted = store.promote({
			fromScope: groupA,
			toScope: persona,
			fact: "stable persona fact",
			reviewed: true,
			reviewer: "rev",
		});
		expect(promoted.ok).toBe(true);

		clock.advanceDays(15);
		const items = store.review({
			...groupAccess(groupA, "s1"),
			writeScope: groupA,
		});
		expect(items).toHaveLength(4);
		const diary = items.find(item => item.record.layer === "L3");
		expect(diary?.dueForReview).toBe(true);
		const summary = items.find(item => item.record.layer === "L1");
		expect(summary?.dueForReview).toBe(true);
		const candidate = items.find(item => item.record.id === (core.ok ? core.record.id : ""));
		expect(candidate?.dueForReview).toBe(false);
		expect(candidate?.promotable).toBe(true);
		const personaItem = items.find(item => item.record.scope.kind === "persona");
		expect(personaItem?.promotable).toBe(false);

		const due = store.review({ ...groupAccess(groupA, "s1"), writeScope: groupA, dueOnly: true });
		expect(due.map(item => item.record.layer).sort()).toEqual(["L1", "L3"]);
		const promotable = store.review({
			...groupAccess(groupA, "s1"),
			writeScope: groupA,
			promotableOnly: true,
		});
		expect(promotable).toHaveLength(1);
		expect(promotable[0]!.record.id).toBe(core.ok ? core.record.id : "");

		expect(
			store.review({ ...groupAccess(groupA, "s1"), writeScope: groupA, layers: ["L3"] }),
		).toHaveLength(1);
		expect(store.review({
			...groupAccess(groupA, "s1"),
			writeScope: groupA,
			limit: 0,
		})).toEqual([]);

		clock.advanceDays(20);
		const later = store.review({ ...groupAccess(groupA, "s1"), writeScope: groupA });
		expect(later.find(item => item.record.id === (core.ok ? core.record.id : ""))?.dueForReview).toBe(true);
		expect(later.find(item => item.record.scope.kind === "persona")?.dueForReview).toBe(true);
	});
});

describe("explicit persona promotion gate", () => {
	function setup() {
		const clock = makeClock();
		const store = createMemoryStore({ now: clock.now });
		const source = store.remember({
			layer: "L2",
			scope: groupA,
			coreKey: "pref.timezone",
			content: "User prefers UTC",
			tags: ["pref"],
		});
		const diary = store.remember({ layer: "L3", scope: groupA, content: "diary note" });
		const other = store.remember({ layer: "L2", scope: groupB, content: "other conversation fact" });
		return { clock, store, source: source.ok ? source.record : undefined, diary: diary.ok ? diary.record : undefined, other: other.ok ? other.record : undefined };
	}

	test("requires explicit review, reviewer and distilled safe facts", () => {
		const { store, source } = setup();
		const base = {
			fromScope: groupA,
			toScope: persona,
			fact: "User prefers UTC",
			reviewed: true,
			reviewer: "reviewer-1",
		};
		expect(store.promote({ ...base, reviewed: false }).ok).toBe(false);
		expect(store.promote({ ...base, reviewed: false })).toEqual({ ok: false, reason: "review-required" });
		expect(store.promote({ ...base, reviewer: "   " })).toEqual({ ok: false, reason: "reviewer-required" });
		expect(store.promote({ ...base, reviewer: "a".repeat(121) })).toEqual({
			ok: false,
			reason: "invalid-reviewer",
		});
		expect(store.promote({ ...base, reviewer: "line\nbreak" })).toEqual({
			ok: false,
			reason: "invalid-reviewer",
		});
		expect(store.promote({ ...base, toScope: groupA })).toEqual({
			ok: false,
			reason: "invalid-target-scope",
		});
		expect(store.promote({ ...base, toScope: namespaceScope("local") })).toEqual({
			ok: false,
			reason: "invalid-target-scope",
		});
		for (const fromScope of [persona, team1, namespaceScope("local")]) {
			expect(store.promote({ ...base, fromScope })).toEqual({
				ok: false,
				reason: "invalid-source-scope",
			});
		}
		expect(store.promote({ ...base, fact: undefined })).toEqual({ ok: false, reason: "fact-required" });
		expect(store.promote({ ...base, fact: "   " })).toEqual({ ok: false, reason: "empty" });
		expect(store.promote({ ...base, fact: "x".repeat(501) })).toEqual({ ok: false, reason: "too-long" });
		for (const badFact of [
			"line one\nline two",
			"bad\u0007control",
			"user: hello there",
			"<attachment id='1'>",
			"data:image/png;base64,AAAA",
			"senderId: 12345",
			"A".repeat(90),
		]) {
			expect(store.promote({ ...base, fact: badFact })).toEqual({
				ok: false,
				reason: "conversation-only-details",
			});
		}
		const syntheticToken = `ghp_${"B".repeat(24)}`;
		for (const secretFact of [
			"The password is hunter2",
			"api_key: fake-value-12345",
			`Use ${syntheticToken}`,
			"Bearer abcdefghijklmnop",
		]) {
			expect(store.promote({ ...base, fact: secretFact })).toEqual({ ok: false, reason: "secret" });
		}
		expect(store.promote({ ...base, coreKey: "bad key" })).toEqual({ ok: false, reason: "invalid-core-key" });
		expect(store.promote({ ...base, tags: Array.from({ length: 17 }, (_, i) => `t${i}`) })).toEqual({
			ok: false,
			reason: "invalid-tags",
		});
		expect(store.promote({ ...base, note: "line1\nline2" })).toEqual({ ok: false, reason: "invalid-note" });

		expect(store.promote({ ...base, recordId: "missing" })).toEqual({
			ok: false,
			reason: "record-not-found",
		});
		expect(store.promote({ ...base, recordId: "" })).toEqual({
			ok: false,
			reason: "invalid-record-id",
		});
		expect(store.promote({ ...base, recordId: source?.id })).toEqual({
			ok: true,
			deduplicated: false,
			updated: false,
			record: expect.objectContaining({ content: "User prefers UTC", scope: persona }),
			audit: expect.objectContaining({ reviewer: "reviewer-1" }),
		});
		// No rejected attempt should have created a persona record.
		expect(store.exportData({ scopes: [persona] }).records).toHaveLength(1);
	});

	test("rejects records from another scope or non-L2 layers", () => {
		const { store, diary, other } = setup();
		const base = { fromScope: groupA, toScope: persona, reviewed: true, reviewer: "rev" };
		expect(store.promote({ ...base, recordId: other?.id })).toEqual({
			ok: false,
			reason: "source-scope-mismatch",
		});
		expect(store.promote({ ...base, recordId: diary?.id })).toEqual({
			ok: false,
			reason: "record-not-promotable",
		});
	});

	test("promotes one reviewed fact, audits it, keeps source untouched and deduplicates", () => {
		const { clock, store, source } = setup();
		expect(source).toBeDefined();
		const result = store.promote({
			fromScope: groupA,
			toScope: persona,
			fact: "User prefers UTC",
			reviewed: true,
			reviewer: " reviewer-1 ",
			note: "confirmed in chat",
			coreKey: "pref.timezone",
			tags: ["pref", "timezone"],
		});
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.deduplicated).toBe(false);
		expect(result.updated).toBe(false);
		expect(result.record.layer).toBe("L2");
		expect(result.record.scope).toEqual(persona);
		expect(result.record.content).toBe("User prefers UTC");
		expect(result.record.coreKey).toBe("pref.timezone");
		expect(result.record.tags).toEqual(["pref", "timezone"]);
		expect(result.record.source).toBe("memory-promotion");
		expect(result.record.importance).toBe(0.9);
		expect(result.record.promotedFrom).toEqual({ scopeKey: groupA.key });
		expect(result.audit).toMatchObject({
			at: clock.now().toISOString(),
			fromScope: groupA,
			toScope: persona,
			fact: "User prefers UTC",
			reviewer: "reviewer-1",
			note: "confirmed in chat",
			recordId: result.record.id,
			deduplicated: false,
		});

		// Source conversation record is untouched.
		const sourceRecords = store.list(groupAccess(groupA));
		expect(sourceRecords.find(record => record.id === source!.id)?.content).toBe("User prefers UTC");
		// Persona record is visible to both group and DM read sets.
		expect(
			store.search({ ...dmAccess(dm1, "s-dm"), query: "UTC", layers: ["L2"] }).map(hit => hit.record.scope),
		).toEqual([persona]);

		clock.advanceDays(1);
		const duplicate = store.promote({
			fromScope: groupA,
			toScope: persona,
			fact: "  User   prefers UTC ",
			reviewed: true,
			reviewer: "reviewer-2",
		});
		expect(duplicate.ok).toBe(true);
		if (!duplicate.ok) return;
		expect(duplicate.deduplicated).toBe(true);
		expect(duplicate.updated).toBe(false);
		expect(duplicate.record.id).toBe(result.record.id);
		expect(duplicate.audit.deduplicated).toBe(true);
		expect(duplicate.audit.reviewer).toBe("reviewer-2");
		expect(store.exportData({ scopes: [persona] }).records).toHaveLength(1);

		const audits = store.promotionAudit();
		expect(audits).toHaveLength(2);
		expect(store.promotionAudit({ scopes: [persona] })).toHaveLength(2);
		expect(store.promotionAudit({ scopes: [groupB] })).toHaveLength(0);
	});

	test("promotes by record id, records provenance and upserts by core key", () => {
		const clock = makeClock();
		const store = createMemoryStore({ now: clock.now });
		const candidate = store.remember({
			layer: "L2",
			scope: groupA,
			coreKey: "profile.name",
			content: "The user's name is Alex",
		});
		expect(candidate.ok).toBe(true);
		const recordId = candidate.ok ? candidate.record.id : "";
		const first = store.promote({
			fromScope: groupA,
			toScope: persona,
			recordId,
			reviewed: true,
			reviewer: "rev",
		});
		expect(first.ok).toBe(true);
		if (!first.ok) return;
		expect(first.record.content).toBe("The user's name is Alex");
		expect(first.record.promotedFrom).toEqual({ scopeKey: groupA.key, recordId });
		expect(first.audit.sourceRecordId).toBe(recordId);

		const second = store.promote({
			fromScope: groupA,
			toScope: persona,
			coreKey: "profile.name",
			fact: "The user's preferred name is Alex",
			reviewed: true,
			reviewer: "rev",
		});
		expect(second.ok).toBe(true);
		if (!second.ok) return;
		expect(second.updated).toBe(true);
		expect(second.deduplicated).toBe(false);
		expect(second.record.id).toBe(first.record.id);
		expect(second.record.content).toBe("The user's preferred name is Alex");
		expect(store.exportData({ scopes: [persona] }).records).toHaveLength(1);
	});
});

describe("pruning, export/import and persistence adapter", () => {
	test("prunes expired records by layer window while protecting persona by default", () => {
		const clock = makeClock();
		const store = createMemoryStore({ now: clock.now });
		store.setSessionSummary({ scope: groupA, sessionId: "s1", content: "old summary" });
		store.remember({ layer: "L2", scope: groupA, content: "old core fact" });
		store.remember({ layer: "L3", scope: groupA, content: "old diary" });
		store.remember({ layer: "L4", scope: groupA, content: "old knowledge" });
		const promoted = store.promote({
			fromScope: groupA,
			toScope: persona,
			fact: "old persona fact",
			reviewed: true,
			reviewer: "rev",
		});
		expect(promoted.ok).toBe(true);

		clock.advanceDays(50);
		const pruned = store.prune();
		expect(pruned.removed).toBe(4);
		expect(pruned.remaining).toBe(1);
		expect(pruned.removedIds).toHaveLength(4);
		expect(store.list({ audience: "local", scopes: [persona] })).toHaveLength(1);
		expect(store.list({ audience: "local", scopes: [groupA], sessionId: "s1" })).toHaveLength(0);
		expect(store.list({ ...groupAccess(groupA, "s1") })).toHaveLength(1);

		const allRemoved = store.prune({ includePersona: true });
		expect(allRemoved.removed).toBe(1);
		expect(allRemoved.remaining).toBe(0);
	});

	test("enforces layer caps, total caps and keeps indexes consistent after removal", () => {
		const clock = makeClock();
		const store = createMemoryStore({ now: clock.now });
		store.remember({ layer: "L4", scope: groupA, content: "k1" });
		clock.advanceDays(1);
		store.remember({ layer: "L4", scope: groupA, content: "k2" });
		clock.advanceDays(1);
		store.remember({ layer: "L4", scope: groupA, content: "k3" });
		const pruned = store.prune({
			maxAgeDays: { L1: null, L2: null, L3: null, L4: null },
			maxRecordsPerLayer: { L4: 2 },
		});
		expect(pruned.removed).toBe(1);
		expect(store.list(groupAccess(groupA)).map(record => record.content)).toEqual(["k3", "k2"]);
		const reAdded = store.remember({ layer: "L4", scope: groupA, content: "k1" });
		expect(reAdded.ok && reAdded.status).toBe("added");

		const second = createMemoryStore({ now: clock.now });
		second.remember({ layer: "L2", scope: groupA, content: "a" });
		clock.advanceDays(1);
		second.remember({ layer: "L2", scope: groupA, content: "b" });
		second.promote({
			fromScope: groupA,
			toScope: persona,
			fact: "persona kept",
			reviewed: true,
			reviewer: "rev",
		});
		const totalCapped = second.prune({
			maxAgeDays: { L1: null, L2: null, L3: null, L4: null },
			maxTotal: 2,
		});
		expect(totalCapped.removed).toBe(1);
		expect(totalCapped.remaining).toBe(2);
		expect(second.list({ audience: "local", scopes: [persona] })).toHaveLength(1);
		expect(() => second.prune({ maxTotal: -1 })).toThrow();
		expect(() => second.prune({ maxAgeDays: { L2: -1 } })).toThrow();
	});

	test("exports filtered snapshots with bounds and round-trips non-persona records", () => {
		const clock = makeClock();
		const store = createMemoryStore({ now: clock.now });
		store.setSessionSummary({ scope: groupA, sessionId: "s1", content: "summary", title: "Summary" });
		store.remember({
			layer: "L2",
			scope: groupA,
			coreKey: "pref.lang",
			content: "User prefers TypeScript",
			title: "Language",
			tags: ["pref"],
			importance: 0.9,
		});
		clock.advanceDays(1);
		store.remember({
			layer: "L3",
			scope: groupA,
			content: "Met Alex",
			occurredAt: "2025-12-30T12:00:00.000Z",
		});
		store.remember({ layer: "L4", scope: groupB, content: "other knowledge" });
		const promoted = store.promote({
			fromScope: groupA,
			toScope: persona,
			fact: "User prefers concise replies",
			reviewed: true,
			reviewer: "rev",
			note: "ok",
		});
		expect(promoted.ok).toBe(true);
		const all = store.exportData();
		expect(all.format).toBe("zeta-memory-layered");
		expect(all.version).toBe(1);
		expect(all.exportedAt).toBe(clock.now().toISOString());
		expect(all.records).toHaveLength(5);
		expect(all.promotions).toBeUndefined();

		const withAudits = store.exportData({ includeAudits: true });
		expect(withAudits.promotions).toHaveLength(1);
		expect(withAudits.promotions?.[0]?.fact).toBe("User prefers concise replies");

		expect(store.exportData({ scopes: [groupB] }).records.map(record => record.content)).toEqual([
			"other knowledge",
		]);
		expect(store.exportData({ layers: ["L2"] }).records).toHaveLength(2); // group L2 + persona L2
		expect(() => store.exportData({ maxRecords: 1 })).toThrow(MemoryTransferError);
		expect(() => store.exportData({ layers: ["L9" as MemoryLayer] })).toThrow();

		const exported = JSON.parse(JSON.stringify(all)) as unknown;
		const restored = createMemoryStore({ now: clock.now });
		const summary = restored.importData(exported);
		expect(summary.imported).toBe(4);
		expect(summary.skippedPersona).toBe(1);
		expect(summary.skippedDuplicates).toBe(0);
		expect(summary.warnings).toHaveLength(1);
		expect(summary.warnings[0]).toContain("persona");
		expect(restored.exportData({ scopes: [persona] }).records).toHaveLength(0);
		const importedCore = restored.search({ ...groupAccess(groupA, "s1"), query: "TypeScript", layers: ["L2"] });
		expect(importedCore).toHaveLength(1);
		expect(importedCore[0]!.record.title).toBe("Language");
		expect(importedCore[0]!.record.tags).toEqual(["pref"]);
		expect(importedCore[0]!.record.coreKey).toBe("pref.lang");
		const importedSummary = restored.list({ ...groupAccess(groupA, "s1"), layers: ["L1"] });
		expect(importedSummary[0]!.title).toBe("Summary");
		const importedDiary = restored.list({ ...groupAccess(groupA, "s1"), layers: ["L3"] });
		expect(importedDiary[0]!.occurredAt).toBe("2025-12-30T12:00:00.000Z");

		const again = restored.importData(exported);
		expect(again.imported).toBe(0);
		expect(again.skippedDuplicates).toBe(4);
		expect(again.skippedPersona).toBe(1);
		expect(restored.size).toBe(4);
	});

	test("imports hand-authored payloads with generated ids and dedupes within one payload", () => {
		const store = createMemoryStore({ now: makeClock().now });
		const payload = {
			format: "zeta-memory-layered",
			version: 1,
			exportedAt: "2026-01-01T00:00:00.000Z",
			records: [
				{
					layer: "L3",
					scope: groupA,
					content: "hand diary",
					createdAt: "2026-01-01T00:00:00.000Z",
				},
				{
					layer: "L3",
					scope: groupA,
					content: "HAND DIARY",
					createdAt: "2026-01-01T00:00:00.000Z",
				},
				{
					id: "mem_1",
					layer: "L4",
					scope: groupA,
					content: "keeps or replaces colliding id",
					createdAt: "2026-01-01T00:00:00.000Z",
				},
			],
		};
		const summary = store.importData(payload);
		expect(summary.imported).toBe(2);
		expect(summary.skippedDuplicates).toBe(1);
		const records = store.list(groupAccess(groupA));
		expect(records).toHaveLength(2);
		expect(new Set(records.map(record => record.id)).size).toBe(2);
		expect(records.some(record => record.id === "mem_1")).toBe(true);
		expect(records.find(record => record.layer === "L3")?.occurredAt).toBe("2026-01-01T00:00:00.000Z");
	});

	test("strictly rejects malformed imports and bounds without mutating the store", () => {
		const store = createMemoryStore({ now: makeClock().now });
		const baseRecord = {
			id: "mem_1",
			layer: "L2",
			scope: groupA,
			content: "valid content",
			createdAt: "2026-01-01T00:00:00.000Z",
		};
		const validPayload = (records: unknown[]) => ({
			format: "zeta-memory-layered",
			version: 1,
			exportedAt: "2026-01-01T00:00:00.000Z",
			records,
		});
		const expectCode = (input: unknown, code: string, options?: ImportOptions) => {
			let caught: unknown;
			try {
				store.importData(input, options);
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(MemoryTransferError);
			expect((caught as MemoryTransferError).code).toBe(code);
		};

		expectCode("not json", "malformed-json");
		expectCode([], "malformed-payload");
		expectCode(JSON.stringify({}), "unsupported-format");
		expectCode(
			JSON.stringify({ format: "zeta-memory-layered", version: 2, records: [] }),
			"unsupported-version",
		);
		expectCode(
			JSON.stringify({ format: "zeta-memory-layered", version: 1, records: "nope" }),
			"malformed-payload",
		);
		expectCode(validPayload([null]), "malformed-record");
		expectCode(validPayload([{ ...baseRecord, layer: "L9" }]), "malformed-record");
		expectCode(validPayload([{ ...baseRecord, layer: "L2", scope: { kind: "dm", key: groupA.key } }]), "malformed-record");
		expectCode(validPayload([{ ...baseRecord, content: "   " }]), "malformed-record");
		expectCode(validPayload([{ ...baseRecord, content: "x".repeat(1001) }]), "malformed-record");
		expectCode(validPayload([{ ...baseRecord, importance: 1.5 }]), "malformed-record");
		expectCode(validPayload([{ ...baseRecord, tags: Array.from({ length: 17 }, (_, i) => `t${i}`) }]), "malformed-record");
		expectCode(validPayload([{ ...baseRecord, coreKey: "a b" }]), "malformed-record");
		expectCode(validPayload([{ ...baseRecord, occurredAt: "2026-01-01T00:00:00.000Z" }]), "malformed-record");
		expectCode(validPayload([{ ...baseRecord, sessionId: "s1" }]), "malformed-record");
		expectCode(
			validPayload([{ ...baseRecord, layer: "L1", content: "summary" }]),
			"malformed-record",
		);
		expectCode(validPayload([{ ...baseRecord, createdAt: "yesterday" }]), "malformed-record");
		expectCode(validPayload([{ ...baseRecord, updatedAt: "not-a-date" }]), "malformed-record");
		expectCode(validPayload([{ ...baseRecord, id: "bad id!" }]), "malformed-record");
		expectCode(validPayload([{ ...baseRecord, promotedFrom: { recordId: "mem_9" } }]), "malformed-record");
		expectCode(
			validPayload([{ ...baseRecord, layer: "L3", promotedFrom: { scopeKey: groupA.key } }]),
			"malformed-record",
		);
		expectCode(validPayload([baseRecord, { ...baseRecord, id: "mem_2", content: "second" }]), "too-many-records", {
			maxRecords: 1,
		});
		expectCode(validPayload([baseRecord]), "payload-too-large", { maxBytes: 10 });
		expectCode(validPayload([]), "invalid-options", { maxRecords: -1 });

		// Persona records are structurally validated then skipped, never written.
		const personaOnly = store.importData(
			validPayload([
				{
					...baseRecord,
					scope: persona,
				},
			]),
		);
		expect(personaOnly.imported).toBe(0);
		expect(personaOnly.skippedPersona).toBe(1);
		expect(store.size).toBe(0);

		// Store capacity is checked atomically before commit.
		const tiny = createMemoryStore({ now: makeClock().now, maxRecords: 1 });
		const two = validPayload([
			baseRecord,
			{ ...baseRecord, id: "mem_2", content: "second" },
		]);
		let caught: unknown;
		try {
			tiny.importData(two);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(MemoryTransferError);
		expect((caught as MemoryTransferError).code).toBe("store-limit");
		expect(tiny.size).toBe(0);
		expect(store.size).toBe(0);
	});

	test("persists and hydrates through the optional callback adapter", async () => {
		let saved = "";
		let loadCalls = 0;
		const adapter = {
			load: () => {
				loadCalls += 1;
				return saved.length > 0 ? saved : undefined;
			},
			save: (serialized: string) => {
				saved = serialized;
			},
		};
		const clock = makeClock();
		const store = createMemoryStore({ now: clock.now, adapter });
		expect(await store.hydrate()).toBeUndefined();
		expect(await store.hydrate()).toBeUndefined();
		expect(loadCalls).toBe(2);
		store.remember({ layer: "L2", scope: local, content: "persisted core fact" });
		store.setSessionSummary({ scope: local, sessionId: "s1", content: "persisted summary" });
		await store.persist();
		expect(saved).toContain("persisted core fact");

		const restored = createMemoryStore({ now: clock.now, adapter });
		const summary = await restored.hydrate();
		expect(summary?.imported).toBe(2);
		expect(
			restored.search({ audience: "local", scopes: [local], sessionId: "s1", query: "persisted" }),
		).toHaveLength(2);

		const asyncAdapter = {
			load: async () => saved,
			save: async (serialized: string) => {
				saved = `${serialized}\n`;
			},
		};
		const asyncStore = createMemoryStore({ now: clock.now, adapter: asyncAdapter });
		await asyncStore.persist();
		expect(saved.endsWith("\n")).toBe(true);
		const asyncRestored = createMemoryStore({ now: clock.now, adapter: asyncAdapter });
		expect((await asyncRestored.hydrate())?.imported).toBe(0);

		const noAdapter = createMemoryStore({ now: clock.now });
		expect(await noAdapter.hydrate()).toBeUndefined();
		await expect(noAdapter.persist()).rejects.toThrow();
		expect(scopeEquals(local, namespaceScope("local"))).toBe(true);
	});
});
