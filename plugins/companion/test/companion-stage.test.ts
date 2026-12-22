/**
 * companion_performance tool + stage/control page tests.
 *
 * Offline and deterministic: the host API is stubbed, the director uses its
 * fixed seed, and the pages are checked as static files.
 */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import companionPlugin, {
	CONTROL_PAGE,
	PERFORMANCE_ACTIONS,
	PERFORMANCE_TOOL,
	PLUGIN_ID,
	STAGE_PAGE,
	estimateSpeechDurationMs,
} from "../index.ts";

const ROOT = path.resolve(import.meta.dir, "..");

function readText(relative: string): string {
	return fs.readFileSync(path.join(ROOT, relative), "utf8");
}

interface FakeToolResult {
	content: Array<{ type: string; text?: string }>;
	details?: Record<string, unknown>;
	isError?: boolean;
}

interface FakeTool {
	name: string;
	label: string;
	description: string;
	approval?: unknown;
	parameters: unknown;
	execute: (
		toolCallId: string,
		params: unknown,
		signal: unknown,
		onUpdate: unknown,
		ctx: unknown,
	) => Promise<FakeToolResult>;
}

function makeHost() {
	const tools = new Map<string, FakeTool>();
	const stringType = (options?: Record<string, unknown>) => ({ type: "string", ...options });
	const numberType = (options?: Record<string, unknown>) => ({ type: "number", ...options });
	const api = {
		typebox: {
			Type: {
				Object: (shape: unknown) => shape,
				String: stringType,
				Number: numberType,
				Optional: (inner: unknown) => inner,
				Any: (options?: Record<string, unknown>) => ({ ...options }),
			},
		},
		registerTool: (tool: FakeTool) => {
			tools.set(tool.name, tool);
		},
		registerCommand: () => {
			// The performance tests do not exercise the slash command.
		},
	};
	companionPlugin(api as unknown as Parameters<typeof companionPlugin>[0]);
	return { tools };
}

async function callPerformance(tools: Map<string, FakeTool>, params: unknown): Promise<FakeToolResult> {
	const tool = tools.get(PERFORMANCE_TOOL);
	if (!tool) throw new Error(`missing ${PERFORMANCE_TOOL}`);
	return tool.execute("call-1", params, undefined, undefined, {});
}

function detailsOf(result: FakeToolResult): Record<string, unknown> {
	expect(result.details).toBeDefined();
	return result.details as Record<string, unknown>;
}

function expectFiniteTree(value: unknown, pathLabel: string): void {
	if (typeof value === "number") {
		expect(Number.isFinite(value), `${pathLabel} is not finite`).toBe(true);
		return;
	}
	if (Array.isArray(value)) {
		for (let index = 0; index < value.length; index += 1) {
			expectFiniteTree(value[index], `${pathLabel}[${index}]`);
		}
		return;
	}
	if (value !== null && typeof value === "object") {
		for (const [key, child] of Object.entries(value)) {
			expectFiniteTree(child, `${pathLabel}.${key}`);
		}
	}
}

function expectFrame(frame: unknown): Record<string, any> {
	expect(frame && typeof frame === "object").toBe(true);
	const value = frame as Record<string, any>;
	for (const key of ["timeMs", "deltaMs"]) {
		expect(typeof value[key], key).toBe("number");
	}
	for (const key of ["expression", "gaze", "body", "mouth"]) {
		expect(value[key] && typeof value[key] === "object", key).toBe(true);
	}
	expect(value.gesture === null || typeof value.gesture === "object").toBe(true);
	expect(["sil", "aa", "ih", "ou", "ee", "oh"]).toContain(value.mouth.viseme);
	expectFiniteTree(value, "frame");
	return value;
}

function stateOf(details: Record<string, unknown>): Record<string, any> {
	const state = details.state;
	expect(state && typeof state === "object").toBe(true);
	return state as Record<string, any>;
}

function expectLive2d(value: unknown): Record<string, number> {
	if (!value || typeof value !== "object") throw new Error("live2d output is not an object");
	const record = value as Record<string, unknown>;
	const parameters = record.parameters;
	if (!parameters || typeof parameters !== "object") {
		throw new Error("live2d parameters are not an object");
	}
	const channels = parameters as Record<string, number>;
	for (const [key, channel] of Object.entries(channels)) {
		expect(Number.isFinite(channel), `live2d parameter ${key}`).toBe(true);
	}
	expect(Object.keys(channels).length).toBeGreaterThan(0);
	return channels;
}

function expectVrm(value: unknown): Record<string, any> {
	const vrm = value as Record<string, any>;
	for (const key of ["expressions", "visemes", "bones"]) {
		expect(vrm[key] && typeof vrm[key] === "object", key).toBe(true);
	}
	expect(vrm.lookAt === null || typeof vrm.lookAt === "object").toBe(true);
	expectFiniteTree(vrm.expressions, "vrm.expressions");
	expectFiniteTree(vrm.visemes, "vrm.visemes");
	for (const bone of Object.values(vrm.bones) as Array<Record<string, number>>) {
		for (const axis of ["x", "y", "z"]) {
			expect(Number.isFinite(bone[axis]), `vrm bone ${axis}`).toBe(true);
		}
	}
	return vrm;
}

function expectRejection(result: FakeToolResult, code?: string): Record<string, unknown> {
	expect(result.isError).toBe(true);
	const details = detailsOf(result);
	expect(details.ok).toBe(false);
	expect(typeof details.code).toBe("string");
	expect(typeof details.message).toBe("string");
	if (code) expect(details.code).toBe(code);
	expect(result.content[0]?.text).toBe(JSON.stringify(details));
	return details;
}

// ---------------------------------------------------------------------------
// Tool registration and basic frames
// ---------------------------------------------------------------------------

describe("companion_performance tool", () => {
	test("registers as a write-approval tool with the declared actions", () => {
		const { tools } = makeHost();
		const tool = tools.get(PERFORMANCE_TOOL);
		expect(tool).toBeDefined();
		expect(tool?.approval).toBe("write");
		expect(tool?.description).toContain("deterministic");
		expect(tool?.description).toContain("never reads model files");
		expect([...PERFORMANCE_ACTIONS]).toEqual([
			"frame",
			"speak",
			"stop",
			"emotion",
			"gaze",
			"gesture",
			"reset",
		]);
	});

	test("frame returns a finite renderer-neutral frame and both default adapters", async () => {
		const { tools } = makeHost();
		const result = await callPerformance(tools, { action: "frame", deltaMs: 33 });
		expect(result.isError).toBeUndefined();
		const details = detailsOf(result);
		expect(details.ok).toBe(true);
		expect(details.action).toBe("frame");
		const frame = expectFrame(details.frame);
		expect(frame.deltaMs).toBeCloseTo(33, 5);
		expectLive2d(details.live2d);
		expectVrm(details.vrm);

		const state = stateOf(details);
		expect(state.frame).toBe(frame);
		expect(state.speaking).toBe(false);
		expect(state.gaze).toBe("user");
		expectFiniteTree(state.emotion, "state.emotion");
	});

	test("repeated frame calls are deterministic for the same host sequence", async () => {
		const first = makeHost();
		const second = makeHost();
		const sequence = [
			{ action: "frame", deltaMs: 16.7 },
			{ action: "emotion", emotion: { valence: 0.4, arousal: 0.2 } },
			{ action: "frame", deltaMs: 33 },
			{ action: "gaze", gaze: "left" },
			{ action: "frame", deltaMs: 50 },
		];
		const firstFrames: unknown[] = [];
		const secondFrames: unknown[] = [];
		for (const params of sequence) {
			firstFrames.push(detailsOf(await callPerformance(first.tools, params)).frame);
			secondFrames.push(detailsOf(await callPerformance(second.tools, params)).frame);
		}
		expect(JSON.stringify(firstFrames)).toBe(JSON.stringify(secondFrames));
	});
});

// ---------------------------------------------------------------------------
// Speech
// ---------------------------------------------------------------------------

describe("companion_performance speech", () => {
	test("speaks text with a deterministic timeline and stops after the duration", async () => {
		const { tools } = makeHost();
		const duration = estimateSpeechDurationMs("Hello stage");
		expect(duration).toBeGreaterThan(0);
		expect(estimateSpeechDurationMs("")).toBe(0);

		const spoken = await callPerformance(tools, {
			action: "speak",
			text: "Hello stage",
			durationMs: 600,
		});
		const spokenDetails = detailsOf(spoken);
		expect(spokenDetails.ok).toBe(true);
		const spokenFrame = expectFrame(spokenDetails.frame);
		expect(spokenFrame.mouth.active).toBe(true);
		expect(stateOf(spokenDetails).speaking).toBe(true);

		let lastFrame = spokenFrame;
		for (let index = 0; index < 8; index += 1) {
			const tick = detailsOf(await callPerformance(tools, { action: "frame", deltaMs: 100 }));
			lastFrame = expectFrame(tick.frame);
		}
		expect(lastFrame.mouth.active).toBe(false);
		expect(stateOf(detailsOf(await callPerformance(tools, { action: "frame" }))).speaking).toBe(false);
	});

	test("accepts a supplied SpeechTimeline and samples its visemes", async () => {
		const { tools } = makeHost();
		const result = await callPerformance(tools, {
			action: "speak",
			deltaMs: 100,
			speech: {
				text: "Hello",
				startMs: 0,
				durationMs: 900,
				visemes: [
					{ atMs: 50, viseme: "aa" },
					{ atMs: 400, viseme: "ou" },
				],
			},
		});
		const details = detailsOf(result);
		expect(details.ok).toBe(true);
		const frame = expectFrame(details.frame);
		expect(frame.mouth.active).toBe(true);
		expect(frame.mouth.viseme).toBe("aa");

		const later = detailsOf(await callPerformance(tools, { action: "frame", deltaMs: 100 }));
		expect(expectFrame(later.frame).mouth.viseme).toBe("aa");
		const third = detailsOf(await callPerformance(tools, { action: "frame", deltaMs: 100 }));
		expect(expectFrame(third.frame).mouth.viseme).toBe("aa");
		const fourth = detailsOf(await callPerformance(tools, { action: "frame", deltaMs: 100 }));
		expect(expectFrame(fourth.frame).mouth.viseme).toBe("ou");
	});

	test("stop clears speech without resetting emotion or gaze", async () => {
		const { tools } = makeHost();
		await callPerformance(tools, {
			action: "emotion",
			emotion: { valence: 0.7, arousal: 0.3 },
		});
		await callPerformance(tools, { action: "gaze", gaze: "right" });
		await callPerformance(tools, { action: "speak", text: "Hello there", durationMs: 900 });
		const stopped = detailsOf(await callPerformance(tools, { action: "stop" }));
		expect(stopped.ok).toBe(true);
		expect(expectFrame(stopped.frame).mouth.active).toBe(false);
		const state = stateOf(stopped);
		expect(state.speaking).toBe(false);
		expect(state.gaze).toBe("right");
		expect(state.emotion.valence).toBeCloseTo(0.7, 5);
	});
});

// ---------------------------------------------------------------------------
// Mutators and reset
// ---------------------------------------------------------------------------

describe("companion_performance mutators", () => {
	test("emotion, gaze, and gesture update state and frame", async () => {
		const { tools } = makeHost();
		const emotion = detailsOf(
			await callPerformance(tools, {
				action: "emotion",
				emotion: { valence: 0.8, arousal: 0.6, affinity: 0.4, dominance: -0.2 },
				deltaMs: 0,
			}),
		);
		const emotionState = stateOf(emotion);
		expect(emotionState.emotion).toEqual({
			valence: 0.8,
			arousal: 0.6,
			affinity: 0.4,
			dominance: -0.2,
		});

		const gaze = detailsOf(await callPerformance(tools, { action: "gaze", gaze: "left", deltaMs: 0 }));
		expect(stateOf(gaze).gaze).toBe("left");
		expect(expectFrame(gaze.frame).gaze.target).toBe("left");

		const gesture = detailsOf(
			await callPerformance(tools, {
				action: "gesture",
				gesture: { id: "wave", intensity: 0.9, params: { reach: 1, side: 1 } },
			}),
		);
		expect(gesture.ok).toBe(true);
		expect(expectFrame(gesture.frame).gesture.id).toBe("wave");

		const tick = detailsOf(await callPerformance(tools, { action: "frame", deltaMs: 100 }));
		expect(expectFrame(tick.frame).gesture.weight).toBeGreaterThan(0);
	});

	test("reset returns to neutral emotion, user gaze, no speech, and no gesture", async () => {
		const { tools } = makeHost();
		await callPerformance(tools, {
			action: "emotion",
			emotion: { valence: -0.9, arousal: 0.9, affinity: -0.5, dominance: 0.5 },
		});
		await callPerformance(tools, { action: "gaze", gaze: "screen" });
		await callPerformance(tools, { action: "gesture", gesture: { id: "nod" } });
		await callPerformance(tools, { action: "speak", text: "Do not keep this", durationMs: 1200 });

		const reset = detailsOf(await callPerformance(tools, { action: "reset" }));
		expect(reset.ok).toBe(true);
		const frame = expectFrame(reset.frame);
		expect(frame.gesture).toBeNull();
		expect(frame.mouth.active).toBe(false);
		const state = stateOf(reset);
		expect(state.speaking).toBe(false);
		expect(state.gaze).toBe("user");
		expect(state.emotion).toEqual({
			valence: 0,
			arousal: 0,
			affinity: 0,
			dominance: 0,
		});
	});
});

// ---------------------------------------------------------------------------
// Adapter profiles
// ---------------------------------------------------------------------------

describe("companion_performance adapter profiles", () => {
	test("a profile string returns only the selected adapter", async () => {
		const { tools } = makeHost();
		const live2dOnly = detailsOf(
			await callPerformance(tools, { action: "frame", profile: "live2d" }),
		);
		expectLive2d(live2dOnly.live2d);
		expect("vrm" in live2dOnly).toBe(false);

		const vrmOnly = detailsOf(await callPerformance(tools, { action: "frame", profile: "vrm" }));
		expectVrm(vrmOnly.vrm);
		expect("live2d" in vrmOnly).toBe(false);
	});

	test("a RendererProfile object is applied to both adapters", async () => {
		const { tools } = makeHost();
		const result = await callPerformance(tools, {
			action: "frame",
			profile: {
				id: "calibration-a",
				kind: "vrm",
				parameterMap: { headYaw: "HeadYaw", mouthOpen: "MouthOpen" },
				boneMap: { head: "HeadBone" },
				ranges: { HeadYaw: { min: -12, max: 12 } },
				restPose: { HeadYaw: 1 },
				mirror: true,
			},
		});
		const details = detailsOf(result);
		expect(details.ok).toBe(true);
		const parameters = expectLive2d(details.live2d);
		expect(typeof parameters.HeadYaw).toBe("number");
		expect(typeof parameters.MouthOpen).toBe("number");
		expect(Math.abs(parameters.HeadYaw)).toBeLessThanOrEqual(12);
		const vrm = expectVrm(details.vrm);
		expect(vrm.bones.HeadBone).toBeDefined();
	});

	test("unknown or path-like profiles are rejected", async () => {
		const { tools } = makeHost();
		expectRejection(
			await callPerformance(tools, { action: "frame", profile: "live3d" }),
			"invalid_input",
		);
		expectRejection(
			await callPerformance(tools, {
				action: "frame",
				profile: { id: "model/live2d", kind: "live2d" },
			}),
			"permission_denied",
		);
		expectRejection(
			await callPerformance(tools, { action: "frame", profile: { id: "x", kind: "other" } }),
			"invalid_input",
		);
	});
});

// ---------------------------------------------------------------------------
// Malformed input
// ---------------------------------------------------------------------------

describe("companion_performance malformed input", () => {
	const cases: Array<{ label: string; params: unknown; code: string }> = [
		{ label: "null", params: null, code: "invalid_input" },
		{ label: "array", params: [], code: "invalid_input" },
		{ label: "string", params: "frame", code: "invalid_input" },
		{ label: "missing action", params: {}, code: "missing_parameter" },
		{ label: "unknown action", params: { action: "dance" }, code: "invalid_input" },
		{ label: "negative delta", params: { action: "frame", deltaMs: -1 }, code: "invalid_input" },
		{ label: "string delta", params: { action: "frame", deltaMs: "fast" }, code: "invalid_input" },
		{
			label: "field that implies a grant",
			params: { action: "frame", permission: "grant" },
			code: "permission_denied",
		},
		{
			label: "field irrelevant to the action",
			params: { action: "frame", text: "ignored" },
			code: "invalid_input",
		},
		{ label: "missing emotion", params: { action: "emotion" }, code: "missing_parameter" },
		{
			label: "non-numeric emotion",
			params: { action: "emotion", emotion: { valence: "high" } },
			code: "invalid_input",
		},
		{
			label: "unknown emotion key",
			params: { action: "emotion", emotion: { mood: 1 } },
			code: "invalid_input",
		},
		{ label: "unknown gaze", params: { action: "gaze", gaze: "up" }, code: "invalid_input" },
		{
			label: "path-like gaze",
			params: { action: "gaze", gaze: "../secret" },
			code: "permission_denied",
		},
		{
			label: "unknown gesture",
			params: { action: "gesture", gesture: { id: "dance" } },
			code: "invalid_input",
		},
		{
			label: "invalid gesture params",
			params: { action: "gesture", gesture: { id: "wave", params: { x: {} } } },
			code: "invalid_input",
		},
		{ label: "missing speech", params: { action: "speak" }, code: "missing_parameter" },
		{ label: "blank text", params: { action: "speak", text: "   " }, code: "missing_parameter" },
		{ label: "non-string text", params: { action: "speak", text: 42 }, code: "invalid_input" },
		{ label: "zero duration", params: { action: "speak", text: "Hi", durationMs: 0 }, code: "invalid_input" },
		{
			label: "speech not an object",
			params: { action: "speak", speech: "hello" },
			code: "invalid_input",
		},
		{
			label: "speech without duration",
			params: { action: "speak", speech: { text: "Hello" } },
			code: "invalid_input",
		},
		{
			label: "speech with an invalid viseme",
			params: {
				action: "speak",
				speech: { startMs: 0, durationMs: 500, visemes: [{ atMs: 0, viseme: "zz" }] },
			},
			code: "invalid_input",
		},
	];

	test("every malformed case returns a structured error instead of throwing", async () => {
		const { tools } = makeHost();
		for (const testCase of cases) {
			const result = await callPerformance(tools, testCase.params);
			const details = expectRejection(result, testCase.code);
			expect(details.allowedActions ?? details.code).toBeDefined();
		}
	});

	test("error responses echo through details and text content", async () => {
		const { tools } = makeHost();
		const result = await callPerformance(tools, { action: "gaze", gaze: "up" });
		expect(result.isError).toBe(true);
		expect(result.content).toHaveLength(1);
		expect(result.content[0]?.type).toBe("text");
		const payload = JSON.parse(result.content[0]?.text ?? "{}");
		expect(payload).toEqual(result.details);
	});
});

// ---------------------------------------------------------------------------
// Manifest and pages
// ---------------------------------------------------------------------------

interface PanelDecl {
	id: string;
	title: string;
	kind: string;
	source?: { tool?: string; args?: Record<string, unknown> };
	entry?: string;
	columns?: string[];
}

describe("companion stage/control manifest contract", () => {
	const plugin = JSON.parse(readText("plugin.json")) as {
		id: string;
		description: string;
		ui?: { panels?: PanelDecl[] };
	};

	test("declares status, stage, control, and preview panels without relying on order", () => {
		expect(plugin.id).toBe(PLUGIN_ID);
		const panels = plugin.ui?.panels ?? [];
		const byId = new Map(panels.map(panel => [panel.id, panel]));

		const status = byId.get("status");
		expect(status?.kind).toBe("list");
		expect(status?.source?.tool).toBe("companion_state");
		expect(status?.source?.args).toEqual({ view: "status" });
		expect(status?.columns).toEqual(["field", "value"]);

		expect(byId.get("stage")?.kind).toBe("html");
		expect(byId.get("stage")?.entry).toBe(STAGE_PAGE);
		expect(byId.get("control")?.kind).toBe("html");
		expect(byId.get("control")?.entry).toBe(CONTROL_PAGE);
		expect(byId.get("preview")?.kind).toBe("html");
		expect(byId.get("preview")?.entry).toBe("pages/companion.html");

		for (const panel of panels) {
			if (panel.kind !== "html" || !panel.entry) continue;
			expect(fs.existsSync(path.join(ROOT, panel.entry)), panel.entry).toBe(true);
		}
	});
});

function stripScripts(html: string): string {
	return html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "<script></script>");
}

function extractScripts(html: string): Array<{ attributes: string; code: string }> {
	const scripts: Array<{ attributes: string; code: string }> = [];
	const pattern = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
	let match: RegExpExecArray | null;
	while ((match = pattern.exec(html)) !== null) {
		scripts.push({ attributes: match[1] ?? "", code: match[2] ?? "" });
	}
	return scripts;
}

const PAGES = [
	{ file: STAGE_PAGE, label: "stage" },
	{ file: CONTROL_PAGE, label: "control" },
] as const;

describe("companion stage and control pages", () => {
	for (const page of PAGES) {
		describe(page.file, () => {
			const html = readText(page.file);
			const markup = stripScripts(html);
			const scripts = extractScripts(html);

			test("has a restrictive CSP and exactly one inline script", () => {
				expect(html.toLowerCase().startsWith("<!doctype html>")).toBe(true);
				expect(html).toMatch(/http-equiv="Content-Security-Policy"/i);
				expect(html).toContain("default-src 'none'");
				expect(html).toContain("connect-src 'none'");
				expect(html).toContain("script-src 'unsafe-inline'");
				expect(html).toContain("style-src 'unsafe-inline'");
				expect(html).toContain("base-uri 'none'");
				expect(html).toContain("form-action 'none'");
				expect(scripts).toHaveLength(1);
				expect(scripts[0]?.attributes).not.toMatch(/\bsrc\s*=/i);
				expect(scripts[0]?.code.trim().length).toBeGreaterThan(0);
				expect(() => new Function(scripts[0]?.code ?? "")).not.toThrow();
			});

			test("references no external URLs, assets, styles, or fonts", () => {
				expect(html).not.toMatch(/https?:\/\//i);
				expect(html).not.toMatch(/@import\b/i);
				expect(html).not.toContain("url(");
				expect(html).not.toMatch(/\bsrc\s*=/i);
				expect(html).not.toMatch(/\bhref\s*=/i);
				expect(html).not.toMatch(/<link\b/i);
				expect(html).not.toMatch(/<img\b/i);
				expect(html).not.toMatch(/<iframe\b/i);
				expect(html).not.toMatch(/<object\b/i);
				expect(html).not.toMatch(/<embed\b/i);
				expect(html).not.toMatch(/<form\b/i);
				expect(html).not.toMatch(/<video\b/i);
				expect(html).not.toMatch(/<audio\b/i);
			});

			test("avoids dynamic code, HTML, network sinks, and inline handlers", () => {
				expect(html).not.toMatch(/\binnerHTML\b/);
				expect(html).not.toMatch(/\bouterHTML\b/);
				expect(html).not.toMatch(/\binsertAdjacentHTML\b/);
				expect(html).not.toMatch(/\bdocument\.write\b/);
				expect(html).not.toMatch(/\beval\s*\(/);
				expect(html).not.toMatch(/\bnew\s+Function\b/);
				expect(html).not.toMatch(/javascript\s*:/i);
				expect(html).not.toMatch(/\bfetch\s*\(/);
				expect(html).not.toMatch(/\bXMLHttpRequest\b/);
				expect(html).not.toMatch(/\bWebSocket\b/);
				expect(html).not.toMatch(/\bEventSource\b/);
				expect(html).not.toMatch(/\bsendBeacon\b/);
				expect(html).not.toMatch(/\bwindow\.open\s*\(/);
				expect(html).not.toMatch(/\bdocument\.cookie\b/);
				expect(html).not.toMatch(/\bpostMessage\s*\(/);
				expect(markup).not.toMatch(/<[a-z][^>]*\s+on[a-z]+\s*=/i);
			});

			test("uses the host bridge and names the performance tool", () => {
				expect(html).toContain("window.__zetaPage");
				expect(html).toContain("callTool");
				expect(html).toContain('"companion_performance"');
				expect(html).toContain("addEventListener");
				expect(html).toContain("getContext(\"2d\")");
				expect(html).toContain("demoFrame");
				if (page.label === "control") expect(html).toContain("textContent");
			});
		});
	}

	test("stage is a transparent fullscreen DPR-aware preview shell", () => {
		const html = readText(STAGE_PAGE);
		expect(html).toContain('<canvas');
		expect(html).toContain('id="stage"');
		expect(html).toContain("background: transparent");
		expect(html).toContain("position: fixed");
		expect(html).toContain("inset: 0");
		expect(html).toContain("devicePixelRatio");
		expect(html).toContain("requestAnimationFrame");
		expect(html).toContain("prefers-reduced-motion");
		expect(html).toContain("inFlight");
		expect(html).toContain("__zetaStage");
		expect(html).toContain("__zetaStage.update");
		expect(html).toContain("update:");
		expect(html).toContain("URLSearchParams");
		expect(html).toContain("transport: TRANSPORT");
		expect(html).toContain("16:9");
		expect(html).toContain("9:16");
		expect(html).not.toMatch(/<button\b/i);
		expect(html).not.toMatch(/<input\b/i);
		expect(html).not.toMatch(/<select\b/i);
	});

	test("control exposes emotion, gaze, gesture, speech, profile, and JSON panels", () => {
		const html = readText(CONTROL_PAGE);
		expect(html).toContain('id="emotion-valence"');
		expect(html).toContain('id="emotion-arousal"');
		expect(html).toContain('id="emotion-affinity"');
		expect(html).toContain('id="emotion-dominance"');
		expect((html.match(/<input[^>]+type="range"/g) ?? []).length).toBe(4);
		expect(html).toContain('id="gaze"');
		expect(html).toContain('id="gesture"');
		expect(html).toContain('id="speech-text"');
		expect(html).toContain('id="speech-duration"');
		expect(html).toContain('id="speech-timeline"');
		expect(html).toContain("JSON.parse");
		expect(html).toContain('id="profile"');
		for (const button of ["speak", "tick", "stop", "reset"]) {
			expect(html).toContain(`id="${button}"`);
		}
		expect(html).toContain(">Speak</button>");
		expect(html).toContain(">Tick</button>");
		expect(html).toContain(">Stop</button>");
		expect(html).toContain(">Reset</button>");
		expect(html).toContain('id="frame-json"');
		expect(html).toContain('id="live2d-json"');
		expect(html).toContain('id="vrm-json"');
		expect(html).toContain('id="preview"');
		expect(html).toContain("JSON.stringify");
		expect(html).toContain("textContent");
		expect(html).toContain("Demo mode");
	});
});

// ---------------------------------------------------------------------------
// Stage transport modes and control speech timeline input
// ---------------------------------------------------------------------------

describe("companion stage transport modes", () => {
	const html = readText(STAGE_PAGE);

	test("parses ?transport=push|poll|demo with a poll default", () => {
		expect(html).toContain("URLSearchParams");
		expect(html).toContain('get("transport")');
		expect(html).toContain('var DEFAULT_TRANSPORT = "poll"');
		for (const mode of ["push", "poll", "demo"]) {
			expect(html).toContain(`"${mode}"`);
		}
	});

	test("exposes transport and push entry points on window.__zetaStage", () => {
		expect(html).toContain("transport: TRANSPORT");
		expect(html).toContain("data-transport");
		expect(html).toContain("update: pushFrame");
		expect(html).toContain("push: pushFrame");
	});

	test("only polls the tool in poll mode and keeps the in-flight guard", () => {
		expect(html).toContain('if (TRANSPORT !== "poll") return;');
		expect(html).toContain("state.inFlight");
		expect(html).toContain("HOST_PUSH_WINDOW_MS");
	});

	test("stays free of external URLs", () => {
		expect(html).not.toMatch(/https?:\/\//i);
	});
});

describe("companion control speech timeline input", () => {
	const html = readText(CONTROL_PAGE);

	test("offers a SpeechTimeline JSON textarea and parses it locally", () => {
		expect(html).toContain('id="speech-timeline"');
		expect(html).toContain("SpeechTimeline JSON");
		expect(html).toContain("JSON.parse");
		expect(html).toContain("Array.isArray(timeline)");
		expect(html).toContain('{ action: "speak", speech: timeline }');
	});

	test("reports parse errors before calling the tool", () => {
		const handler = html.slice(
			html.indexOf('byId("speak").addEventListener'),
			html.indexOf('byId("tick").addEventListener')
		);
		expect(handler).toContain('"Timeline JSON parse error: "');
		expect(handler).toContain("return;");
		expect(handler.indexOf("parse error")).toBeLessThan(handler.indexOf("speech: timeline"));
	});

	test("keeps the text/duration fallback and the demo timeline path", () => {
		expect(html).toContain('{ action: "speak", text: text }');
		expect(html).toContain("payload.durationMs = duration");
		expect(html).toContain("payload.speech");
		expect(html).toContain("demo.speakUntil");
	});

	test("stays free of external URLs", () => {
		expect(html).not.toMatch(/https?:\/\//i);
	});
});
