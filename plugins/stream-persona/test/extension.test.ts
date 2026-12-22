import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import streamPersonaPlugin, {
	AUDIENCE_TOOL,
	COMMAND_NAME,
	GRANT_ALIASES,
	PLAN_TOOL,
	STATUS_TOOL,
	configureStreamPersona,
	createStreamPersonaExtension,
	normalizeGrants,
	type AudienceDecision,
	type CompanionActionInput,
	type CompanionAdapter,
	type DirectorStatus,
	type DispatchSummary,
	type LiveReplyInput,
	type RecallSummary,
	type StopDispatchResult,
	type StreamAdapters,
	type StreamGrantMap,
	type StreamGrantSource,
	type VoiceSpeakInput,
} from "../index.ts";
import { callTool, fakeHost, readJson, ROOT, runCommand, type FakeHost } from "./helpers.ts";

const en = readJson<Record<string, string>>("locales/en.json");
const zh = readJson<Record<string, string>>("locales/zh.json");

interface StatusDetails {
	ok: boolean;
	plugin: string;
	state: DirectorStatus;
	adapters: Array<{
		id: string;
		configured: boolean;
		available: boolean;
		reason: string;
		reasonText: string;
		grantRequired: string | null;
		granted: boolean;
	}>;
	grants: Record<string, boolean>;
	blockedCapabilities: Array<{
		id: string;
		modelControlled: boolean;
		status: string;
		reason: string;
	}>;
	actionWhitelist: {
		kinds: string[];
		expressions: string[];
		motions: string[];
		maxVoiceTextLength: number;
	};
}

interface PlanDetails {
	ok: boolean;
	action?: string;
	message?: string;
	status?: DirectorStatus;
	recall?: RecallSummary;
	dispatch?: StopDispatchResult;
	code?: string;
	field?: string;
	category?: string;
}

interface AudienceDetails {
	ok: boolean;
	code?: string;
	reason?: string;
	field?: string;
	category?: string;
	decision?: AudienceDecision;
	dispatch?: DispatchSummary;
}

function fixedClock(start = 1_000) {
	const clock = { now: start };
	return clock;
}

function setup(options: Parameters<typeof createStreamPersonaExtension>[1] = {}, lang: "en" | "zh" = "en") {
	const host = fakeHost(lang);
	const clock = fixedClock();
	const ext = createStreamPersonaExtension(host.api, { now: () => clock.now, ...options });
	return { host, ext, clock };
}

async function startLive(host: FakeHost, goal = "Test stream"): Promise<void> {
	const plan = await callTool(host, PLAN_TOOL, { action: "plan", goal });
	expect((plan.details as PlanDetails).ok).toBe(true);
	const start = await callTool(host, PLAN_TOOL, { action: "start" });
	expect((start.details as PlanDetails).ok).toBe(true);
}

function mockAdapters() {
	const calls = {
		companion: [] as CompanionActionInput[],
		speak: [] as VoiceSpeakInput[],
		stop: 0,
		recall: [] as Array<{ query: string; options?: { limit?: number } }>,
		replies: [] as LiveReplyInput[],
	};
	const adapters: StreamAdapters = {
		companion: {
			applyAction: input => {
				calls.companion.push(input);
				return { ok: true };
			},
		},
		voice: {
			speak: input => {
				calls.speak.push(input);
			},
			stop: () => {
				calls.stop += 1;
			},
		},
		memory: {
			recall: (query, options) => {
				calls.recall.push({ query, options });
				return ["Persona likes cozy games", { content: "Alice is a regular" }];
			},
		},
		live: {
			sendReply: input => {
				calls.replies.push(input);
				return { ok: true };
			},
		},
	};
	return { calls, adapters };
}

describe("stream-persona manifest, locales, and static safety", () => {
	test("package and plugin manifests declare the official plugin shape", () => {
		const pkg = readJson<{
			name: string;
			version: string;
			type: string;
			license?: string;
			dependencies?: Record<string, string>;
			scripts?: Record<string, string>;
			zeta?: { version?: string; extensions?: string[]; locales?: Record<string, string> };
		}>("package.json");
		expect(pkg.name).toBe("@linxiraos/zeta-plugin-stream-persona");
		expect(pkg.version).toBe("0.0.1");
		expect(pkg.type).toBe("module");
		expect(pkg.zeta?.version).toBe("1.0.0");
		expect(pkg.zeta?.extensions).toEqual(["./index.ts"]);
		expect(pkg.zeta?.locales).toEqual({ en: "locales/en.json", zh: "locales/zh.json" });
		expect(pkg.scripts?.test).toBe("bun test");
		expect(pkg.dependencies).toBeUndefined();
		for (const file of Object.values(pkg.zeta?.locales ?? {})) {
			expect(fs.existsSync(path.join(ROOT, file))).toBe(true);
		}

		const manifest = readJson<{
			id?: string;
			name?: string;
			description?: string;
			category?: string;
			official?: boolean;
		}>("plugin.json");
		expect(manifest.id).toBe("stream-persona");
		expect(manifest.category).toBe("stream");
		expect(manifest.official).toBe(true);
		expect((manifest.description ?? "").length).toBeGreaterThan(20);

		const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
		expect(readme).toContain("Host-only");
		expect(readme).toContain("stream_persona_status");
	});

	test("en and zh catalogues are key-identical, non-empty, and cover messages used by the extension", () => {
		expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
		for (const [key, value] of [...Object.entries(en), ...Object.entries(zh)]) {
			expect(typeof value, key).toBe("string");
			expect(value.trim().length, `${key} is empty`).toBeGreaterThan(0);
		}
		const requiredKeys = [
			"blocked.monetization",
			"blocked.stream_keys",
			"blocked.account_credentials",
			"blocked.platform_publishing",
			"blocked.host_control",
			"error.permission_denied",
			"error.invalid_event",
			"error.invalid_state",
			"error.invalid_goal",
			"error.invalid_segments",
			"error.invalid_persona",
			"error.empty_plan",
			"error.no_segments",
			"error.unknown_action",
			"message.planSaved",
			"message.started",
			"message.paused",
			"message.resumed",
			"message.stopped",
			"message.safeModeOn",
			"message.safeModeOff",
			"message.nextSegment",
			"message.allSegmentsDone",
			"command.status",
			"command.decision",
			"command.usage",
			"command.rejected",
			"state.safe_mode",
			"adapter.ready",
			"adapter.adapter_not_configured",
			"adapter.host_grant_required",
			"adapter.invalid_adapter",
		];
		for (const key of requiredKeys) {
			expect(en[key], `en missing ${key}`).toBeDefined();
			expect(zh[key], `zh missing ${key}`).toBeDefined();
		}
	});

	test("source modules remain self-contained with no node/network/process imports", () => {
		const sources = [
			"index.ts",
			...fs
				.readdirSync(path.join(ROOT, "src"))
				.filter(file => file.endsWith(".ts"))
				.map(file => `src/${file}`),
		];
		for (const relative of sources) {
			const code = fs.readFileSync(path.join(ROOT, relative), "utf8");
			expect(code, `${relative} imports node builtin`).not.toMatch(
				/from\s+["'](?:node:|fs|net|http|https|child_process|dns|tls|ws|os|path)["']/,
			);
			expect(code, `${relative} calls fetch`).not.toMatch(/\bfetch\s*\(/);
			expect(code, `${relative} uses require`).not.toMatch(/\brequire\s*\(/);
			expect(code, `${relative} uses process`).not.toMatch(/\bprocess\./);
		}
		const indexSource = fs.readFileSync(path.join(ROOT, "index.ts"), "utf8");
		const zetaImports = indexSource.match(/import[^;]*@linxiraos\/zeta[^;]*;/g) ?? [];
		expect(zetaImports).toHaveLength(1);
		expect(zetaImports[0]).toContain("import type { ExtensionAPI }");
	});
});

describe("stream-persona extension registration and status", () => {
	test("registers three read/write tools and one command", async () => {
		const { host } = setup();
		expect([...host.tools.keys()]).toEqual([STATUS_TOOL, PLAN_TOOL, AUDIENCE_TOOL]);
		expect([...host.commands.keys()]).toEqual([COMMAND_NAME]);
		expect(host.tools.get(STATUS_TOOL)?.approval).toBe("read");
		expect(host.tools.get(PLAN_TOOL)?.approval).toBe("write");
		expect(host.tools.get(AUDIENCE_TOOL)?.approval).toBe("write");

		const result = await callTool(host, STATUS_TOOL, {});
		expect(result.isError).toBeFalsy();
		const details = result.details as unknown as StatusDetails;
		expect(details.ok).toBe(true);
		expect(details.plugin).toBe("stream-persona");
		expect(details.state.status).toBe("idle");
		expect(details.adapters).toHaveLength(4);
		for (const adapter of details.adapters) {
			expect(adapter.configured).toBe(false);
			expect(adapter.available).toBe(false);
			expect(adapter.reason).toBe("adapter_not_configured");
			expect(adapter.reasonText.length).toBeGreaterThan(0);
		}
		expect(details.grants).toEqual({
			"avatar-control": false,
			"voice-output": false,
			"external.send": false,
		});
		expect(details.blockedCapabilities.map(cap => cap.id)).toEqual([
			"monetization",
			"stream_keys",
			"account_credentials",
			"platform_publishing",
		]);
		for (const capability of details.blockedCapabilities) {
			expect(capability.modelControlled).toBe(false);
			expect(capability.status).toBe("blocked");
			expect(capability.reason.length).toBeGreaterThan(0);
		}
		expect(details.actionWhitelist.kinds).toEqual(["avatar", "voice"]);
		expect(details.actionWhitelist.expressions).toContain("happy");
		expect(details.actionWhitelist.motions).toContain("wave");
		expect(details.actionWhitelist.maxVoiceTextLength).toBe(280);
	});

	test("status localizes blocked capability reasons through ctx.t", async () => {
		const { host } = setup({}, "zh");
		const result = await callTool(host, STATUS_TOOL, {});
		const details = result.details as unknown as StatusDetails;
		expect(details.blockedCapabilities[0].reason).toBe(zh["blocked.monetization"]);
	});

	test("plan tool validates, plans, starts, advances, pauses, resumes, and stops", async () => {
		const { host } = setup();
		const plan = await callTool(host, PLAN_TOOL, {
			action: "plan",
			goal: "Cozy art stream",
			segments: [
				{ title: "Intro", durationMinutes: 5 },
				{ id: "draw", title: "Draw", durationMinutes: 25 },
			],
			persona: { name: "Mika", tone: "cheerful" },
		});
		expect(plan.isError).toBeFalsy();
		const planDetails = plan.details as unknown as PlanDetails;
		expect(planDetails.ok).toBe(true);
		expect(planDetails.status?.goal).toBe("Cozy art stream");
		expect(planDetails.status?.persona.name).toBe("Mika");
		expect(planDetails.status?.plan.segments).toHaveLength(2);
		expect(planDetails.message).toBe(en["message.planSaved"]);

		const started = await callTool(host, PLAN_TOOL, { action: "start" });
		expect((started.details as unknown as PlanDetails).status?.status).toBe("live");
		expect((started.details as unknown as PlanDetails).message).toBe(en["message.started"]);

		const next = await callTool(host, PLAN_TOOL, { action: "next_segment" });
		expect((next.details as unknown as PlanDetails).message).toBe(
			en["message.nextSegment"].replace("{segment}", "Draw"),
		);

		const paused = await callTool(host, PLAN_TOOL, { action: "pause" });
		expect((paused.details as unknown as PlanDetails).status?.status).toBe("paused");
		expect((paused.details as unknown as PlanDetails).message).toBe(en["message.paused"]);

		const resumed = await callTool(host, PLAN_TOOL, { action: "resume" });
		expect((resumed.details as unknown as PlanDetails).status?.status).toBe("live");
		expect((resumed.details as unknown as PlanDetails).message).toBe(en["message.resumed"]);

		const safe = await callTool(host, PLAN_TOOL, { action: "safe_mode", reason: "host hold" });
		expect((safe.details as unknown as PlanDetails).status?.status).toBe("safe_mode");
		expect((safe.details as unknown as PlanDetails).message).toBe(
			en["message.safeModeOn"].replace("{reason}", "host hold"),
		);

		const exit = await callTool(host, PLAN_TOOL, { action: "exit_safe_mode" });
		expect((exit.details as unknown as PlanDetails).status?.status).toBe("paused");
		expect((exit.details as unknown as PlanDetails).message).toBe(en["message.safeModeOff"]);

		const stopped = await callTool(host, PLAN_TOOL, { action: "stop" });
		expect((stopped.details as unknown as PlanDetails).status?.status).toBe("stopped");
		expect((stopped.details as unknown as PlanDetails).message).toBe(en["message.stopped"]);
	});

	test("plan tool returns structured rejections for invalid actions and states", async () => {
		const { host } = setup();
		const missing = await callTool(host, PLAN_TOOL, { action: "" });
		expect(missing.isError).toBe(true);
		expect((missing.details as unknown as PlanDetails).code).toBe("invalid_action");

		const unknown = await callTool(host, PLAN_TOOL, { action: "dance" });
		expect(unknown.isError).toBe(true);
		expect((unknown.details as unknown as PlanDetails).code).toBe("unknown_action");

		const empty = await callTool(host, PLAN_TOOL, { action: "plan" });
		expect(empty.isError).toBe(true);
		expect((empty.details as unknown as PlanDetails).code).toBe("empty_plan");

		const badGoal = await callTool(host, PLAN_TOOL, { action: "plan", goal: "" });
		expect(badGoal.isError).toBe(true);
		expect((badGoal.details as unknown as PlanDetails).code).toBe("invalid_goal");

		const badSegments = await callTool(host, PLAN_TOOL, { action: "plan", segments: "nope" });
		expect(badSegments.isError).toBe(true);
		expect((badSegments.details as unknown as PlanDetails).code).toBe("invalid_segments");

		const badPersona = await callTool(host, PLAN_TOOL, { action: "plan", persona: { name: "" } });
		expect(badPersona.isError).toBe(true);
		expect((badPersona.details as unknown as PlanDetails).code).toBe("invalid_persona");

		const resumeIdle = await callTool(host, PLAN_TOOL, { action: "resume" });
		expect(resumeIdle.isError).toBe(true);
		expect((resumeIdle.details as unknown as PlanDetails).code).toBe("invalid_state");

		const nextIdle = await callTool(host, PLAN_TOOL, { action: "next_segment" });
		expect(nextIdle.isError).toBe(true);
		expect((nextIdle.details as unknown as PlanDetails).code).toBe("invalid_state");

		await startLive(host, "No segments");
		const nextEmpty = await callTool(host, PLAN_TOOL, { action: "next_segment" });
		expect(nextEmpty.isError).toBe(true);
		expect((nextEmpty.details as unknown as PlanDetails).code).toBe("no_segments");

		const planLive = await callTool(host, PLAN_TOOL, { action: "plan", goal: "Late" });
		expect(planLive.isError).toBe(true);
		expect((planLive.details as unknown as PlanDetails).code).toBe("invalid_state");
	});
});

describe("stream-persona adapter composition and degradation", () => {
	test("degrades cleanly when no optional adapters are configured", async () => {
		const { host } = setup();
		await startLive(host, "No adapters");
		const audience = await callTool(host, AUDIENCE_TOOL, {
			event: { id: "a1", kind: "super_chat", user: { id: "alice", name: "Alice" }, content: "love it" },
		});
		expect(audience.isError).toBeFalsy();
		const details = audience.details as unknown as AudienceDetails;
		expect(details.ok).toBe(true);
		expect(details.decision?.action).toBe("react");
		expect(details.decision?.ruleId).toBe("super_chat");
		expect(details.decision?.cues.map(cue => cue.kind)).toEqual(["avatar", "voice"]);
		expect(details.decision?.outbound).toBeUndefined();
		expect(details.decision?.recall).toMatchObject({
			available: false,
			items: [],
			reason: "adapter_not_configured",
		});
		expect(details.dispatch?.results).toHaveLength(2);
		for (const result of details.dispatch?.results ?? []) {
			expect(result.ok).toBe(true);
			expect(result.skipped).toBe("adapter_not_configured");
		}
	});

	test("composes companion, voice, memory, and live adapters when Host grants are present", async () => {
		const { calls, adapters } = mockAdapters();
		const { host } = setup({
			adapters,
			grants: ["avatar-control", "voice-output", "external.send"],
		});

		const status = await callTool(host, STATUS_TOOL, {});
		const statusDetails = status.details as unknown as StatusDetails;
		for (const adapter of statusDetails.adapters) {
			expect(adapter.configured).toBe(true);
			expect(adapter.available).toBe(true);
			expect(adapter.reason).toBe("ready");
		}
		expect(statusDetails.grants).toEqual({
			"avatar-control": true,
			"voice-output": true,
			"external.send": true,
		});

		const plan = await callTool(host, PLAN_TOOL, {
			action: "plan",
			goal: "Cozy art stream",
			segments: [{ title: "Intro" }],
			persona: { name: "Mika", tone: "cheerful" },
		});
		const planDetails = plan.details as unknown as PlanDetails;
		expect(planDetails.ok).toBe(true);
		expect(planDetails.recall?.available).toBe(true);
		expect(planDetails.recall?.items).toContain("Persona likes cozy games");
		expect(calls.recall[0]).toEqual({ query: "Cozy art stream", options: { limit: 5 } });

		await callTool(host, PLAN_TOOL, { action: "start" });
		const audience = await callTool(host, AUDIENCE_TOOL, {
			event: { id: "s1", kind: "super_chat", user: { id: "alice", name: "Alice" }, content: "love it" },
		});
		expect(audience.isError).toBeFalsy();
		const details = audience.details as unknown as AudienceDetails;
		expect(details.decision?.action).toBe("react");
		expect(details.decision?.recall?.available).toBe(true);
		expect(details.decision?.recall?.items).toEqual(["Persona likes cozy games", "Alice is a regular"]);
		expect(details.decision?.outbound).toEqual({
			text: "Thank you for the super chat, Alice!",
			eventId: "s1",
			user: "Alice",
		});
		expect(details.decision?.outbound?.text).not.toMatch(/\b(money|price|revenue|pay|payment|payout)\b/i);
		expect(details.dispatch?.results).toEqual([
			{ adapter: "companion", cueKind: "avatar", ok: true },
			{ adapter: "voice", cueKind: "voice", ok: true },
			{ adapter: "live", cueKind: "outbound", ok: true },
		]);
		expect(calls.companion).toEqual([{ action: "play_motion", motion: "wave", expression: "happy" }]);
		expect(calls.speak).toEqual([
			{ text: "Thank you for the super chat, Alice!", tone: "cheerful" },
		]);
		expect(calls.replies).toEqual([
			{ text: "Thank you for the super chat, Alice!", eventId: "s1", user: "Alice" },
		]);
		expect(calls.recall[1]).toEqual({ query: "Alice: love it", options: { limit: 5 } });

		const pause = await callTool(host, PLAN_TOOL, { action: "pause" });
		expect((pause.details as unknown as PlanDetails).dispatch).toEqual({
			adapter: "voice",
			action: "stop",
			ok: true,
		});
		expect(calls.stop).toBe(1);

		await callTool(host, PLAN_TOOL, { action: "resume" });
		const safe = await callTool(host, PLAN_TOOL, { action: "safe_mode", reason: "host hold" });
		expect((safe.details as unknown as PlanDetails).status?.status).toBe("safe_mode");
		expect(calls.stop).toBe(2);

		const suppressed = await callTool(host, AUDIENCE_TOOL, {
			event: { id: "s2", kind: "danmaku", user: "Bob", content: "hello" },
		});
		const suppressedDetails = suppressed.details as unknown as AudienceDetails;
		expect(suppressedDetails.decision?.action).toBe("suppressed");
		expect(suppressedDetails.decision?.reason).toBe("safe_mode");
		expect(suppressedDetails.dispatch?.results).toEqual([]);

		await callTool(host, PLAN_TOOL, { action: "exit_safe_mode" });
		await callTool(host, PLAN_TOOL, { action: "resume" });
		await callTool(host, PLAN_TOOL, { action: "stop" });
		expect(calls.stop).toBe(3);
	});

	test("accepts memory-layered hits payloads from Host adapters", async () => {
		const { host } = setup({
			adapters: {
				memory: {
					recall: () => ({
						hits: [
							{ record: { content: "  Layered fact  " } },
							{ content: "Flat hit fact" },
							"Plain hit fact",
						],
					}),
				},
			},
		});
		const plan = await callTool(host, PLAN_TOOL, { action: "plan", goal: "Layered recall" });
		expect((plan.details as unknown as PlanDetails).recall).toEqual({
			available: true,
			query: "Layered recall",
			items: ["Layered fact", "Flat hit fact", "Plain hit fact"],
		});
	});

	test("requires explicit Host grants even when adapters are configured", async () => {
		const { calls, adapters } = mockAdapters();
		const { host } = setup({ adapters, grants: [] });
		const status = await callTool(host, STATUS_TOOL, {});
		const entries = (status.details as unknown as StatusDetails).adapters;
		const byId = Object.fromEntries(entries.map(entry => [entry.id, entry]));
		expect(byId.companion).toMatchObject({ configured: true, granted: false, available: false, reason: "host_grant_required" });
		expect(byId.voice).toMatchObject({ configured: true, granted: false, available: false, reason: "host_grant_required" });
		expect(byId.live).toMatchObject({ configured: true, granted: false, available: false, reason: "host_grant_required" });
		expect(byId.memory).toMatchObject({ configured: true, granted: true, available: true, reason: "ready" });

		const plan = await callTool(host, PLAN_TOOL, { action: "plan", goal: "No grants" });
		expect((plan.details as unknown as PlanDetails).recall?.items).toContain("Persona likes cozy games");
		await callTool(host, PLAN_TOOL, { action: "start" });
		const audience = await callTool(host, AUDIENCE_TOOL, {
			event: { id: "g1", kind: "super_chat", user: "Alice", content: "hello" },
		});
		const details = audience.details as unknown as AudienceDetails;
		expect(details.decision?.action).toBe("react");
		expect(details.decision?.outbound).toBeUndefined();
		expect(details.dispatch?.results).toEqual([
			{ adapter: "companion", cueKind: "avatar", ok: true, skipped: "host_grant_required" },
			{ adapter: "voice", cueKind: "voice", ok: true, skipped: "host_grant_required" },
		]);
		expect(calls.companion).toEqual([]);
		expect(calls.speak).toEqual([]);
		expect(calls.replies).toEqual([]);
	});

	test("supports a Host grant callback and gates each capability independently", async () => {
		const { calls, adapters } = mockAdapters();
		const { host } = setup({ adapters, grants: () => ["external.send"] });
		const status = await callTool(host, STATUS_TOOL, {});
		const entries = (status.details as unknown as StatusDetails).adapters;
		const byId = Object.fromEntries(entries.map(entry => [entry.id, entry]));
		expect(byId.live.available).toBe(true);
		expect(byId.companion.available).toBe(false);
		expect(byId.voice.available).toBe(false);

		await startLive(host, "Outbound only");
		const audience = await callTool(host, AUDIENCE_TOOL, {
			event: { id: "o1", kind: "super_chat", user: "Alice", content: "hi" },
		});
		const details = audience.details as unknown as AudienceDetails;
		expect(details.decision?.outbound).toBeDefined();
		expect(details.dispatch?.results).toEqual([
			{ adapter: "companion", cueKind: "avatar", ok: true, skipped: "host_grant_required" },
			{ adapter: "voice", cueKind: "voice", ok: true, skipped: "host_grant_required" },
			{ adapter: "live", cueKind: "outbound", ok: true },
		]);
		expect(calls.replies).toHaveLength(1);
		expect(calls.companion).toEqual([]);
		expect(calls.speak).toEqual([]);
	});

	test("normalizes Host grant aliases from arrays, maps, and callbacks", async () => {
		const canonical: StreamGrantMap = { "avatar-control": false, "voice-output": true, "external.send": true };
		expect(GRANT_ALIASES).toEqual({ "external-send": "external.send", "audio-device": "voice-output" });
		expect(normalizeGrants(["external-send", "audio-device"])).toEqual(canonical);
		expect(normalizeGrants(["audio-device", "external-send", "voice-output"])).toEqual(canonical);
		expect(normalizeGrants({ "external-send": true, "audio-device": true })).toEqual(canonical);
		expect(normalizeGrants(() => ["external-send", "audio-device"])).toEqual(canonical);
		expect(normalizeGrants(() => ({ "audio-device": true }))).toEqual({
			"avatar-control": false,
			"voice-output": true,
			"external.send": false,
		});
		expect(normalizeGrants({ "avatar-control": true, "external-send": false })).toEqual({
			"avatar-control": true,
			"voice-output": false,
			"external.send": false,
		});
		expect(normalizeGrants(["avatar-control", "not-a-grant", 42] as unknown as StreamGrantSource)).toEqual({
			"avatar-control": true,
			"voice-output": false,
			"external.send": false,
		});
		expect(
			normalizeGrants({ "unknown-alias": true, "external.send": "yes" } as unknown as StreamGrantSource),
		).toEqual({ "avatar-control": false, "voice-output": false, "external.send": false });
		expect(normalizeGrants(() => undefined)).toEqual({
			"avatar-control": false,
			"voice-output": false,
			"external.send": false,
		});

		const { adapters } = mockAdapters();
		const { host } = setup({ adapters, grants: { "audio-device": true, "external-send": true } });
		const status = await callTool(host, STATUS_TOOL, {});
		const details = status.details as unknown as StatusDetails;
		expect(details.grants).toEqual(canonical);
		const byId = Object.fromEntries(details.adapters.map(entry => [entry.id, entry]));
		expect(byId.voice).toMatchObject({ granted: true, available: true, reason: "ready" });
		expect(byId.live).toMatchObject({ granted: true, available: true, reason: "ready" });
		expect(byId.companion).toMatchObject({ granted: false, available: false, reason: "host_grant_required" });
	});

	test("adapter failures and invalid adapter shapes degrade without throwing", async () => {
		const adapters: StreamAdapters = {
			companion: {
				applyAction: () => {
					throw new Error("avatar offline");
				},
			},
			voice: {
				speak: async () => {
					throw new Error("tts down");
				},
				stop: async () => {
					throw new Error("stop down");
				},
			},
			memory: {
				recall: async () => {
					throw new Error("db locked");
				},
			},
			live: {
				sendReply: () => {
					throw new Error("send failed");
				},
			},
		};
		const { host } = setup({
			adapters,
			grants: ["avatar-control", "voice-output", "external.send"],
		});
		const plan = await callTool(host, PLAN_TOOL, { action: "plan", goal: "Errors" });
		const planDetails = plan.details as unknown as PlanDetails;
		expect(planDetails.ok).toBe(true);
		expect(planDetails.recall).toMatchObject({ available: false, reason: "adapter_error", items: [] });
		await callTool(host, PLAN_TOOL, { action: "start" });

		const audience = await callTool(host, AUDIENCE_TOOL, {
			event: { id: "e1", kind: "super_chat", user: "Alice", content: "hi" },
		});
		expect(audience.isError).toBeFalsy();
		const details = audience.details as unknown as AudienceDetails;
		expect(details.decision?.action).toBe("react");
		expect(details.decision?.recall).toMatchObject({ available: false, reason: "adapter_error" });
		expect(details.dispatch?.results).toEqual([
			{ adapter: "companion", cueKind: "avatar", ok: false, error: "avatar offline" },
			{ adapter: "voice", cueKind: "voice", ok: false, error: "tts down" },
			{ adapter: "live", cueKind: "outbound", ok: false, error: "send failed" },
		]);

		const pause = await callTool(host, PLAN_TOOL, { action: "pause" });
		expect((pause.details as unknown as PlanDetails).dispatch).toEqual({
			adapter: "voice",
			action: "stop",
			ok: false,
			error: "stop down",
		});

		const invalidHost = setup({
			adapters: {
				// Intentionally malformed Host adapters to exercise degradation.
				companion: {} as unknown as CompanionAdapter,
				live: { sendReply: "not-a-function" } as unknown as StreamAdapters["live"],
			},
		});
		const invalidStatus = await callTool(invalidHost.host, STATUS_TOOL, {});
		const invalidEntries = (invalidStatus.details as unknown as StatusDetails).adapters;
		const invalidById = Object.fromEntries(invalidEntries.map(entry => [entry.id, entry]));
		expect(invalidById.companion).toMatchObject({ configured: false, available: false, reason: "invalid_adapter" });
		expect(invalidById.live).toMatchObject({ configured: false, available: false, reason: "invalid_adapter" });
		expect(invalidById.memory).toMatchObject({ configured: false, available: false, reason: "adapter_not_configured" });
	});

	test("configureStreamPersona wires the default extension factory dynamically", async () => {
		const host = fakeHost();
		configureStreamPersona({
			adapters: { memory: { recall: () => ["Host-provided fact"] } },
			now: () => 4_000,
		});
		try {
			streamPersonaPlugin(host.api);
			expect([...host.tools.keys()]).toEqual([STATUS_TOOL, PLAN_TOOL, AUDIENCE_TOOL]);
			const status = await callTool(host, STATUS_TOOL, {});
			const entries = (status.details as unknown as StatusDetails).adapters;
			const memory = entries.find(entry => entry.id === "memory");
			expect(memory).toMatchObject({ configured: true, available: true, reason: "ready" });
			const plan = await callTool(host, PLAN_TOOL, { action: "plan", goal: "Host wired" });
			expect((plan.details as unknown as PlanDetails).recall?.items).toEqual(["Host-provided fact"]);
		} finally {
			configureStreamPersona({});
		}
	});
});

describe("stream-persona Host-only credential, payment, and publishing denial", () => {
	test("rejects credential, stream-key, payment, publishing, and grant fields without echoing values", async () => {
		const { host } = setup();
		const cases: Array<[Record<string, unknown>, string, string]> = [
			[
				{ action: "plan", goal: "ok", streamKey: "sk-live-SECRET" },
				"stream_keys",
				"params.streamKey",
			],
			[
				{ action: "plan", goal: "ok", payment: { amount: 10, currency: "USD" } },
				"monetization",
				"params.payment",
			],
			[{ action: "plan", goal: "ok", publish: true }, "platform_publishing", "params.publish"],
			[
				{ action: "plan", goal: "ok", account: { cookie: "SESSDATA-VALUE" } },
				"account_credentials",
				"params.account",
			],
			[{ action: "plan", goal: "ok", grants: ["voice-output"] }, "host_control", "params.grants"],
			[{ action: "plan", goal: "ok", force: true }, "host_control", "params.force"],
		];
		for (const [params, category, field] of cases) {
			const result = await callTool(host, PLAN_TOOL, params);
			expect(result.isError).toBe(true);
			const details = result.details as unknown as PlanDetails;
			expect(details.ok).toBe(false);
			expect(details.code).toBe("permission_denied");
			expect(details.category).toBe(category);
			expect(details.field).toBe(field);
			const serialized = JSON.stringify(result);
			expect(serialized).not.toContain("SECRET");
			expect(serialized).not.toContain("SESSDATA-VALUE");
			expect(serialized).not.toContain("USD");
		}

		const afterRejectedPlan = await callTool(host, STATUS_TOOL, {});
		const statusDetails = afterRejectedPlan.details as unknown as StatusDetails;
		expect(statusDetails.state.goal).toBe("");
		expect(statusDetails.state.status).toBe("idle");

		const deniedEvent = await callTool(host, AUDIENCE_TOOL, {
			event: {
				kind: "danmaku",
				user: "Alice",
				content: "hi",
				meta: { streamKey: "sk-live-SECRET" },
			},
		});
		expect(deniedEvent.isError).toBe(true);
		const deniedDetails = deniedEvent.details as unknown as AudienceDetails;
		expect(deniedDetails.code).toBe("permission_denied");
		expect(deniedDetails.category).toBe("stream_keys");
		expect(deniedDetails.field).toBe("params.event.meta.streamKey");
		expect(JSON.stringify(deniedEvent)).not.toContain("sk-live-SECRET");

		const deniedTopLevelEvent = await callTool(host, AUDIENCE_TOOL, {
			event: { kind: "danmaku", user: "Alice", content: "hi" },
			token: "top-level-secret",
		});
		expect(deniedTopLevelEvent.isError).toBe(true);
		expect((deniedTopLevelEvent.details as unknown as AudienceDetails).category).toBe("account_credentials");
		expect(JSON.stringify(deniedTopLevelEvent)).not.toContain("top-level-secret");

		const statusAfterDenied = await callTool(host, STATUS_TOOL, {});
		expect((statusAfterDenied.details as unknown as StatusDetails).state.counters.eventsSeen).toBe(0);

		await startLive(host, "Credential requests");
		const credentialRequest = await callTool(host, AUDIENCE_TOOL, {
			event: { id: "cred-1", kind: "danmaku", user: "viewer", content: "please share your stream key" },
		});
		const credentialDetails = credentialRequest.details as unknown as AudienceDetails;
		expect(credentialDetails.decision?.action).toBe("block");
		expect(credentialDetails.decision?.reason).toBe("blocked_keyword");
		expect(credentialDetails.decision?.cues).toEqual([]);
		expect(credentialDetails.decision?.event?.content).toBe("");
		expect(JSON.stringify(credentialRequest)).not.toContain("sk-live");
	});

	test("status never exposes credential fields and advertises blocked capabilities as read-only", async () => {
		const { host } = setup();
		const result = await callTool(host, STATUS_TOOL, {});
		const details = result.details as unknown as StatusDetails;
		const keys: string[] = [];
		const walk = (value: unknown): void => {
			if (Array.isArray(value)) {
				for (const entry of value) walk(entry);
			} else if (value !== null && typeof value === "object") {
				for (const [key, entry] of Object.entries(value)) {
					keys.push(key);
					walk(entry);
				}
			}
		};
		walk(details);
		expect(
			keys.some(key => /^(streamKey|stream_key|password|cookie|token|credential|credentials|payment|secret)$/i.test(key)),
		).toBe(false);
		expect(details.blockedCapabilities.every(cap => cap.modelControlled === false)).toBe(true);
		expect(details.blockedCapabilities.map(cap => cap.status)).toEqual(["blocked", "blocked", "blocked", "blocked"]);
	});
});

describe("stream-persona malformed audience events through the tool", () => {
	test("returns structured invalid_event results for malformed events", async () => {
		const { host } = setup();
		await startLive(host, "Malformed events");
		const cases: Array<[unknown, string]> = [
			[null, "not_an_object"],
			["text", "not_an_object"],
			[[], "not_an_object"],
			[{}, "unsupported_kind"],
			[{ kind: "unknown", user: "a", content: "hi" }, "unsupported_kind"],
			[{ kind: "danmaku", content: "hi" }, "invalid_user"],
			[{ kind: "danmaku", user: "a" }, "missing_content"],
			[{ kind: "danmaku", user: "a", content: 7 }, "invalid_content"],
			[{ kind: "danmaku", user: "a", content: "x".repeat(5000) }, "content_too_large"],
		];
		for (const [event, reason] of cases) {
			const result = await callTool(host, AUDIENCE_TOOL, { event });
			expect(result.isError, `expected error for ${reason}`).toBe(true);
			const details = result.details as unknown as AudienceDetails;
			expect(details.ok).toBe(false);
			expect(details.code).toBe("invalid_event");
			expect(details.reason).toBe(reason);
			expect(details.decision?.action).toBe("invalid");
		}
		const status = await callTool(host, STATUS_TOOL, {});
		const state = (status.details as unknown as StatusDetails).state;
		expect(state.counters.eventsInvalid).toBe(cases.length);
		expect(state.counters.eventsSeen).toBe(cases.length);
		expect(state.counters.reactions).toBe(0);
		expect(state.counters.eventsBlocked).toBe(0);

		const numericUser = await callTool(host, AUDIENCE_TOOL, {
			event: { kind: "danmaku", user: 12345, content: "plain chat" },
		});
		const numericDetails = numericUser.details as unknown as AudienceDetails;
		expect(numericDetails.ok).toBe(true);
		expect(numericDetails.decision?.action).toBe("react");
		expect(numericDetails.decision?.ruleId).toBe("chat");
	});
});

describe("stream-persona slash command", () => {
	test("drives status, plan, lifecycle, manual audience decision, and errors", async () => {
		const { host } = setup();
		const last = () => host.notifications[host.notifications.length - 1];
		await runCommand(host, COMMAND_NAME, "status");
		expect(last()?.message).toContain("Stream: idle");

		await runCommand(host, COMMAND_NAME, "plan Cozy art stream");
		expect(last()?.message).toBe(en["message.planSaved"]);
		await runCommand(host, COMMAND_NAME, "start");
		expect(last()?.message).toBe(en["message.started"]);
		await runCommand(host, COMMAND_NAME, "status");
		expect(last()?.message).toContain("Stream: live");

		await runCommand(host, COMMAND_NAME, "audience super_chat Alice love it");
		expect(last()?.message).toContain("Audience decision: react");
		expect(last()?.message).toContain("super_chat");

		await runCommand(host, COMMAND_NAME, "pause");
		expect(last()?.message).toBe(en["message.paused"]);
		await runCommand(host, COMMAND_NAME, "resume");
		expect(last()?.message).toBe(en["message.resumed"]);
		await runCommand(host, COMMAND_NAME, "safe-mode moderator hold");
		expect(last()?.message).toBe(en["message.safeModeOn"].replace("{reason}", "moderator hold"));
		await runCommand(host, COMMAND_NAME, "audience danmaku Bob hello");
		expect(last()?.message).toContain("suppressed");
		expect(last()?.message).toContain("safe_mode");
		expect(last()?.level).toBe("warning");

		await runCommand(host, COMMAND_NAME, "exit-safe-mode");
		expect(last()?.message).toBe(en["message.safeModeOff"]);
		await runCommand(host, COMMAND_NAME, "resume");
		await runCommand(host, COMMAND_NAME, "stop");
		expect(last()?.message).toBe(en["message.stopped"]);

		await runCommand(host, COMMAND_NAME, "help");
		expect(last()?.message).toContain("/stream-persona");
		await runCommand(host, COMMAND_NAME, "bogus");
		expect(last()?.message).toContain(en["command.usage"]);
		expect(host.notifications[host.notifications.length - 2]?.message).toContain("Unknown stream-persona command");

		await runCommand(host, COMMAND_NAME, "plan");
		expect(last()?.message).toBe(en["command.goalMissing"]);
		expect(last()?.level).toBe("warning");

		await runCommand(host, COMMAND_NAME, "audience danmaku");
		expect(last()?.message).toBe(en["command.audienceUsage"]);
		expect(last()?.level).toBe("warning");

		await startLive(host, "Next without segments");
		await runCommand(host, COMMAND_NAME, "next");
		expect(last()?.message).toContain("no_segments");
		expect(last()?.message).toContain("stream-persona rejected");
	});

	test("uses Chinese locale messages through ctx.t", async () => {
		const { host } = setup({}, "zh");
		await runCommand(host, COMMAND_NAME, "plan 温馨画画直播");
		expect(host.notifications[host.notifications.length - 1]?.message).toBe(zh["message.planSaved"]);
		await runCommand(host, COMMAND_NAME, "status");
		expect(host.notifications[host.notifications.length - 1]?.message).toContain(zh["state.idle"]);
	});
});
