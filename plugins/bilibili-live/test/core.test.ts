import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	DEFAULT_MAX_CONTENT_LENGTH,
	LiveEventPipeline,
	SEND_GRANT,
	createKeywordModerationHook,
	dispatchSendRequest,
	hasSendGrant,
	normalizeEvent,
	validateOutboundRequest,
	type BilibiliConnectorAdapter,
	type ModerationHook,
	type NormalizedEvent,
	type OutboundRequest,
} from "../core.ts";

const FIXTURE_FILE = path.resolve(import.meta.dir, "fixtures/events.json");
const fixtures = JSON.parse(fs.readFileSync(FIXTURE_FILE, "utf8")) as Record<string, Record<string, unknown>>;
const FIXED_NOW = 1_700_000_000_000;

function clone<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

function mustNormalize(raw: unknown, options: Parameters<typeof normalizeEvent>[1] = {}): NormalizedEvent {
	const result = normalizeEvent(raw, { now: () => FIXED_NOW, ...options });
	if (!result.ok) throw new Error(`expected normalization to succeed: ${result.code}: ${result.message}`);
	return result.event;
}

describe("normalizeEvent fixtures", () => {
	test("normalizes a danmaku fixture", () => {
		const event = mustNormalize(fixtures.danmaku);
		expect(event.kind).toBe("danmaku");
		expect(event.id).toBe("dm-1");
		expect(event.roomId).toBe("12345");
		expect(event.timestamp).toBe(1_700_000_000_000);
		expect(event.user).toEqual({ id: "1001", name: "alice" });
		expect(event.content).toBe("hello from fixture");
		expect(event.highlighted).toBe(false);
		expect(event.redacted).toBe(false);
		expect(event.meta).toEqual({});
	});

	test("normalizes a super_chat fixture and highlights high value", () => {
		const event = mustNormalize(fixtures.super_chat);
		expect(event.kind).toBe("super_chat");
		expect(event.price).toBe(120);
		expect(event.highlighted).toBe(true);
		expect(event.content).toBe("great stream");
	});

	test("normalizes a gift fixture and converts gold coins to RMB", () => {
		const event = mustNormalize(fixtures.gift);
		expect(event.kind).toBe("gift");
		expect(event.price).toBe(15);
		expect(event.highlighted).toBe(false);
		expect(event.content).toBe("sent Starlight Parcel x3");
		expect(event.meta).toEqual({
			giftName: "Starlight Parcel",
			count: 3,
			action: "sent",
			coinType: "gold",
			totalCoin: 15000,
		});
	});

	test("normalizes a member guard fixture", () => {
		const event = mustNormalize(fixtures.member);
		expect(event.kind).toBe("member");
		expect(event.price).toBe(198);
		expect(event.highlighted).toBe(true);
		expect(event.content).toBe("Captain x1");
		expect(event.meta).toEqual({
			action: "guard_buy",
			guardLevel: 3,
			guardName: "Captain",
			count: 1,
		});
	});

	test("normalizes plain member enter events", () => {
		const event = mustNormalize({
			kind: "member",
			roomId: "12345",
			user: { id: "1005", name: "erin" },
		});
		expect(event.kind).toBe("member");
		expect(event.content).toBe("erin entered the room");
		expect(event.meta).toEqual({ action: "enter" });
		expect(event.highlighted).toBe(false);
	});

	test("normalizes a room_status fixture", () => {
		const event = mustNormalize(fixtures.room_status);
		expect(event.kind).toBe("room_status");
		expect(event.roomId).toBe("12345");
		expect(event.user).toEqual({ id: "", name: "" });
		expect(event.content).toBe("Fixture stream");
		expect(event.meta).toEqual({ liveStatus: "live", title: "Fixture stream", viewerCount: 42 });
	});

	test("maps numeric and string room statuses", () => {
		expect(mustNormalize({ kind: "room_status", roomId: "1", liveStatus: 0 }).meta.liveStatus).toBe("offline");
		expect(mustNormalize({ kind: "room_status", roomId: "1", liveStatus: 2 }).meta.liveStatus).toBe("round");
		expect(mustNormalize({ kind: "room_status", roomId: "1", status: "offline" }).meta.liveStatus).toBe("offline");
		expect(mustNormalize({ kind: "room_status", roomId: "1", status: "streaming" }).meta.liveStatus).toBe("live");
	});

	test("accepts kind aliases and seconds timestamps", () => {
		const dm = mustNormalize({
			kind: "danmu",
			roomId: "12345",
			timestamp: 1_700_000_000,
			uname: "frank",
			message: "alias works",
		});
		expect(dm.kind).toBe("danmaku");
		expect(dm.timestamp).toBe(1_700_000_000_000);
		expect(dm.user.name).toBe("frank");
		const guard = mustNormalize({
			kind: "guard_buy",
			roomId: "12345",
			user: { name: "grace" },
			guard_level: 2,
			count: 2,
		});
		expect(guard.kind).toBe("member");
		expect(guard.content).toBe("Admiral x2");
	});

	test("never copies secret-shaped fields from raw payloads", () => {
		const raw = {
			...clone(fixtures.danmaku),
			stream_key: "STREAMKEY_SECRET_VALUE",
			cookie: "SESSDATA=COOKIE_SECRET_VALUE",
			sessdata: "COOKIE_SECRET_VALUE",
			bili_jct: "COOKIE_SECRET_VALUE",
			buvid3: "COOKIE_SECRET_VALUE",
			token: "TOKEN_SECRET_VALUE",
			extra: { authorization: "Bearer TOKEN_SECRET_VALUE" },
		};
		const result = normalizeEvent(raw, { now: () => FIXED_NOW });
		expect(result.ok).toBe(true);
		const serialized = JSON.stringify(result);
		for (const secret of ["STREAMKEY_SECRET_VALUE", "COOKIE_SECRET_VALUE", "TOKEN_SECRET_VALUE", "stream_key", "cookie", "authorization"]) {
			expect(serialized).not.toContain(secret);
		}
	});
});

describe("normalizeEvent malformed and oversized inputs", () => {
	test("rejects non-object inputs", () => {
		for (const raw of [null, undefined, "text", 42, []]) {
			const result = normalizeEvent(raw, { now: () => FIXED_NOW });
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.code).toBe("invalid-input");
		}
	});

	test("rejects unserializable inputs", () => {
		const circular: Record<string, unknown> = { kind: "danmaku" };
		circular.self = circular;
		const result = normalizeEvent(circular, { now: () => FIXED_NOW });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.code).toBe("invalid-input");
	});

	test("rejects missing or unsupported kinds", () => {
		const missing = normalizeEvent({ content: "hi" }, { now: () => FIXED_NOW });
		expect(missing.ok).toBe(false);
		if (!missing.ok) expect(missing.code).toBe("missing-field");
		const unsupported = normalizeEvent({ kind: "raffle" }, { now: () => FIXED_NOW });
		expect(unsupported.ok).toBe(false);
		if (!unsupported.ok) expect(unsupported.code).toBe("unsupported-kind");
	});

	test("rejects malformed fields", () => {
		const cases: Array<[unknown, string]> = [
			[{ kind: "danmaku", user: { name: "a" } }, "missing-field"],
			[{ kind: "danmaku", content: "hello" }, "missing-field"],
			[{ kind: "danmaku", user: { name: "a" }, content: 123 }, "invalid-field"],
			[{ kind: "danmaku", user: { name: "a" }, content: "hi", timestamp: "not-a-time" }, "invalid-field"],
			[{ kind: "danmaku", user: { name: "a" }, content: "hi", timestamp: -5 }, "invalid-field"],
			[{ kind: "danmaku", user: { name: "a" }, content: "hi", roomId: "bad room!" }, "invalid-field"],
			[{ kind: "danmaku", user: { name: "a" }, content: "hi", id: { nested: true } }, "invalid-field"],
			[{ kind: "gift", user: { name: "a" }, giftName: "x", count: 0 }, "invalid-field"],
			[{ kind: "gift", user: { name: "a" } }, "missing-field"],
			[{ kind: "member", user: { name: "a" }, guardLevel: 5 }, "invalid-field"],
			[{ kind: "super_chat", user: { name: "a" }, content: "hi", price: -1 }, "invalid-field"],
			[{ kind: "room_status", roomId: "12345", liveStatus: 9 }, "invalid-field"],
			[{ kind: "room_status", liveStatus: 1 }, "missing-field"],
			[{ kind: "room_status", roomId: "12345" }, "missing-field"],
			[{ kind: "room_status", roomId: "12345", liveStatus: 1, viewerCount: -3 }, "invalid-field"],
		];
		for (const [raw, code] of cases) {
			const result = normalizeEvent(raw, { now: () => FIXED_NOW });
			expect(result.ok, JSON.stringify(raw)).toBe(false);
			if (!result.ok) expect(result.code).toBe(code);
		}
	});

	test("rejects oversized payloads before parsing fields", () => {
		const raw = {
			...clone(fixtures.danmaku),
			padding: "x".repeat(20_000),
		};
		const result = normalizeEvent(raw, { now: () => FIXED_NOW });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.code).toBe("payload-too-large");

		const smallLimit = normalizeEvent(fixtures.danmaku, { now: () => FIXED_NOW, maxRawBytes: 64 });
		expect(smallLimit.ok).toBe(false);
		if (!smallLimit.ok) expect(smallLimit.code).toBe("payload-too-large");
	});

	test("rejects oversized content and user names", () => {
		const longContent = "a".repeat(DEFAULT_MAX_CONTENT_LENGTH + 1);
		const contentResult = normalizeEvent(
			{ kind: "danmaku", roomId: "12345", user: { name: "alice" }, content: longContent },
			{ now: () => FIXED_NOW },
		);
		expect(contentResult.ok).toBe(false);
		if (!contentResult.ok) expect(contentResult.code).toBe("content-too-large");

		const nameResult = normalizeEvent(
			{ kind: "danmaku", roomId: "12345", user: { name: "n".repeat(80) }, content: "hi" },
			{ now: () => FIXED_NOW },
		);
		expect(nameResult.ok).toBe(false);
		if (!nameResult.ok) expect(nameResult.code).toBe("field-too-large");
	});
});

describe("moderation hooks", () => {
	test("blocks sensitive content without echoing the keyword", () => {
		const hook = createKeywordModerationHook(["badword"], { action: "block", reason: "sensitive-content" });
		const result = normalizeEvent(
			{ kind: "danmaku", roomId: "12345", user: { name: "alice" }, content: "this is BADWORD here" },
			{ now: () => FIXED_NOW, moderationHooks: [hook] },
		);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.code).toBe("blocked");
			expect(result.reasons).toEqual(["sensitive-content"]);
			expect(result.message).not.toContain("badword");
			expect(result.message.toLowerCase()).not.toContain("badword");
		}
	});

	test("redacts sensitive content", () => {
		const hook = createKeywordModerationHook(["spoiler"], {
			action: "redact",
			reason: "redacted-spoiler",
			replacement: "[hidden]",
		});
		const result = normalizeEvent(
			{ kind: "danmaku", roomId: "12345", user: { name: "alice" }, content: "spoiler ahead" },
			{ now: () => FIXED_NOW, moderationHooks: [hook] },
		);
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.event.content).toBe("[hidden]");
			expect(result.event.redacted).toBe(true);
			expect(result.moderation.redacted).toBe(true);
			expect(result.moderation.reasons).toEqual(["redacted-spoiler"]);
		}
	});

	test("fails closed when a moderation hook throws", () => {
		const exploding: ModerationHook = () => {
			throw new Error("hook failed");
		};
		const result = normalizeEvent(fixtures.danmaku, { now: () => FIXED_NOW, moderationHooks: [exploding] });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.code).toBe("blocked");
			expect(result.reasons).toEqual(["moderation-error"]);
		}
	});

	test("passes direction and kind to outbound validation hooks", () => {
		const seen: Array<{ direction: string; kind: string }> = [];
		const hook: ModerationHook = input => {
			seen.push({ direction: input.direction, kind: input.kind });
			return input.content.includes("forbidden") ? { action: "block", reason: "outbound-policy" } : { action: "allow" };
		};
		const blocked = validateOutboundRequest(
			{ mode: "reply", content: "forbidden text" },
			{ moderationHooks: [hook] },
			{ roomId: "12345" },
		);
		expect(blocked.ok).toBe(false);
		if (!blocked.ok) expect(blocked.code).toBe("blocked");
		expect(seen).toEqual([{ direction: "outbound", kind: "reply" }]);

		const redact = createKeywordModerationHook(["classified"], {
			action: "redact",
			replacement: "[removed]",
		});
		const allowed = validateOutboundRequest(
			{ mode: "danmaku", content: "classified info" },
			{ moderationHooks: [redact] },
		);
		expect(allowed.ok).toBe(true);
		if (allowed.ok) {
			expect(allowed.redacted).toBe(true);
			expect(allowed.request.content).toBe("[removed]");
		}
	});
});

describe("LiveEventPipeline queue, cursor, dedup, rate limit", () => {
	test("bounds the queue and drops the oldest events", () => {
		const pipeline = new LiveEventPipeline({
			roomId: "12345",
			maxQueueSize: 3,
			rateLimit: false,
			now: () => FIXED_NOW,
		});
		for (let index = 1; index <= 5; index++) {
			const result = pipeline.ingest({
				...clone(fixtures.danmaku),
				id: `dm-${index}`,
				content: `message ${index}`,
			});
			expect(result.status).toBe("accepted");
			expect(result.event?.seq).toBe(index);
		}
		const stats = pipeline.stats();
		expect(stats.size).toBe(3);
		expect(stats.maxQueueSize).toBe(3);
		expect(stats.dropped).toBe(2);
		expect(stats.cursor).toBe(5);
		expect(stats.accepted).toBe(5);
		expect(pipeline.cursor).toBe(5);

		const window = pipeline.eventsSince(0);
		expect(window.cursor).toBe(5);
		expect(window.events.map(event => event.seq)).toEqual([3, 4, 5]);
		expect(window.truncated).toBe(true);
		expect(window.reset).toBe(false);

		const noGap = pipeline.eventsSince(2);
		expect(noGap.truncated).toBe(false);
		expect(noGap.events.map(event => event.seq)).toEqual([3, 4, 5]);
	});

	test("reads events since a cursor with limit and reset handling", () => {
		const pipeline = new LiveEventPipeline({
			roomId: "12345",
			maxQueueSize: 10,
			rateLimit: false,
			now: () => FIXED_NOW,
		});
		for (let index = 1; index <= 3; index++) {
			pipeline.ingest({ ...clone(fixtures.danmaku), id: `cursor-${index}`, content: `msg ${index}` });
		}
		expect(pipeline.cursor).toBe(3);
		expect(pipeline.eventsSince().events.map(event => event.seq)).toEqual([1, 2, 3]);
		expect(pipeline.eventsSince(1).events.map(event => event.seq)).toEqual([2, 3]);
		expect(pipeline.eventsSince(0, 2).events.map(event => event.seq)).toEqual([2, 3]);
		const future = pipeline.eventsSince(10);
		expect(future.reset).toBe(true);
		expect(future.events.map(event => event.seq)).toEqual([1, 2, 3]);
	});

	test("tracks latest room status", () => {
		const pipeline = new LiveEventPipeline({ rateLimit: false, now: () => FIXED_NOW });
		pipeline.ingest(fixtures.room_status);
		expect(pipeline.room).toEqual({
			roomId: "12345",
			liveStatus: "live",
			title: "Fixture stream",
			viewerCount: 42,
			timestamp: 1_700_000_000_004,
			seq: 1,
		});
		pipeline.ingest({ ...clone(fixtures.room_status), id: "rs-2", liveStatus: 0, timestamp: 1_700_000_000_005 });
		expect(pipeline.room?.liveStatus).toBe("offline");
	});

	test("dedups explicit ids and fingerprinted duplicates", () => {
		const pipeline = new LiveEventPipeline({ rateLimit: false, now: () => FIXED_NOW });
		const first = pipeline.ingest(fixtures.danmaku);
		const second = pipeline.ingest(clone(fixtures.danmaku));
		expect(first.status).toBe("accepted");
		expect(first.event?.seq).toBe(1);
		expect(second.status).toBe("duplicate");
		expect(second.cursor).toBe(1);
		expect(pipeline.stats().accepted).toBe(1);
		expect(pipeline.stats().duplicates).toBe(1);

		const withoutId = clone(fixtures.danmaku);
		delete withoutId.id;
		const pipeline2 = new LiveEventPipeline({ rateLimit: false, now: () => FIXED_NOW });
		const a = pipeline2.ingest(withoutId);
		const b = pipeline2.ingest(clone(withoutId));
		expect(a.status).toBe("accepted");
		expect(a.event?.id.startsWith("fp:")).toBe(true);
		expect(b.status).toBe("duplicate");
		expect(pipeline2.cursor).toBe(1);
	});

	test("dedupe window evicts old entries", () => {
		const pipeline = new LiveEventPipeline({
			rateLimit: false,
			dedupeWindow: 2,
			now: () => FIXED_NOW,
		});
		for (const id of ["w-1", "w-2", "w-3", "w-1"]) {
			pipeline.ingest({ ...clone(fixtures.danmaku), id, content: `window ${id}` });
		}
		expect(pipeline.stats().accepted).toBe(4);
		expect(pipeline.stats().duplicates).toBe(0);
	});

	test("rate limits per user with a sliding window", () => {
		let clock = FIXED_NOW;
		const pipeline = new LiveEventPipeline({
			roomId: "12345",
			rateLimit: { max: 2, windowMs: 1000 },
			now: () => clock,
		});
		const userEvent = (id: string) => ({
			...clone(fixtures.danmaku),
			id,
			timestamp: clock,
			content: `rate ${id}`,
		});
		expect(pipeline.ingest(userEvent("r-1")).status).toBe("accepted");
		expect(pipeline.ingest(userEvent("r-2")).status).toBe("accepted");
		const limited = pipeline.ingest(userEvent("r-3"));
		expect(limited.status).toBe("rate_limited");
		expect(pipeline.cursor).toBe(2);
		expect(pipeline.stats().rateLimited).toBe(1);

		const otherUser = pipeline.ingest({
			...userEvent("r-4"),
			user: { id: "2002", name: "other" },
		});
		expect(otherUser.status).toBe("accepted");
		expect(otherUser.event?.seq).toBe(3);

		clock += 1000;
		const retry = pipeline.ingest(userEvent("r-3"));
		expect(retry.status).toBe("accepted");
		expect(retry.event?.seq).toBe(4);
	});

	test("does not rate limit room status updates", () => {
		let clock = FIXED_NOW;
		const pipeline = new LiveEventPipeline({
			rateLimit: { max: 1, windowMs: 10_000 },
			now: () => clock,
		});
		for (let index = 1; index <= 4; index++) {
			clock += 1;
			const result = pipeline.ingest({
				...clone(fixtures.room_status),
				id: `status-${index}`,
				liveStatus: index % 2,
				timestamp: clock,
			});
			expect(result.status).toBe("accepted");
		}
		expect(pipeline.stats().accepted).toBe(4);
		expect(pipeline.stats().rateLimited).toBe(0);
	});

	test("counts invalid and blocked ingestion results", () => {
		const hook: ModerationHook = input =>
			input.content.includes("blocked") ? { action: "block", reason: "policy" } : { action: "allow" };
		const pipeline = new LiveEventPipeline({
			rateLimit: false,
			moderationHooks: [hook],
			now: () => FIXED_NOW,
		});
		const invalid = pipeline.ingest({ kind: "danmaku" });
		expect(invalid.status).toBe("invalid");
		const blocked = pipeline.ingest({
			...clone(fixtures.danmaku),
			id: "blocked-1",
			content: "blocked message",
		});
		expect(blocked.status).toBe("blocked");
		expect(pipeline.cursor).toBe(0);
		expect(pipeline.stats().invalid).toBe(1);
		expect(pipeline.stats().blocked).toBe(1);
		expect(pipeline.stats().accepted).toBe(0);
	});

	test("clear resets queue, cursor, and counters", () => {
		const pipeline = new LiveEventPipeline({ rateLimit: false, now: () => FIXED_NOW });
		pipeline.ingest(fixtures.danmaku);
		pipeline.clear();
		expect(pipeline.cursor).toBe(0);
		expect(pipeline.stats().size).toBe(0);
		expect(pipeline.room).toBeNull();
		expect(pipeline.eventsSince(0).events).toEqual([]);
	});
});

describe("outbound grant gate and dispatch", () => {
	test("denies send/reply without external.send grant and does not call adapter", async () => {
		const calls: string[] = [];
		const adapter: BilibiliConnectorAdapter = {
			sendReply: () => {
				calls.push("reply");
				return { id: "1" };
			},
			sendDanmaku: () => {
				calls.push("danmaku");
				return { id: "2" };
			},
		};
		for (const hostGrants of [undefined, [] as string[], ["external.listen"], ["external.sends"]]) {
			const outcome = await dispatchSendRequest(
				{ mode: "reply", content: "hello" },
				{ adapter, hostGrants, roomId: "12345" },
			);
			expect(outcome.ok).toBe(false);
			expect(outcome.denied).toBe(true);
			expect(outcome.code).toBe("grant-required");
			expect(outcome.requiredGrant).toBe(SEND_GRANT);
		}
		expect(calls).toEqual([]);
	});

	test("denies when grant source throws, fail closed", async () => {
		const adapter: BilibiliConnectorAdapter = {
			hasGrant: () => {
				throw new Error("grant backend down");
			},
			sendReply: () => ({ id: "never" }),
		};
		expect(await hasSendGrant(adapter, undefined)).toBe(false);
		const outcome = await dispatchSendRequest({ mode: "reply", content: "hello" }, { adapter });
		expect(outcome.denied).toBe(true);

		const throwingGrants = () => {
			throw new Error("bad grant config");
		};
		const direct = await dispatchSendRequest(
			{ mode: "reply", content: "hello" },
			{ adapter, hostGrants: throwingGrants },
		);
		expect(direct.denied).toBe(true);
	});

	test("allows only an explicit Host grant source", async () => {
		const sent: Array<{ kind: string; request: OutboundRequest; roomId: string }> = [];
		const adapter: BilibiliConnectorAdapter = {
			hasGrant: scope => scope === SEND_GRANT,
			sendReply: (request, context) => {
				sent.push({ kind: "reply", request, roomId: context.roomId });
				return { id: "r-1", timestamp: 1_700_000_000_000 };
			},
			sendDanmaku: (request, context) => {
				sent.push({ kind: "danmaku", request, roomId: context.roomId });
				return { id: "d-1" };
			},
		};
		const viaAdapter = await dispatchSendRequest(
			{ mode: "reply", content: "hi", replyTo: "dm-1" },
			{ adapter, roomId: "12345" },
		);
		expect(viaAdapter.ok).toBe(true);
		expect(viaAdapter.mode).toBe("reply");
		expect(viaAdapter.receipt).toEqual({ id: "r-1", timestamp: 1_700_000_000_000 });
		expect(sent[0]).toEqual({
			kind: "reply",
			request: { mode: "reply", content: "hi", replyTo: "dm-1" },
			roomId: "12345",
		});

		const viaHost = await dispatchSendRequest(
			{ mode: "danmaku", content: "hello chat" },
			{ adapter: { sendDanmaku: adapter.sendDanmaku }, hostGrants: ["external.send"], roomId: "12345" },
		);
		expect(viaHost.ok).toBe(true);
		expect(viaHost.mode).toBe("danmaku");

		const asyncChecker = async (scope: string) => scope === "external.send";
		const viaCallback = await dispatchSendRequest(
			{ mode: "danmaku", content: "async grant" },
			{ adapter: { sendDanmaku: adapter.sendDanmaku }, hostGrants: asyncChecker, roomId: "12345" },
		);
		expect(viaCallback.ok).toBe(true);
	});

	test("sanitizes adapter receipts and failures", async () => {
		const adapter: BilibiliConnectorAdapter = {
			hasGrant: () => true,
			sendReply: () =>
				Object.assign({ id: "receipt-1", timestamp: 1_700_000_000_123 }, {
					cookie: "SESSDATA=RECEIPT_COOKIE_SECRET",
					stream_key: "RECEIPT_STREAM_SECRET",
				}),
		};
		const outcome = await dispatchSendRequest(
			{ mode: "reply", content: "hello" },
			{ adapter, hostGrants: ["external.send"] },
		);
		expect(outcome.ok).toBe(true);
		expect(outcome.receipt).toEqual({ id: "receipt-1", timestamp: 1_700_000_000_123 });
		expect(JSON.stringify(outcome)).not.toContain("SECRET");
		expect(JSON.stringify(outcome)).not.toContain("cookie");

		const failing: BilibiliConnectorAdapter = {
			hasGrant: () => true,
			sendReply: () => {
				throw new Error("upstream SESSDATA=FAIL_SECRET");
			},
		};
		const failed = await dispatchSendRequest(
			{ mode: "reply", content: "hello" },
			{ adapter: failing, hostGrants: ["external.send"] },
		);
		expect(failed.ok).toBe(false);
		expect(failed.code).toBe("send-failed");
		expect(JSON.stringify(failed)).not.toContain("FAIL_SECRET");
	});

	test("reports missing connector or missing send method", async () => {
		const noAdapter = await dispatchSendRequest(
			{ mode: "reply", content: "hello" },
			{ hostGrants: ["external.send"] },
		);
		expect(noAdapter.ok).toBe(false);
		expect(noAdapter.code).toBe("connector-unavailable");

		const noMethod = await dispatchSendRequest(
			{ mode: "reply", content: "hello" },
			{ adapter: {}, hostGrants: ["external.send"] },
		);
		expect(noMethod.ok).toBe(false);
		expect(noMethod.code).toBe("connector-unavailable");
	});

	test("validates outbound mode, content, and reply target", () => {
		expect(validateOutboundRequest({ mode: "whisper", content: "hi" }).ok).toBe(false);
		expect(validateOutboundRequest({ mode: "reply", content: "   " }).ok).toBe(false);
		expect(validateOutboundRequest({ mode: "reply", content: "a".repeat(501) }).ok).toBe(false);
		expect(validateOutboundRequest({ mode: "reply", content: "hi", replyTo: "bad reply!" }).ok).toBe(false);
		const ok = validateOutboundRequest({ mode: "reply", content: "  hello  ", replyTo: "dm-1" });
		expect(ok.ok).toBe(true);
		if (ok.ok) {
			expect(ok.request).toEqual({ mode: "reply", content: "hello", replyTo: "dm-1" });
			expect(ok.redacted).toBe(false);
		}
	});
});

describe("live digest", () => {
	function raw(kind: string, id: string, name: string, content: string, extra: Record<string, unknown> = {}) {
		return {
			kind,
			id,
			roomId: "12345",
			timestamp: FIXED_NOW,
			user: { id: `u-${name}`, name },
			content,
			...extra,
		};
	}

	test("summarizes counts, highlights, questions, users, topics and room", () => {
		const pipeline = new LiveEventPipeline({ rateLimit: false, now: () => FIXED_NOW });
		pipeline.ingest(raw("danmaku", "d1", "alice", "这个游戏真好玩？"));
		pipeline.ingest(raw("danmaku", "d2", "bob", "今晚玩什么？"));
		pipeline.ingest(raw("super_chat", "sc1", "carol", "支持一下", { price: 30 }));
		pipeline.ingest(raw("gift", "g1", "dave", "送出礼物", { giftName: "Starlight", count: 2, price: 20 }));
		pipeline.ingest(raw("member", "m1", "erin", "上舰", { guardLevel: 3, price: 198 }));
		pipeline.ingest(raw("room_status", "r1", "room", "", { liveStatus: 1, title: "Cozy stream", viewerCount: 42 }));

		const digest = pipeline.digest({ maxTopics: 30 });
		expect(digest.window).toMatchObject({ fromSeq: 1, toSeq: 6, count: 6, reset: false, truncated: false });
		expect(digest.counts).toEqual({ danmaku: 2, super_chat: 1, gift: 1, member: 1, room_status: 1 });
		expect(digest.highlights.map(item => item.kind)).toEqual(["super_chat", "gift", "member"]);
		expect(digest.questions.map(item => item.id)).toEqual(["d2", "d1"]);
		expect(digest.topUsers[0]).toMatchObject({ user: { name: "alice" }, count: 1 });
		expect(digest.topics.some(topic => topic.term === "游戏")).toBe(true);
		expect(pipeline.digest().topics.length).toBeLessThanOrEqual(10);
		expect(digest.room).toMatchObject({ liveStatus: "live", title: "Cozy stream", viewerCount: 42 });
	});

	test("reports cursor reset/truncation and handles an empty window", () => {
		const pipeline = new LiveEventPipeline({ maxQueueSize: 2, rateLimit: false, now: () => FIXED_NOW });
		for (let index = 1; index <= 4; index += 1) {
			pipeline.ingest(raw("danmaku", `d${index}`, "alice", `line ${index}`));
		}
		const truncated = pipeline.digest({ since: 0 });
		expect(truncated.window.truncated).toBe(true);
		expect(truncated.window.count).toBe(2);
		const reset = pipeline.digest({ since: 99 });
		expect(reset.window.reset).toBe(true);
		expect(reset.window.count).toBe(2);

		const empty = new LiveEventPipeline({ now: () => FIXED_NOW }).digest();
		expect(empty.window).toMatchObject({ fromSeq: null, toSeq: 0, count: 0 });
		expect(empty.highlights).toEqual([]);
		expect(empty.topics).toEqual([]);
	});
});
