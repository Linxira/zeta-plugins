import { describe, expect, test } from "bun:test";
import { validateActionCue, validateCues } from "../src/cues.ts";
import { StreamDirector } from "../src/director.ts";
import type { AudienceDecision, DirectorResult, StreamDirectorOptions } from "../src/index.ts";

function expectOk(result: DirectorResult): void {
	expect(result.ok).toBe(true);
}

function danmaku(user: string, content: string, extra: Record<string, unknown> = {}) {
	return { kind: "danmaku", user: { id: user, name: user }, content, ...extra };
}

describe("stream director planning and lifecycle", () => {
	test("starts idle, plans goal/persona/segments, and advances segments", () => {
		const director = new StreamDirector({ now: () => 1_000 });
		const initial = director.getStatus();
		expect(initial.status).toBe("idle");
		expect(initial.goal).toBe("");
		expect(initial.plan.segments).toEqual([]);
		expect(initial.safeMode.active).toBe(false);

		const plan = director.plan({
			goal: "Cozy art stream",
			persona: { name: "Mika", tone: "cheerful and concise" },
			segments: [
				{ title: "Intro", goal: "Say hi", durationMinutes: 5 },
				{ id: "art", title: "Draw", goal: "Sketch a scene", durationMinutes: 30 },
			],
		});
		expectOk(plan);
		expect(plan.status.goal).toBe("Cozy art stream");
		expect(plan.status.persona.name).toBe("Mika");
		expect(plan.status.persona.tone).toBe("cheerful and concise");
		expect(plan.status.persona.boundaries.length).toBeGreaterThan(0);
		expect(plan.status.plan.segments.map(segment => [segment.id, segment.title, segment.status])).toEqual([
			["seg-1", "Intro", "pending"],
			["art", "Draw", "pending"],
		]);

		expectOk(director.start());
		let status = director.getStatus();
		expect(status.status).toBe("live");
		expect(status.plan.currentSegmentId).toBe("seg-1");
		expect(status.plan.segments[0].status).toBe("active");
		expect(status.plan.segments[1].status).toBe("pending");

		expectOk(director.nextSegment());
		status = director.getStatus();
		expect(status.plan.segments[0].status).toBe("done");
		expect(status.plan.currentSegmentId).toBe("art");
		expect(status.plan.segments[1].status).toBe("active");

		expectOk(director.nextSegment());
		status = director.getStatus();
		expect(status.plan.segments[1].status).toBe("done");
		expect(status.plan.currentSegmentId).toBeNull();
		expect(status.plan.currentSegment).toBeNull();

		const done = director.nextSegment();
		expectOk(done);
		expect(done.status.plan.currentSegment).toBeNull();
	});

	test("rejects invalid plans atomically and enforces max segments", () => {
		const director = new StreamDirector({ now: () => 1_000, limits: { maxSegments: 2 } });
		expectOk(director.plan({ goal: "Original goal" }));

		expect(director.plan({}).code).toBe("empty_plan");
		expect(director.plan({ goal: "" }).code).toBe("invalid_goal");
		expect(director.plan({ goal: 42 }).code).toBe("invalid_goal");
		expect(director.plan({ goal: "x".repeat(201) }).code).toBe("invalid_goal");
		expect(director.plan({ segments: "not-an-array" }).code).toBe("invalid_segments");
		expect(director.plan({ segments: [{ title: "" }] }).code).toBe("invalid_segments");
		expect(director.plan({ segments: [{ title: "A", durationMinutes: 0 }] }).code).toBe("invalid_segments");
		expect(
			director.plan({
				segments: [
					{ id: "same", title: "A" },
					{ id: "same", title: "B" },
				],
			}).code,
		).toBe("invalid_segments");
		expect(
			director.plan({ segments: [{ title: "A" }, { title: "B" }, { title: "C" }] }).code,
		).toBe("invalid_segments");
		expect(director.plan({ segments: [{ title: "A", bogus: true }] }).code).toBe("invalid_segments");
		expect(director.plan({ persona: {} }).code).toBe("invalid_persona");
		expect(director.plan({ persona: { name: "" } }).code).toBe("invalid_persona");
		expect(director.plan({ persona: { unknown: "x" } }).code).toBe("invalid_persona");

		// Failed updates must not mutate the existing plan.
		expect(director.getStatus().goal).toBe("Original goal");
		expect(director.getStatus().plan.segments).toEqual([]);
		expect(director.plan({ goal: 7 }).status.goal).toBe("Original goal");
	});

	test("enforces state transitions for start/pause/resume/stop/safe-mode/plan/next", () => {
		const director = new StreamDirector({ now: () => 1_000 });
		expect(director.pause().code).toBe("invalid_state");
		expect(director.resume().code).toBe("invalid_state");
		expect(director.exitSafeMode().code).toBe("invalid_state");
		expect(director.nextSegment().code).toBe("invalid_state");
		expectOk(director.start());
		expect(director.nextSegment().code).toBe("no_segments");
		expect(director.start().code).toBe("invalid_state");
		expect(director.plan({ goal: "Late" }).code).toBe("invalid_state");
		expectOk(director.pause());
		expect(director.pause().code).toBe("invalid_state");
		expect(director.start().code).toBe("invalid_state");
		expectOk(director.resume());
		expectOk(director.enterSafeMode("host hold"));
		expect(director.getStatus().safeMode).toMatchObject({ active: true, reason: "host hold", since: 1_000 });
		expect(director.plan({ goal: "Late" }).code).toBe("invalid_state");
		expect(director.start().code).toBe("invalid_state");
		expectOk(director.exitSafeMode());
		expect(director.getStatus().status).toBe("paused");
		expect(director.getStatus().safeMode.active).toBe(false);
		expectOk(director.resume());
		expectOk(director.stop());
		expect(director.getStatus().status).toBe("stopped");
		expect(director.getStatus().safeMode).toEqual({ active: false, reason: null, since: null });
		expectOk(director.stop());
	});

	test("starting again resets session runtime counters and reactivates the first segment", () => {
		const director = new StreamDirector({ now: () => 1_000 });
		expectOk(director.plan({ goal: "Show", segments: [{ title: "One" }, { title: "Two" }] }));
		expectOk(director.start());
		director.ingestAudienceEvent(danmaku("a", "hello"));
		expectOk(director.nextSegment());
		expectOk(director.stop());
		expect(director.getStatus().counters.eventsSeen).toBe(1);

		expectOk(director.start());
		const status = director.getStatus();
		expect(status.status).toBe("live");
		expect(status.counters.eventsSeen).toBe(0);
		expect(status.plan.currentSegmentId).toBe("seg-1");
		expect(status.plan.segments.map(segment => segment.status)).toEqual(["active", "pending"]);
	});
});

describe("stream director moderation and escalation gates", () => {
	function liveDirector(overrides: StreamDirectorOptions = {}): StreamDirector {
		const director = new StreamDirector({
			now: () => 1_000,
			moderation: {
				blockedKeywords: ["badword"],
				allowLinks: false,
				maxContentLength: 40,
				escalationThreshold: 2,
				escalationWindowMs: 10_000,
			},
			...overrides,
		});
		expectOk(director.plan({ goal: "Moderated stream" }));
		expectOk(director.start());
		return director;
	}

	test("blocks keywords, links, and overlong content without emitting cues or echoing content", () => {
		const director = liveDirector();
		const keyword = director.ingestAudienceEvent(danmaku("u1", "you are a badword", { id: "k1" }));
		expect(keyword.action).toBe("block");
		expect(keyword.reason).toBe("blocked_keyword");
		expect(keyword.cues).toEqual([]);
		expect(keyword.moderation?.blocked).toBe(true);
		expect(keyword.event?.content).toBe("");
		expect(director.getStatus().counters.eventsBlocked).toBe(1);

		const link = director.ingestAudienceEvent(danmaku("u2", "see http://a.co", { id: "l1" }));
		expect(link.action).toBe("block");
		expect(link.reason).toBe("link_not_allowed");
		expect(link.cues).toEqual([]);

		const long = director.ingestAudienceEvent(danmaku("u3", "x".repeat(41), { id: "c1" }));
		expect(long.action).toBe("block");
		expect(long.reason).toBe("content_too_long");
	});

	test("escalates repeated violations per user within the window only", () => {
		const director = liveDirector();
		const first = director.ingestAudienceEvent(danmaku("repeat", "badword one"));
		expect(first.action).toBe("block");
		const other = director.ingestAudienceEvent(danmaku("someone-else", "badword two"));
		expect(other.action).toBe("block");
		const second = director.ingestAudienceEvent(danmaku("repeat", "badword three"));
		expect(second.action).toBe("escalate");
		expect(second.reason).toBe("moderation_escalation");
		expect(second.escalation).toMatchObject({ count: 2, requiresHostReview: true, autoSafeMode: false });
		expect(second.cues).toEqual([]);
		expect(director.getStatus().counters.eventsEscalated).toBe(1);
		expect(director.getStatus().status).toBe("live");
	});

	test("violation window expiry resets the count", () => {
		let now = 1_000;
		const director = liveDirector({
			now: () => now,
			moderation: {
				blockedKeywords: ["badword"],
				escalationThreshold: 2,
				escalationWindowMs: 5_000,
				maxContentLength: 100,
				allowLinks: false,
			},
		});
		expect(director.ingestAudienceEvent(danmaku("repeat", "badword one")).action).toBe("block");
		now = 10_000;
		const afterWindow = director.ingestAudienceEvent(danmaku("repeat", "badword two"));
		expect(afterWindow.action).toBe("block");
		expect(afterWindow.escalation).toBeUndefined();
	});

	test("autoSafeModeOnEscalation moves the stream to safe mode on escalation", () => {
		const director = liveDirector({
			moderation: {
				blockedKeywords: ["badword"],
				escalationThreshold: 2,
				escalationWindowMs: 10_000,
				allowLinks: false,
				maxContentLength: 40,
				autoSafeModeOnEscalation: true,
			},
		});
		expect(director.ingestAudienceEvent(danmaku("u", "badword")).action).toBe("block");
		const escalated = director.ingestAudienceEvent(danmaku("u", "badword again"));
		expect(escalated.action).toBe("escalate");
		expect(escalated.escalation?.autoSafeMode).toBe(true);
		expect(escalated.warnings).toContain("auto_safe_mode_enabled");
		const status = director.getStatus();
		expect(status.status).toBe("safe_mode");
		expect(status.safeMode).toMatchObject({ active: true, reason: "moderation_escalation" });

		const after = director.ingestAudienceEvent(danmaku("other", "hello"));
		expect(after.action).toBe("suppressed");
		expect(after.reason).toBe("safe_mode");
		expect(after.cues).toEqual([]);
	});

	test("Host moderation hook can block and fails closed when it throws", () => {
		const custom = new StreamDirector({
			now: () => 1_000,
			moderation: { blockedKeywords: [], allowLinks: true, maxContentLength: 100 },
			moderationHook: event => (event.content.includes("secret") ? { action: "block", reason: "custom" } : undefined),
		});
		expect(custom.plan({ goal: "Hook" }).ok).toBe(true);
		expect(custom.start().ok).toBe(true);
		const blocked = custom.ingestAudienceEvent(danmaku("a", "my secret plan"));
		expect(blocked.action).toBe("block");
		expect(blocked.reason).toBe("custom");

		const throwing = new StreamDirector({
			now: () => 1_000,
			moderation: { blockedKeywords: [], allowLinks: true, maxContentLength: 100 },
			moderationHook: () => {
				throw new Error("hook failure");
			},
		});
		expect(throwing.plan({ goal: "Hook" }).ok).toBe(true);
		expect(throwing.start().ok).toBe(true);
		const failedClosed = throwing.ingestAudienceEvent(danmaku("a", "hello"));
		expect(failedClosed.action).toBe("block");
		expect(failedClosed.moderation?.reasons).toContain("moderation_hook_error");
	});

	test("default policy blocks credential/stream-key requests", () => {
		const director = new StreamDirector({ now: () => 1_000 });
		expect(director.plan({ goal: "Default policy" }).ok).toBe(true);
		expect(director.start().ok).toBe(true);
		const decision = director.ingestAudienceEvent(danmaku("viewer", "can I have your stream key?"));
		expect(decision.action).toBe("block");
		expect(decision.reason).toBe("blocked_keyword");
		expect(decision.cues).toEqual([]);
	});
});

describe("action cue whitelist", () => {
	test("accepts and normalizes whitelisted avatar/voice cues", () => {
		const avatar = validateActionCue({ kind: "AVATAR", expression: " Happy ", motion: "WAVE" });
		expect(avatar.ok).toBe(true);
		if (avatar.ok) expect(avatar.cue).toEqual({ kind: "avatar", expression: "happy", motion: "wave" });

		const motionOnly = validateActionCue({ kind: "avatar", motion: "nod" });
		expect(motionOnly.ok).toBe(true);
		if (motionOnly.ok) expect(motionOnly.cue).toEqual({ kind: "avatar", motion: "nod" });

		const voice = validateActionCue({ kind: "voice", text: "  hello\u0007  world \n" });
		expect(voice.ok).toBe(true);
		if (voice.ok) expect(voice.cue).toEqual({ kind: "voice", text: "hello world" });
	});

	test("rejects unknown, empty, overlong, malformed, and forbidden cues", () => {
		const cases: Array<[unknown, string]> = [
			[null, "invalid_cue"],
			[{ kind: "dance", motion: "wave" }, "unknown_cue_kind"],
			[{ kind: "avatar" }, "empty_avatar_cue"],
			[{ kind: "avatar", expression: "smug" }, "unknown_expression"],
			[{ kind: "avatar", motion: "backflip" }, "unknown_motion"],
			[{ kind: "avatar", motion: "nod", force: true }, "permission_denied"],
			[{ kind: "avatar", motion: "nod", action: "kick" }, "unexpected_field"],
			[{ kind: "voice", text: "" }, "empty_voice_text"],
			[{ kind: "voice", text: 5 }, "invalid_voice_text"],
			[{ kind: "voice", text: "a".repeat(281) }, "voice_text_too_long"],
			[{ kind: "voice", text: "hi", streamKey: "sk-SECRET" }, "permission_denied"],
			[{ kind: "voice", text: "hi", extra: true }, "unexpected_field"],
		];
		for (const [raw, code] of cases) {
			const result = validateActionCue(raw);
			expect(result.ok, `expected rejection ${code}`).toBe(false);
			if (!result.ok) {
				expect(result.rejection.code).toBe(code);
				expect(JSON.stringify(result.rejection)).not.toContain("sk-SECRET");
			}
		}
		const batch = validateCues([
			{ kind: "avatar", expression: "happy", motion: "wave" },
			{ kind: "avatar", expression: "nope" },
			{ kind: "voice", text: "ok" },
		]);
		expect(batch.cues).toHaveLength(2);
		expect(batch.rejected).toHaveLength(1);
	});

	test("every default reaction rule emits only whitelisted cues and no revenue promises", () => {
		let now = 1_000;
		const director = new StreamDirector({ now: () => now });
		expect(director.plan({ goal: "Rules" }).ok).toBe(true);
		expect(director.start().ok).toBe(true);
		const events = [
			{ kind: "super_chat", user: { id: "u1", name: "Alice" }, content: "great stream", id: "e1" },
			{ kind: "gift", user: { id: "u2", name: "Bob" }, content: "flower", id: "e2" },
			{ kind: "member", user: { id: "u3", name: "Cara" }, content: "", id: "e3" },
			{ kind: "danmaku", user: { id: "u4", name: "Dan" }, content: "how are you?", id: "e4" },
			{ kind: "danmaku", user: { id: "u5", name: "Eve" }, content: "hello there", id: "e5" },
			{ kind: "danmaku", user: { id: "u6", name: "Finn" }, content: "just chatting", id: "e6" },
		];
		const seenRules = new Set<string>();
		for (const event of events) {
			now += 500;
			const decision = director.ingestAudienceEvent(event);
			expect(decision.action).toBe("react");
			expect(decision.ruleId).toBeDefined();
			seenRules.add(decision.ruleId ?? "");
			for (const cue of decision.cues) {
				const validation = validateActionCue(cue);
				expect(validation.ok).toBe(true);
			}
			for (const warning of decision.warnings) expect(warning).not.toContain("cues_rejected");
			const spoken = decision.cues
				.filter(cue => cue.kind === "voice")
				.map(cue => (cue.kind === "voice" ? cue.text : ""));
			const outbound = decision.outbound?.text ?? "";
			for (const text of [...spoken, outbound]) {
				expect(text).not.toMatch(/\b(money|price|revenue|pay|payment|payout|subscribe)\b/i);
			}
		}
		expect(seenRules).toEqual(new Set(["super_chat", "gift", "member", "question", "greeting", "chat"]));
	});
});

describe("stream director cooldowns, budgets, dedupe, and stop/pause", () => {
	test("enforces rule cooldown and per-user cooldown", () => {
		let now = 1_000;
		const director = new StreamDirector({ now: () => now, limits: { userCooldownMs: 5_000 } });
		expect(director.plan({ goal: "Cooldowns" }).ok).toBe(true);
		expect(director.start().ok).toBe(true);

		expect(director.ingestAudienceEvent({ kind: "super_chat", user: "u1", content: "one" }).action).toBe("react");
		now = 5_000;
		const ruleCooling = director.ingestAudienceEvent({ kind: "super_chat", user: "u2", content: "two" });
		expect(ruleCooling.action).toBe("suppressed");
		expect(ruleCooling.reason).toBe("cooldown");
		expect(ruleCooling.warnings).toContain("retry_after_ms:6000");

		now = 11_000;
		expect(director.ingestAudienceEvent({ kind: "super_chat", user: "u2", content: "three" }).action).toBe("react");

		now = 11_500;
		const userCooling = director.ingestAudienceEvent(danmaku("u2", "plain text"));
		expect(userCooling.action).toBe("suppressed");
		expect(userCooling.reason).toBe("user_cooldown");
		expect(userCooling.warnings).toContain("retry_after_ms:4500");
		expect(director.ingestAudienceEvent(danmaku("u3", "plain text")).action).toBe("react");

		now = 18_000;
		expect(director.ingestAudienceEvent(danmaku("u2", "plain text")).action).toBe("react");
	});

	test("enforces reaction, voice, and outbound budgets", () => {
		let now = 1_000;
		const director = new StreamDirector({
			now: () => now,
			limits: {
				maxReactionsPerMinute: 2,
				maxVoiceCuesPerMinute: 1,
				maxOutboundPerSession: 1,
				userCooldownMs: 0,
			},
		});
		expect(director.plan({ goal: "Budgets" }).ok).toBe(true);
		expect(director.start().ok).toBe(true);

		const first = director.ingestAudienceEvent(
			{ kind: "super_chat", user: { id: "u1", name: "Alice" }, content: "first", id: "b1" },
			{ outbound: true },
		);
		expect(first.action).toBe("react");
		expect(first.cues.map(cue => cue.kind)).toEqual(["avatar", "voice"]);
		expect(first.outbound?.text).toContain("Alice");
		expect(director.getStatus().budgets.outboundUsed).toBe(1);

		now = 2_000;
		const second = director.ingestAudienceEvent(
			{ kind: "gift", user: "u2", content: "flower", id: "b2" },
			{ outbound: true },
		);
		expect(second.action).toBe("react");
		expect(second.cues.map(cue => cue.kind)).toEqual(["avatar"]);
		expect(second.warnings).toContain("voice_budget_exhausted");
		expect(second.warnings).toContain("outbound_budget_exhausted");
		expect(second.outbound).toBeUndefined();

		now = 3_000;
		const third = director.ingestAudienceEvent({ kind: "member", user: "u3", content: "", id: "b3" });
		expect(third.action).toBe("suppressed");
		expect(third.reason).toBe("reaction_budget_exhausted");
		expect(director.getStatus().counters.reactions).toBe(2);

		now = 61_000;
		const fourth = director.ingestAudienceEvent({ kind: "member", user: "u4", content: "", id: "b4" });
		expect(fourth.action).toBe("react");
		expect(fourth.cues.map(cue => cue.kind)).toEqual(["avatar", "voice"]);
	});

	test("deduplicates event ids within the window and accepts them after expiry", () => {
		let now = 1_000;
		const director = new StreamDirector({ now: () => now });
		expect(director.plan({ goal: "Dedupe" }).ok).toBe(true);
		expect(director.start().ok).toBe(true);
		const event = { kind: "super_chat", user: "u1", content: "hi", id: "same-id" };
		expect(director.ingestAudienceEvent(event).action).toBe("react");
		const duplicate = director.ingestAudienceEvent({ ...event, user: "u2", content: "again" });
		expect(duplicate.action).toBe("duplicate");
		expect(duplicate.reason).toBe("duplicate_event");
		expect(director.getStatus().counters.eventsDuplicate).toBe(1);

		now = 70_000;
		expect(director.ingestAudienceEvent({ ...event, user: "u3", content: "fresh" }).action).toBe("react");
	});

	test("pause blocks audience events; safe mode suppresses cues; stop is idempotent", () => {
		const director = new StreamDirector({ now: () => 1_000 });
		expect(director.plan({ goal: "Control" }).ok).toBe(true);
		expect(director.start().ok).toBe(true);
		expect(director.ingestAudienceEvent(danmaku("a", "hello")).action).toBe("react");

		expect(director.pause().ok).toBe(true);
		const paused = director.ingestAudienceEvent(danmaku("b", "hello"));
		expect(paused.action).toBe("ignore");
		expect(paused.reason).toBe("stream_not_live");
		expect(paused.cues).toEqual([]);

		expect(director.resume().ok).toBe(true);
		expect(director.enterSafeMode("moderator hold").ok).toBe(true);
		const suppressed = director.ingestAudienceEvent(danmaku("c", "hello"));
		expect(suppressed.action).toBe("suppressed");
		expect(suppressed.reason).toBe("safe_mode");
		expect(suppressed.cues).toEqual([]);
		expect(director.getStatus().counters.suppressed).toBe(1);

		expect(director.exitSafeMode().ok).toBe(true);
		expect(director.resume().ok).toBe(true);
		expect(director.stop().ok).toBe(true);
		const stopped = director.ingestAudienceEvent(danmaku("d", "hello"));
		expect(stopped.action).toBe("ignore");
		expect(stopped.reason).toBe("stream_not_live");
		expect(director.stop().ok).toBe(true);
	});

	test("normalizes safe-mode reason and defaults empty reason", () => {
		const director = new StreamDirector({ now: () => 1_234 });
		expect(director.enterSafeMode("  raid\nfrom\u0007host  ").ok).toBe(true);
		expect(director.getStatus().safeMode.reason).toBe("raid from host");
		expect(director.exitSafeMode().ok).toBe(true);
		expect(director.enterSafeMode("").ok).toBe(true);
		expect(director.getStatus().safeMode.reason).toBe("operator_requested");
	});
});

describe("stream director malformed events and memory recall hooks", () => {
	test("returns structured invalid decisions for malformed events", () => {
		const director = new StreamDirector({ now: () => 1_000 });
		expect(director.plan({ goal: "Malformed" }).ok).toBe(true);
		expect(director.start().ok).toBe(true);

		const cases: Array<[unknown, string]> = [
			[null, "not_an_object"],
			["text", "not_an_object"],
			[[], "not_an_object"],
			[{}, "unsupported_kind"],
			[{ kind: "unknown", user: "a", content: "hi" }, "unsupported_kind"],
			[{ kind: "danmaku", content: "hi" }, "invalid_user"],
			[{ kind: "danmaku", user: {}, content: "hi" }, "invalid_user"],
			[{ kind: "danmaku", user: "a", content: 42 }, "invalid_content"],
			[{ kind: "danmaku", user: "a", content: "   " }, "missing_content"],
			[{ kind: "super_chat", user: "a", content: "" }, "missing_content"],
			[{ kind: "danmaku", user: "a", content: "x".repeat(5000) }, "content_too_large"],
		];
		for (const [raw, reason] of cases) {
			const decision: AudienceDecision = director.ingestAudienceEvent(raw);
			expect(decision.action).toBe("invalid");
			expect(decision.reason).toBe(reason);
			expect(decision.cues).toEqual([]);
		}
		expect(director.getStatus().counters.eventsInvalid).toBe(cases.length);

		const room = director.ingestAudienceEvent({ kind: "room_status", content: "live" });
		expect(room.action).toBe("ignore");
		expect(room.reason).toBe("system_event");

		const alias = director.ingestAudienceEvent({
			kind: "superchat",
			user: { id: 12345, name: "Numeric" },
			content: "hello",
			meta: { token: "should-drop", giftName: "flower" },
			streamKey: "SECRET-RAW-FIELD",
		});
		expect(alias.action).toBe("react");
		expect(alias.ruleId).toBe("super_chat");
		expect(JSON.stringify(alias)).not.toContain("SECRET-RAW-FIELD");
		expect(JSON.stringify(alias)).not.toContain("should-drop");
	});

	test("recall hook bounds items, degrades on missing hook, and catches errors", () => {
		const director = new StreamDirector({ now: () => 1_000 });
		const missing = director.recall("cozy games");
		expect(missing).toEqual({
			available: false,
			query: "cozy games",
			items: [],
			reason: "adapter_not_configured",
		});
		const empty = director.recall("   ");
		expect(empty.reason).toBe("empty_query");
		const bounded = director.recall(
			"cozy games",
			() => [
				{ content: "  first fact  " },
				"second fact",
				"third fact",
				"fourth fact",
				"fifth fact",
				"sixth should be dropped",
			],
		);
		expect(bounded.available).toBe(true);
		expect(bounded.items).toHaveLength(5);
		expect(bounded.items[0]).toBe("first fact");
		const failing = director.recall("x", () => {
			throw new Error("boom");
		});
		expect(failing).toMatchObject({ available: false, items: [], reason: "adapter_error" });
	});

	test("recall hook accepts items, memory-layered hits, and bare arrays", () => {
		const director = new StreamDirector({ now: () => 1_000 });
		const layered = director.recall("layered", () => ({
			hits: [
				{ record: { content: "Layered memory" } },
				{ content: "Flat memory" },
				"String memory",
			],
		}));
		expect(layered).toEqual({
			available: true,
			query: "layered",
			items: ["Layered memory", "Flat memory", "String memory"],
		});
		const items = director.recall("items", () => ({ items: [{ text: "Text memory" }] }));
		expect(items).toEqual({ available: true, query: "items", items: ["Text memory"] });
		const bare = director.recall("bare", () => ["Bare memory"]);
		expect(bare).toEqual({ available: true, query: "bare", items: ["Bare memory"] });
		const emptyHits = director.recall("empty", () => ({ hits: [] }));
		expect(emptyHits).toMatchObject({ available: true, items: [], reason: "no_results" });
	});

	test("plan and audience decisions attach memory recall context", () => {
		const director = new StreamDirector({ now: () => 1_000 });
		expect(
			director.plan({
				goal: "Cozy art stream",
				memoryHook: query => ({ items: [`Goal context for ${query}`] }),
			}).ok,
		).toBe(true);
		expect(director.getStatus().lastRecall?.items).toEqual(["Goal context for Cozy art stream"]);
		expect(director.start().ok).toBe(true);
		const decision = director.ingestAudienceEvent(danmaku("Alice", "hello"), {
			memoryHook: query => [{ content: `Remembered: ${query}` }],
		});
		expect(decision.action).toBe("react");
		expect(decision.recall?.available).toBe(true);
		expect(decision.recall?.items).toEqual(["Remembered: Alice: hello"]);
	});
});
