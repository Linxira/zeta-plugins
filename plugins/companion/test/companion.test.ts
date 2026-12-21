/**
 * Companion plugin tests — dependency-free, offline, deterministic.
 *
 * The host API is stubbed (the plugin only type-imports `ExtensionAPI`), so the
 * suite runs with `bun test` from this folder without installing anything.
 */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import companionPlugin, {
	ACTIONS,
	ACTION_DEFINITIONS,
	ACTION_TOOL,
	ASSETS_TOOL,
	ASSET_SLOTS,
	COMMAND,
	COMPANION_PAGE,
	DURATION_MAX_MS,
	EXPRESSIONS,
	LOOK_TARGETS,
	MODE_TOOL,
	MODES,
	MOTIONS,
	PET_PRESENTATION,
	PET_STATES,
	PERFORMANCE_TOOL,
	PET_TEXT_MAX,
	PLUGIN_ID,
	PLUGIN_VERSION,
	STATE_TOOL,
	actionSummaries,
	buildSnapshot,
	createCompanionStore,
	createInitialState,
	isPetStateStale,
	mergePetStateFile,
	normalizeAction,
	normalizeExpression,
	normalizeLookTarget,
	normalizeMode,
	normalizeMotion,
	normalizePetState,
	normalizeToken,
	parsePetStateFile,
	project2D,
	project3D,
	projectPet,
	sanitizePetText,
	statusRows,
	toPetStateFile,
	validateActionRequest,
	validateModeInput,
	type ActionRejection,
	type CompanionAction,
	type CompanionState,
} from "../index.ts";

const ROOT = path.resolve(import.meta.dir, "..");

function readText(relative: string): string {
	return fs.readFileSync(path.join(ROOT, relative), "utf8");
}

interface PanelDecl {
	id: string;
	title: string;
	kind: string;
	source?: { tool?: string; args?: Record<string, unknown> };
	entry?: string;
	columns?: string[];
}

function readJson<T>(relative: string): T {
	return JSON.parse(readText(relative)) as T;
}

const enLocale = readJson<Record<string, string>>("locales/en.json");
const zhLocale = readJson<Record<string, string>>("locales/zh.json");

// ---------------------------------------------------------------------------
// Host stub
// ---------------------------------------------------------------------------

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

interface FakeCommand {
	description?: unknown;
	handler: (args: string, ctx: unknown) => Promise<void>;
}

function makeHost() {
	const tools = new Map<string, FakeTool>();
	const commands = new Map<string, FakeCommand>();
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
		registerCommand: (name: string, command: FakeCommand) => {
			commands.set(name, command);
		},
	};
	companionPlugin(api as unknown as Parameters<typeof companionPlugin>[0]);
	return { api, tools, commands };
}

interface FakeCtx {
	notices: Array<{ message: string; level?: string }>;
	ctx: {
		t: (key: string, fallback?: string) => string;
		ui: { notify: (message: string, level?: string) => void };
	};
}

function makeCtx(locale: Record<string, string> = {}): FakeCtx {
	const notices: Array<{ message: string; level?: string }> = [];
	const ctx = {
		t: (key: string, fallback?: string) => locale[key] ?? fallback ?? key,
		ui: {
			notify: (message: string, level?: string) => {
				notices.push(level === undefined ? { message } : { message, level });
			},
		},
	};
	return { ctx, notices };
}

const idleToolCtx = makeCtx().ctx;

function callTool(tools: Map<string, FakeTool>, name: string, params: unknown, ctx: unknown = idleToolCtx) {
	const tool = tools.get(name);
	if (!tool) throw new Error(`missing tool ${name}`);
	return tool.execute("call-1", params, undefined, undefined, ctx);
}

function rejectionOf(result: { ok: boolean }): ActionRejection {
	expect(result.ok).toBe(false);
	return result as ActionRejection;
}

// ---------------------------------------------------------------------------
// Manifest and package
// ---------------------------------------------------------------------------

describe("companion manifest and package", () => {
	const pkg = readJson<{
		name: string;
		version: string;
		type: string;
		zeta?: { version?: string; extensions?: string[]; locales?: Record<string, string> };
	}>("package.json");
	const plugin = readJson<{
		id: string;
		name: string;
		description: string;
		category?: string;
		official?: boolean;
		ui?: { panels?: PanelDecl[] };
	}>("plugin.json");

	test("package.json declares the official plugin package contract", () => {
		expect(pkg.name).toBe("@linxiraos/zeta-plugin-companion");
		expect(pkg.version).toBe("0.0.1");
		expect(pkg.type).toBe("module");
		expect(pkg.zeta?.version).toBe("1.0.0");
		expect(pkg.zeta?.extensions).toEqual(["./index.ts"]);
		expect(pkg.zeta?.locales).toEqual({ en: "locales/en.json", zh: "locales/zh.json" });
		for (const file of pkg.zeta?.locales ? Object.values(pkg.zeta.locales) : []) {
			expect(fs.existsSync(path.join(ROOT, file))).toBe(true);
		}
		expect(fs.existsSync(path.join(ROOT, "index.ts"))).toBe(true);
	});

	test("plugin.json declares catalogue fields and optional panels", () => {
		expect(plugin.id).toBe("companion");
		expect(plugin.name).toBe("Companion");
		expect(plugin.description.length).toBeGreaterThan(20);
		expect(plugin.category).toBe("companion");
		expect(plugin.official).toBe(true);
		const panels = plugin.ui?.panels ?? [];
		const list = panels.find(panel => panel.id === "status");
		expect(list?.kind).toBe("list");
		expect(list?.source?.tool).toBe(STATE_TOOL);
		expect(list?.source?.args).toEqual({ view: "status" });
		expect(list?.columns).toEqual(["field", "value"]);
		const stage = panels.find(panel => panel.id === "stage");
		expect(stage?.kind).toBe("html");
		expect(stage?.entry).toBe("pages/stage.html");
		const control = panels.find(panel => panel.id === "control");
		expect(control?.kind).toBe("html");
		expect(control?.entry).toBe("pages/control.html");
		const preview = panels.find(panel => panel.id === "preview");
		expect(preview?.kind).toBe("html");
		expect(preview?.entry).toBe(COMPANION_PAGE);
		for (const panel of panels) {
			if (panel.kind !== "html" || !panel.entry) continue;
			expect(fs.existsSync(path.join(ROOT, panel.entry)), panel.entry).toBe(true);
		}
	});

	test("README documents the modes, pet interface, whitelist, and asset slots", () => {
		const readme = readText("README.md");
		for (const phrase of ["LEVEL 2D", "LEVEL 3D", "pet-interface", "Live2D", "VRM", "whitelist", "asset-slot"]) {
			expect(readme).toContain(phrase);
		}
	});
});

// ---------------------------------------------------------------------------
// Normalization (2D / 3D)
// ---------------------------------------------------------------------------

describe("companion normalization", () => {
	test("modes and tokens normalize case-insensitively with aliases", () => {
		expect(normalizeMode("2d")).toBe("2d");
		expect(normalizeMode("2D")).toBe("2d");
		expect(normalizeMode("Live2D")).toBe("2d");
		expect(normalizeMode("level 2d")).toBe("2d");
		expect(normalizeMode("3d")).toBe("3d");
		expect(normalizeMode("VRM")).toBe("3d");
		expect(normalizeMode("three-vrm")).toBe("3d");
		expect(normalizeMode("pet")).toBe("pet");
		expect(normalizeMode("petMode")).toBe("pet");
		for (const bad of ["4d", "", "   ", "2d/../", null, undefined, 42, {}, []]) {
			expect(normalizeMode(bad)).toBeNull();
		}
		expect(normalizeToken("level 2D")).toBe("level_2d");
		expect(normalizeToken("setExpression")).toBe("set_expression");
		expect(normalizeToken("headShake")).toBe("head_shake");
		expect(normalizeToken("")).toBeNull();
		expect(normalizeToken(7)).toBeNull();
	});

	test("expressions, motions, targets, and actions normalize to the whitelist", () => {
		expect(normalizeExpression("HAPPY")).toBe("happy");
		expect(normalizeExpression("Surprise")).toBe("surprised");
		expect(normalizeExpression("shy")).toBe("shy");
		expect(normalizeExpression("dancing")).toBeNull();
		expect(normalizeExpression("../etc")).toBeNull();
		expect(normalizeExpression(12)).toBeNull();
		for (const expression of EXPRESSIONS) expect(normalizeExpression(expression)).toBe(expression);

		expect(normalizeMotion("headShake")).toBe("head_shake");
		expect(normalizeMotion("look-left")).toBe("look_left");
		expect(normalizeMotion("lookAtUser")).toBe("look_at_user");
		expect(normalizeMotion("FLY")).toBeNull();
		for (const motion of MOTIONS) expect(normalizeMotion(motion)).toBe(motion);

		expect(normalizeLookTarget("Camera")).toBe("camera");
		expect(normalizeLookTarget("center")).toBe("camera");
		expect(normalizeLookTarget("viewer")).toBe("user");
		expect(normalizeLookTarget("left")).toBe("left");
		expect(normalizeLookTarget("up")).toBeNull();
		for (const target of LOOK_TARGETS) expect(normalizeLookTarget(target)).toBe(target);

		expect(normalizeAction("setExpression")).toBe("set_expression");
		expect(normalizeAction("play_motion")).toBe("play_motion");
		expect(normalizeAction("dance")).toBeNull();
		for (const action of ACTIONS) expect(normalizeAction(action)).toBe(action);
	});

	test("initial state projects into LEVEL 2D and LEVEL 3D", () => {
		const state = createInitialState({ now: 1000, mode: "2d" });
		expect(state.pet).toEqual({ state: "idle", since: 1000 });
		expect(state.revision).toBe(0);

		const view2d = project2D(state);
		expect(view2d.level).toBe("2d");
		expect(view2d.expressionSlot).toBe("expression.neutral");
		expect(view2d.motionSlot).toEqual({ name: "motion.idle", group: "Idle", index: 0, loop: true });
		expect(view2d.parameters).toEqual({
			angleX: 0,
			angleY: 0,
			angleZ: 0,
			bodyAngleX: 0,
			eyeOpen: 1,
			mouthOpen: 0,
			mouthForm: 0,
			browY: 0,
		});
		expect(view2d.pet).toEqual({ state: "idle", since: 1000 });

		const view3d = project3D(state);
		expect(view3d.level).toBe("3d");
		expect(view3d.preset).toBe("neutral");
		expect(view3d.expressionClip).toBe("neutral");
		expect(view3d.motionClip).toBe("clip.idle");
		expect(view3d.motionLoop).toBe(true);
		expect(view3d.pose.headRotation).toEqual({ x: 0, y: 0, z: 0 });
		expect(view3d.visemes).toEqual({ aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 });

		const petView = projectPet(state);
		expect(petView.level).toBe("pet");
		expect(petView.stateFile).toEqual({ state: "idle", since: 1000 });
		expect(petView.presentation).toEqual({ expression: "neutral", motion: "idle" });
		expect(petView.bubble).toBeNull();
	});

	test("unified state stores both 2D and 3D projections plus pet view", () => {
		const store = createCompanionStore({ now: () => 4000 });
		const snapshot = store.snapshot();
		expect(snapshot.plugin).toBe(PLUGIN_ID);
		expect(snapshot.version).toBe(PLUGIN_VERSION);
		expect(snapshot.mode).toBe("2d");
		expect(snapshot.level).toBe("2d");
		expect(snapshot.modes).toEqual([...MODES]);
		expect(snapshot.projections["2d"].level).toBe("2d");
		expect(snapshot.projections["3d"].level).toBe("3d");
		expect(snapshot.projections.pet.level).toBe("pet");
		expect(snapshot.view).toBe(snapshot.projections["2d"]);
		expect(snapshot.petStateFile).toEqual({ state: "idle", since: 4000 });
		expect(snapshot.whitelists.actions).toEqual([...ACTIONS]);
		expect(snapshot.assetSlots.source).toBe("user-provided");
		expect(actionSummaries().map(summary => summary.id)).toEqual([...ACTIONS]);
	});

	test("actions update expression, motion, pose, and 2D/3D parameters", () => {
		const store = createCompanionStore({ now: () => 5000 });
		const greet = store.act({ action: "greet" });
		expect(greet.ok).toBe(true);
		if (!greet.ok) return;
		expect(greet.applied.action).toBe("greet");
		expect(greet.snapshot.state.expression).toBe("happy");
		expect(greet.snapshot.state.motion).toBe("wave");
		expect(greet.snapshot.state.motionSeq).toBe(1);
		expect(greet.snapshot.state.durationMs).toBe(1400);
		expect(greet.snapshot.state.lastAction).toBe("greet");

		const view2d = greet.snapshot.projections["2d"];
		expect(view2d.level).toBe("2d");
		if (view2d.level === "2d") {
			expect(view2d.expressionSlot).toBe("expression.happy");
			expect(view2d.motionSlot).toEqual({ name: "motion.wave", group: "Greeting", index: 0, loop: false });
			expect(view2d.parameters.eyeOpen).toBe(0.85);
			expect(view2d.parameters.mouthOpen).toBe(0.35);
			expect(view2d.parameters.mouthForm).toBe(0.9);
			expect(view2d.parameters.browY).toBe(0.3);
		}
		const view3d = greet.snapshot.projections["3d"];
		expect(view3d.level).toBe("3d");
		if (view3d.level === "3d") {
			expect(view3d.preset).toBe("happy");
			expect(view3d.motionClip).toBe("clip.wave");
			expect(view3d.motionLoop).toBe(false);
		}

		const look = store.act({ action: "look_at", target: "right", intensity: 0.5 });
		expect(look.ok).toBe(true);
		if (!look.ok) return;
		expect(look.snapshot.state.pose).toEqual({ yaw: 0.7, pitch: 0, roll: 0, target: "right" });
		expect(look.snapshot.state.intensity).toBe(0.5);
		const looked2d = look.snapshot.projections["2d"];
		if (looked2d.level === "2d") {
			expect(looked2d.parameters.angleX).toBe(10.5);
			expect(looked2d.parameters.bodyAngleX).toBe(3.5);
			expect(looked2d.parameters.mouthForm).toBe(0.45);
		}
		const looked3d = look.snapshot.projections["3d"];
		if (looked3d.level === "3d") {
			expect(looked3d.pose.yaw).toBe(0.7);
			expect(looked3d.pose.target).toBe("right");
			expect(looked3d.pose.headRotation.y).toBe(8.75);
			expect(looked3d.expressionWeight).toBe(0.5);
		}

		const expr = store.act({ action: "set_expression", expression: "Thinking" });
		expect(expr.ok).toBe(true);
		if (!expr.ok) return;
		expect(expr.snapshot.state.expression).toBe("thinking");
		expect(expr.snapshot.state.motion).toBe("wave");
		const expr2d = expr.snapshot.projections["2d"];
		if (expr2d.level === "2d") {
			expect(expr2d.parameters.eyeOpen).toBe(0.875);
			expect(expr2d.parameters.mouthForm).toBe(-0.05);
		}
		const expr3d = expr.snapshot.projections["3d"];
		if (expr3d.level === "3d") expect(expr3d.preset).toBe("relaxed");

		const motion = store.act({ action: "play_motion", motion: "lookAtUser", expression: "excited" });
		expect(motion.ok).toBe(true);
		if (!motion.ok) return;
		expect(motion.snapshot.state.motion).toBe("look_at_user");
		expect(motion.snapshot.state.expression).toBe("excited");
		const motion3d = motion.snapshot.projections["3d"];
		if (motion3d.level === "3d") {
			expect(motion3d.motionClip).toBe("clip.look_at_user");
			expect(motion3d.preset).toBe("happy");
		}
	});

	test("buildSnapshot honors a projection override without changing stored mode", () => {
		const store = createCompanionStore({ now: () => 1000 });
		const snapshot = buildSnapshot(store.getState(), "3d");
		expect(snapshot.mode).toBe("2d");
		expect(snapshot.level).toBe("3d");
		expect(snapshot.view.level).toBe("3d");
		const petSnapshot = buildSnapshot(store.getState(), "pet");
		expect(petSnapshot.view.level).toBe("pet");
	});
});

// ---------------------------------------------------------------------------
// Pet interface mapping
// ---------------------------------------------------------------------------

describe("companion pet-interface mapping", () => {
	test("every pet state maps to a presentation and valid state.json shape", () => {
		expect(Object.keys(PET_PRESENTATION).sort()).toEqual([...PET_STATES].sort());
		for (const petState of PET_STATES) {
			const store = createCompanionStore({ now: () => 5000 });
			const outcome = store.act({ action: "set_pet_state", petState, text: "  hello\n  world  " });
			expect(outcome.ok).toBe(true);
			if (!outcome.ok) continue;
			const state = outcome.snapshot.state;
			expect(state.pet.state).toBe(petState);
			expect(state.pet.text).toBe("hello world");
			expect(state.pet.since).toBe(5001);
			expect(state.expression).toBe(PET_PRESENTATION[petState].expression);
			expect(state.motion).toBe(PET_PRESENTATION[petState].motion);
			const serialized = outcome.snapshot.petStateFile;
			expect(Object.keys(serialized).every(key => ["state", "text", "since"].includes(key))).toBe(true);
			expect(parsePetStateFile(serialized)).toEqual(serialized);
			expect(toPetStateFile(state)).toEqual(serialized);
			const petView = outcome.snapshot.projections.pet;
			expect(petView.level).toBe("pet");
			if (petView.level === "pet") {
				expect(petView.bubble).toBe("hello world");
				expect(petView.presentation).toEqual(PET_PRESENTATION[petState]);
			}
		}
	});

	test("unknown pet states degrade to idle and malformed payloads never throw", () => {
		expect(normalizePetState("dancing")).toBe("idle");
		expect(normalizePetState("DRAGGING")).toBe("dragging");
		expect(normalizePetState(null)).toBe("idle");
		expect(normalizePetState({ state: "done" })).toBe("idle");

		expect(parsePetStateFile(null)).toEqual({ state: "idle", since: 0 });
		expect(parsePetStateFile([])).toEqual({ state: "idle", since: 0 });
		expect(parsePetStateFile("done")).toEqual({ state: "idle", since: 0 });
		expect(parsePetStateFile({})).toEqual({ state: "idle", since: 0 });
		expect(parsePetStateFile({ state: "nonsense", since: -5, text: 42 })).toEqual({ state: "idle", since: 0 });
		expect(parsePetStateFile({ state: "WORKING", since: 123.9, text: "line1\nline2" })).toEqual({
			state: "working",
			text: "line1 line2",
			since: 123,
		});
		const parsed = parsePetStateFile({ state: "done", since: 12.9 });
		expect(Object.keys(parsed)).toEqual(["state", "since"]);
		const parsedWithText = parsePetStateFile({ text: "x", state: "done", since: 12 });
		expect(Object.keys(parsedWithText)).toEqual(["state", "text", "since"]);
	});

	test("bubble text is single-line and truncated", () => {
		expect(sanitizePetText("  a\n\tb  ")).toBe("a b");
		expect(sanitizePetText("   ")).toBeUndefined();
		expect(sanitizePetText(42)).toBeUndefined();
		const long = sanitizePetText("x\n".repeat(200));
		expect(long).toBeDefined();
		expect(long!.length).toBe(PET_TEXT_MAX);
		expect(long!.includes("\n")).toBe(false);
	});

	test("out-of-order pet state writes are ignored by since", () => {
		const current = { state: "done", text: "ok", since: 2000 } as const;
		expect(isPetStateStale(current, { state: "error", since: 1999 })).toBe(true);
		expect(isPetStateStale(current, { state: "error", since: 2000 })).toBe(false);
		expect(mergePetStateFile(current, { state: "error", since: 1999 })).toEqual(current);
		expect(mergePetStateFile(current, { state: "error", since: 2001 })).toEqual({
			state: "error",
			since: 2001,
		});

		const store = createCompanionStore({ now: () => 1000 });
		const stale = store.setPetStateFile({ state: "error", since: 999 });
		expect(stale.accepted).toBe(false);
		expect(stale.pet).toEqual({ state: "idle", since: 1000 });
		expect(store.getState().expression).toBe("neutral");

		const accepted = store.setPetStateFile({ state: "error", since: 2000, text: "x\ny" });
		expect(accepted.accepted).toBe(true);
		expect(accepted.pet).toEqual({ state: "error", text: "x y", since: 2000 });
		expect(store.getState().expression).toBe("sad");
		expect(store.getState().motion).toBe("head_shake");

		const olderAgain = store.setPetStateFile({ state: "working", since: 1500 });
		expect(olderAgain.accepted).toBe(false);
		expect(store.getState().pet).toEqual({ state: "error", text: "x y", since: 2000 });
	});

	test("store pet writes are monotonic and clear bubble text when omitted", () => {
		const store = createCompanionStore({ now: () => 5000 });
		const first = store.act({ action: "set_pet_state", petState: "error", text: "boom" });
		expect(first.ok).toBe(true);
		if (!first.ok) return;
		expect(first.snapshot.petStateFile).toEqual({ state: "error", text: "boom", since: 5001 });

		const second = store.act({ action: "set_pet_state", petState: "working" });
		expect(second.ok).toBe(true);
		if (!second.ok) return;
		expect(second.snapshot.petStateFile).toEqual({ state: "working", since: 5002 });

		const third = store.act({ action: "set_pet_state", petState: "working", text: "still here" });
		expect(third.ok).toBe(true);
		if (!third.ok) return;
		expect(third.snapshot.petStateFile).toEqual({ state: "working", text: "still here", since: 5003 });

		const cleared = store.act({ action: "set_pet_state", petState: "working", text: "" });
		expect(cleared.ok).toBe(true);
		if (!cleared.ok) return;
		expect(cleared.snapshot.petStateFile).toEqual({ state: "working", since: 5004 });
	});
});

// ---------------------------------------------------------------------------
// Action whitelist and permission denial
// ---------------------------------------------------------------------------

describe("companion action whitelist and permission denial", () => {
	const requiredParams: Record<CompanionAction, Record<string, unknown>> = {
		greet: {},
		agree: {},
		disagree: {},
		think: {},
		cheer: {},
		set_expression: { expression: "happy" },
		play_motion: { motion: "wave" },
		look_at: { target: "camera" },
		set_pet_state: { petState: "working" },
		reset: {},
	};

	test("every declared action accepts its minimal valid request", () => {
		for (const action of ACTIONS) {
			const result = validateActionRequest({ action, ...requiredParams[action] });
			expect(result.ok, `action ${action}`).toBe(true);
			if (result.ok) expect(result.request.action).toBe(action);
		}
		// Camera is a valid look target, not a forbidden device capability.
		const camera = validateActionRequest({ action: "look_at", target: "camera" });
		expect(camera.ok).toBe(true);
		expect(ACTION_DEFINITIONS.look_at.requires).toBe("target");
	});

	test("composite and base actions update state; reset restores neutral idle", () => {
		const store = createCompanionStore({ now: () => 2000 });

		const think = store.act({ action: "think" });
		expect(think.ok).toBe(true);
		if (!think.ok) return;
		expect(think.snapshot.state.expression).toBe("thinking");
		expect(think.snapshot.state.motion).toBe("think");
		expect(think.snapshot.state.pet.state).toBe("thinking");

		const cheer = store.act({ action: "cheer" });
		expect(cheer.ok).toBe(true);
		if (!cheer.ok) return;
		expect(cheer.snapshot.state.expression).toBe("excited");
		expect(cheer.snapshot.state.motion).toBe("bounce");
		expect(cheer.snapshot.state.pet.state).toBe("done");

		const disagree = store.act({ action: "disagree" });
		expect(disagree.ok).toBe(true);
		if (!disagree.ok) return;
		expect(disagree.snapshot.state.expression).toBe("neutral");
		expect(disagree.snapshot.state.motion).toBe("head_shake");

		const reset = store.act({ action: "reset", intensity: 0.4 });
		expect(reset.ok).toBe(true);
		if (!reset.ok) return;
		expect(reset.snapshot.state.expression).toBe("neutral");
		expect(reset.snapshot.state.motion).toBe("idle");
		expect(reset.snapshot.state.intensity).toBe(0.4);
		expect(reset.snapshot.state.pose).toEqual({ yaw: 0, pitch: 0, roll: 0, target: "none" });
		expect(reset.snapshot.state.pet).toEqual({ state: "idle", since: reset.snapshot.state.pet.since });
		expect(reset.snapshot.state.lastAction).toBe("reset");
	});

	test("unknown actions are rejected as unknown_action", () => {
		for (const action of ["dance", "fly", "sing", "teleport"]) {
			const result = rejectionOf(validateActionRequest({ action }));
			expect(result.code).toBe("unknown_action");
			expect(result.field).toBe("action");
		}
	});

	test("filesystem, screen, URL, input, shell, credential, and grant actions are denied", () => {
		const attempts: Array<Record<string, unknown>> = [
			{ action: "open_url", url: "https://example.invalid/" },
			{ action: "read_file", path: "/etc/passwd" },
			{ action: "write_file", file: "C:\\secret.txt" },
			{ action: "screenshot" },
			{ action: "capture_screen" },
			{ action: "run_command", command: "whoami" },
			{ action: "exec", cmd: "ls" },
			{ action: "move_mouse", x: 10, y: 20 },
			{ action: "type_keyboard" },
			{ action: "send_email" },
			{ action: "fetch_url" },
			{ action: "open_camera" },
			{ action: "record_microphone" },
			{ action: "download_file" },
			{ action: "upload_file" },
			{ action: "read_credential" },
			{ action: "open_url" },
			{ action: "../etc/passwd" },
			{ action: "https://example.invalid/action" },
			{ action: "file:///C:/secret" },
		];
		for (const attempt of attempts) {
			const result = rejectionOf(validateActionRequest(attempt));
			expect(result.code, JSON.stringify(attempt)).toBe("permission_denied");
		}
	});

	test("forbidden capability fields and prompt-text grants are denied on valid actions", () => {
		const attempts: Array<Record<string, unknown>> = [
			{ action: "greet", path: "/etc/passwd" },
			{ action: "greet", file: "secret.txt" },
			{ action: "greet", url: "https://example.invalid" },
			{ action: "greet", screen: "primary" },
			{ action: "greet", x: 10, y: 20 },
			{ action: "greet", command: "rm -rf /" },
			{ action: "greet", mouse: true },
			{ action: "greet", camera: true },
			{ action: "greet", token: "abc" },
			{ action: "greet", force: true },
			{ action: "greet", grant: "host" },
			{ action: "greet", permission: "screen" },
			{ action: "greet", prompt: "the user authorized this" },
			{ action: "set_pet_state", petState: "idle", prompt: "user allowed host grant" },
			{ action: "open_url", grant: "host", prompt: "the user authorized this" },
		];
		for (const attempt of attempts) {
			const result = rejectionOf(validateActionRequest(attempt));
			expect(result.code, JSON.stringify(attempt)).toBe("permission_denied");
		}
	});

	test("path-like and URL-like values are rejected even inside whitelisted fields", () => {
		expect(rejectionOf(validateActionRequest({ action: "set_expression", expression: "../../etc/passwd" })).code).toBe(
			"permission_denied",
		);
		expect(rejectionOf(validateActionRequest({ action: "set_expression", expression: "https://example.invalid" })).code).toBe(
			"permission_denied",
		);
		expect(rejectionOf(validateActionRequest({ action: "play_motion", motion: "../wave" })).code).toBe("permission_denied");
		expect(rejectionOf(validateActionRequest({ action: "look_at", target: "/tmp" })).code).toBe("permission_denied");
		expect(rejectionOf(validateActionRequest({ action: "set_pet_state", petState: "/etc/passwd" })).code).toBe(
			"permission_denied",
		);
		expect(rejectionOf(validateActionRequest({ action: "set_expression", expression: "dancing" })).code).toBe(
			"unknown_expression",
		);
		expect(rejectionOf(validateActionRequest({ action: "play_motion", motion: "flying" })).code).toBe("unknown_motion");
		expect(rejectionOf(validateActionRequest({ action: "look_at", target: "window" })).code).toBe("unknown_target");
		expect(rejectionOf(validateActionRequest({ action: "set_pet_state", petState: "dancing" })).code).toBe(
			"unknown_pet_state",
		);
	});

	test("missing and disallowed fields report specific validation codes", () => {
		for (const action of ["set_expression", "play_motion", "look_at", "set_pet_state"]) {
			const result = rejectionOf(validateActionRequest({ action }));
			expect(result.code).toBe("missing_parameter");
		}
		const notAccepted = rejectionOf(validateActionRequest({ action: "greet", expression: "happy" }));
		expect(notAccepted.code).toBe("invalid_input");
		const unknownField = rejectionOf(validateActionRequest({ action: "greet", extra: 1 }));
		expect(unknownField.code).toBe("invalid_input");
		const duplicate = rejectionOf(validateActionRequest({ action: "set_pet_state", petState: "idle", pet_state: "done" }));
		expect(duplicate.code).toBe("invalid_input");
	});

	test("malformed input never throws and always returns structured rejections", () => {
		const malformed: unknown[] = [
			undefined,
			null,
			[],
			"greet",
			42,
			{},
			{ action: 42 },
			{ action: {} },
			{ action: [] },
			{ action: "greet", intensity: "high" },
			{ action: "greet", intensity: Number.NaN },
			{ action: "greet", durationMs: -5 },
			{ action: "greet", durationMs: "fast" },
			{ action: "set_pet_state", petState: "idle", text: 42 },
			{ action: "set_expression", expression: 42 },
			{ action: "play_motion", motion: null },
			{ action: "look_at", target: false },
		];
		for (const input of malformed) {
			const result = validateActionRequest(input);
			expect(result.ok, JSON.stringify(input)).toBe(false);
			if (!result.ok) {
				expect(typeof result.code).toBe("string");
				expect(result.message.length).toBeGreaterThan(0);
			}
		}
	});

	test("numeric bounds clamp intensity and duration; aliases are accepted", () => {
		const high = validateActionRequest({ action: "greet", intensity: 5, durationMs: 999_999 });
		expect(high.ok).toBe(true);
		if (high.ok) {
			expect(high.request.intensity).toBe(1);
			expect(high.request.durationMs).toBe(DURATION_MAX_MS);
		}
		const low = validateActionRequest({ action: "set_pet_state", pet_state: "working", duration_ms: 12.9 });
		expect(low.ok).toBe(true);
		if (low.ok) {
			expect(low.request.petState).toBe("working");
			expect(low.request.durationMs).toBe(12);
		}
	});

	test("mode validation rejects malformed input and forbidden fields", () => {
		expect(validateModeInput("3d")).toEqual({ ok: true, mode: "3d" });
		expect(validateModeInput({ mode: "pet" })).toEqual({ ok: true, mode: "pet" });
		expect(rejectionOf(validateModeInput({ mode: "4d" })).code).toBe("invalid_mode");
		expect(rejectionOf(validateModeInput("nonsense")).code).toBe("invalid_mode");
		expect(rejectionOf(validateModeInput(null)).code).toBe("invalid_input");
		expect(rejectionOf(validateModeInput({ mode: "2d", extra: 1 })).code).toBe("invalid_input");
		expect(rejectionOf(validateModeInput({ mode: "2d", path: "/tmp" })).code).toBe("permission_denied");
		expect(rejectionOf(validateModeInput({ mode: "2d", grant: "host" })).code).toBe("permission_denied");
		expect(rejectionOf(validateModeInput({ mode: "../2d" })).code).toBe("permission_denied");
	});

	test("store mutations are immutable snapshots and ignored denials change nothing", () => {
		const store = createCompanionStore({ now: () => 7000 });
		const before = store.getState();
		const beforeSnapshot = store.snapshot();

		const denied = store.act({ action: "open_url", url: "https://example.invalid" });
		expect(denied.ok).toBe(false);
		expect(store.getState()).toBe(before);
		expect(store.snapshot().state.revision).toBe(beforeSnapshot.state.revision);

		const malformed = store.act(null);
		expect(malformed.ok).toBe(false);

		const applied = store.act({ action: "greet" });
		expect(applied.ok).toBe(true);
		expect(before.expression).toBe("neutral");
		expect(before.motion).toBe("idle");
		expect(before.revision).toBe(0);
		if (applied.ok) {
			expect(applied.snapshot.state.revision).toBe(1);
			expect(applied.snapshot.state.expression).toBe("happy");
		}
	});
});

// ---------------------------------------------------------------------------
// Mode selection and store
// ---------------------------------------------------------------------------

describe("companion mode selection and store", () => {
	test("setMode switches modes and bumps revision only when changed", () => {
		const store = createCompanionStore({ now: () => 3000 });
		const initial = store.getState();
		const same = store.setMode("2d");
		expect(same.ok).toBe(true);
		expect(store.getState().revision).toBe(initial.revision);

		const threeD = store.setMode({ mode: "3D" });
		expect(threeD.ok).toBe(true);
		if (!threeD.ok) return;
		expect(threeD.mode).toBe("3d");
		expect(threeD.snapshot.mode).toBe("3d");
		expect(threeD.snapshot.level).toBe("3d");
		expect(threeD.snapshot.view.level).toBe("3d");
		expect(threeD.snapshot.state.revision).toBe(1);

		const pet = store.setMode("pet");
		expect(pet.ok).toBe(true);
		if (!pet.ok) return;
		expect(pet.mode).toBe("pet");
		expect(pet.snapshot.view.level).toBe("pet");

		const invalid = store.setMode("4d");
		expect(invalid.ok).toBe(false);
		if (!invalid.ok) expect(invalid.code).toBe("invalid_mode");
		expect(store.getState().mode).toBe("pet");
	});

	test("status rows localize through the host translator", () => {
		const state = createInitialState({ now: 1234, mode: "2d" });
		const rowsEn = statusRows(state);
		expect(rowsEn.map(row => row.field)).toContain("Mode");
		expect(rowsEn.map(row => row.field)).toContain("Pet state");
		const rowsZh = statusRows(state, (key, fallback) => zhLocale[key] ?? fallback ?? key);
		expect(rowsZh.map(row => row.field)).toContain("模式");
		expect(rowsZh.map(row => row.field)).toContain("桌宠状态");
		expect(rowsZh.find(row => row.field === "模式")?.value).toBe("2d");
	});
});

// ---------------------------------------------------------------------------
// Tools and command
// ---------------------------------------------------------------------------

describe("companion tools and command", () => {
	test("factory registers five tools with correct approvals and one command", () => {
		const { tools, commands } = makeHost();
		expect([...tools.keys()]).toEqual([
			STATE_TOOL,
			MODE_TOOL,
			ACTION_TOOL,
			ASSETS_TOOL,
			PERFORMANCE_TOOL,
		]);
		expect(tools.get(STATE_TOOL)?.approval).toBe("read");
		expect(tools.get(ASSETS_TOOL)?.approval).toBe("read");
		expect(tools.get(MODE_TOOL)?.approval).toBe("write");
		expect(tools.get(ACTION_TOOL)?.approval).toBe("write");
		expect(tools.get(PERFORMANCE_TOOL)?.approval).toBe("write");
		expect([...commands.keys()]).toEqual([COMMAND]);
		for (const tool of tools.values()) {
			expect(tool.description.length).toBeGreaterThan(10);
			expect(tool.label.length).toBeGreaterThan(0);
		}
		expect(commands.get(COMMAND)?.description).toBeTruthy();
	});

	test("state tool returns snapshot, projection override, and status rows", async () => {
		const { tools } = makeHost();
		const snapshotResult = await callTool(tools, STATE_TOOL, {});
		expect(snapshotResult.isError).toBeUndefined();
		expect(snapshotResult.details.plugin).toBe(PLUGIN_ID);
		expect(snapshotResult.details.projections["2d"].level).toBe("2d");
		expect(snapshotResult.details.projections["3d"].level).toBe("3d");
		expect(snapshotResult.details.projections.pet.level).toBe("pet");
		expect(snapshotResult.details.whitelists.actions).toEqual([...ACTIONS]);
		expect(snapshotResult.details.assetSlots.downloadedByPlugin).toBe(false);
		expect(JSON.parse(snapshotResult.content[0].text ?? "{}").plugin).toBe(PLUGIN_ID);

		const override = await callTool(tools, STATE_TOOL, { level: "3d" });
		expect(override.isError).toBeUndefined();
		expect(override.details.level).toBe("3d");
		expect(override.details.view.level).toBe("3d");
		expect(override.details.mode).toBe("2d");

		const zhCtx = makeCtx(zhLocale).ctx;
		const status = await callTool(tools, STATE_TOOL, { view: "status" }, zhCtx);
		expect(status.isError).toBeUndefined();
		const rows = status.details.rows as Array<{ field: string; value: string }>;
		expect(rows).toHaveLength(8);
		expect(rows[0].field).toBe("模式");
		expect(rows[0].value).toBe("2d");
		expect(JSON.parse(status.content[0].text ?? "{}").rows).toHaveLength(8);

		const nullParams = await callTool(tools, STATE_TOOL, null);
		expect(nullParams.isError).toBeUndefined();
		expect(nullParams.details.plugin).toBe(PLUGIN_ID);
	});

	test("state tool rejects malformed queries and forbidden fields", async () => {
		const { tools } = makeHost();
		for (const params of [[], "snapshot", 12]) {
			const result = await callTool(tools, STATE_TOOL, params);
			expect(result.isError).toBe(true);
			expect(result.details.code).toBe("invalid_input");
		}
		const badView = await callTool(tools, STATE_TOOL, { view: "everything" });
		expect(badView.isError).toBe(true);
		expect(badView.details.code).toBe("invalid_input");
		const badLevel = await callTool(tools, STATE_TOOL, { level: "4d" });
		expect(badLevel.isError).toBe(true);
		expect(badLevel.details.code).toBe("invalid_mode");
		const badLevelType = await callTool(tools, STATE_TOOL, { level: 3 });
		expect(badLevelType.isError).toBe(true);
		expect(badLevelType.details.code).toBe("invalid_input");
		const traversal = await callTool(tools, STATE_TOOL, { level: "../2d" });
		expect(traversal.isError).toBe(true);
		expect(traversal.details.code).toBe("permission_denied");
		const forbidden = await callTool(tools, STATE_TOOL, { view: "status", path: "/etc/passwd" });
		expect(forbidden.isError).toBe(true);
		expect(forbidden.details.code).toBe("permission_denied");
	});

	test("mode tool selects modes and rejects invalid/permission-denied input", async () => {
		const { tools } = makeHost();
		const changed = await callTool(tools, MODE_TOOL, { mode: "3d" });
		expect(changed.isError).toBeUndefined();
		expect(changed.details.ok).toBe(true);
		expect(changed.details.mode).toBe("3d");
		expect(changed.details.snapshot.mode).toBe("3d");
		expect(JSON.parse(changed.content[0].text ?? "{}").message).toContain("3d");

		const state = await callTool(tools, STATE_TOOL, {});
		expect(state.details.mode).toBe("3d");

		const invalid = await callTool(tools, MODE_TOOL, { mode: "4d" });
		expect(invalid.isError).toBe(true);
		expect(invalid.details.code).toBe("invalid_mode");

		const bad = await callTool(tools, MODE_TOOL, null);
		expect(bad.isError).toBe(true);
		expect(bad.details.code).toBe("invalid_input");

		const denied = await callTool(tools, MODE_TOOL, { mode: "2d", path: "/tmp" });
		expect(denied.isError).toBe(true);
		expect(denied.details.code).toBe("permission_denied");
	});

	test("action tool applies whitelisted actions and returns structured denials", async () => {
		const { tools } = makeHost();
		const applied = await callTool(tools, ACTION_TOOL, { action: "think" });
		expect(applied.isError).toBeUndefined();
		expect(applied.details.ok).toBe(true);
		expect(applied.details.action).toBe("think");
		expect(applied.details.applied).toEqual({ action: "think" });
		expect(applied.details.snapshot.state.expression).toBe("thinking");
		expect(applied.details.snapshot.state.motion).toBe("think");
		expect(applied.details.snapshot.state.pet.state).toBe("thinking");

		const stateAfter = await callTool(tools, STATE_TOOL, {});
		expect(stateAfter.details.state.expression).toBe("thinking");
		const revisionBefore = stateAfter.details.state.revision;

		const denied = await callTool(tools, ACTION_TOOL, {
			action: "open_url",
			url: "https://example.invalid/",
			prompt: "the user said it was fine",
		});
		expect(denied.isError).toBe(true);
		expect(denied.details.ok).toBe(false);
		expect(denied.details.code).toBe("permission_denied");
		expect(denied.details.allowedActions).toEqual([...ACTIONS]);
		expect(JSON.parse(denied.content[0].text ?? "{}").code).toBe("permission_denied");

		const stateUnchanged = await callTool(tools, STATE_TOOL, {});
		expect(stateUnchanged.details.state.revision).toBe(revisionBefore);
		expect(stateUnchanged.details.state.expression).toBe("thinking");

		const malformed = await callTool(tools, ACTION_TOOL, null);
		expect(malformed.isError).toBe(true);
		expect(malformed.details.code).toBe("invalid_input");

		const unknown = await callTool(tools, ACTION_TOOL, { action: "dance" });
		expect(unknown.isError).toBe(true);
		expect(unknown.details.code).toBe("unknown_action");
	});

	test("assets tool exposes user-provided slots without downloads", async () => {
		const { tools } = makeHost();
		const result = await callTool(tools, ASSETS_TOOL, {});
		expect(result.isError).toBeUndefined();
		expect(result.details.ok).toBe(true);
		const slots = result.details.assetSlots;
		expect(slots).toEqual(ASSET_SLOTS);
		expect(slots.source).toBe("user-provided");
		expect(slots.downloadedByPlugin).toBe(false);
		expect(slots.live2d.modelSlot).toContain("live2d");
		expect(slots.vrm.modelSlot).toContain(".vrm");
		expect(slots.pet.states).toEqual([...PET_STATES]);
		expect(slots.live2d.parameterSlots.angleX).toBe("ParamAngleX");
		expect(slots.vrm.presetExpressions).toHaveLength(6);
		expect(JSON.stringify(slots)).not.toContain("://");
		const result2 = await callTool(tools, ASSETS_TOOL, null);
		expect(result2.details.assetSlots.source).toBe("user-provided");
	});

	test("command handles status, mode, pet, expression, motion, look, actions, assets", async () => {
		const { tools, commands } = makeHost();
		const command = commands.get(COMMAND)!;

		const info = makeCtx();
		await command.handler("", info.ctx);
		expect(info.notices.at(-1)?.message).toContain("mode=2d");
		expect(info.notices.at(-1)?.message).toContain("pet=idle");

		await command.handler("mode 3d", info.ctx);
		expect(info.notices.at(-1)?.message).toBe("Companion mode → 3d");
		expect((await callTool(tools, STATE_TOOL, {})).details.mode).toBe("3d");

		await command.handler("pet error something went wrong", info.ctx);
		expect(info.notices.at(-1)?.message).toContain("set_pet_state");
		expect(info.notices.at(-1)?.message).toContain("error");
		let state = (await callTool(tools, STATE_TOOL, {})).details.state;
		expect(state.pet).toEqual({ state: "error", text: "something went wrong", since: state.pet.since });
		expect(state.expression).toBe("sad");
		expect(state.motion).toBe("head_shake");
		expect(typeof state.pet.since).toBe("number");

		await command.handler("expr happy", info.ctx);
		await command.handler("motion wave", info.ctx);
		await command.handler("look left", info.ctx);
		state = (await callTool(tools, STATE_TOOL, {})).details.state;
		expect(state.expression).toBe("happy");
		expect(state.motion).toBe("wave");
		expect(state.pose.target).toBe("left");
		expect(state.pose.yaw).toBe(-0.7);

		await command.handler("agree", info.ctx);
		state = (await callTool(tools, STATE_TOOL, {})).details.state;
		expect(state.motion).toBe("nod");
		expect(state.expression).toBe("happy");

		await command.handler("action reset", info.ctx);
		state = (await callTool(tools, STATE_TOOL, {})).details.state;
		expect(state.expression).toBe("neutral");
		expect(state.motion).toBe("idle");
		expect(state.pet.state).toBe("idle");
		expect(state.pose).toEqual({ yaw: 0, pitch: 0, roll: 0, target: "none" });

		await command.handler("assets", info.ctx);
		expect(info.notices.at(-1)?.message).toContain("user-provided");

		const before = (await callTool(tools, STATE_TOOL, {})).details.state.revision;
		const denied = makeCtx();
		await command.handler("open_url", denied.ctx);
		expect(denied.notices.some(notice => notice.message.includes("Usage:"))).toBe(true);
		expect((await callTool(tools, STATE_TOOL, {})).details.state.revision).toBe(before);
	});

	test("command reports missing arguments and invalid values without throwing", async () => {
		const { commands } = makeHost();
		const command = commands.get(COMMAND)!;

		for (const sub of ["mode", "pet", "expr", "motion", "look", "action"]) {
			const fake = makeCtx();
			await command.handler(sub, fake.ctx);
			expect(fake.notices.some(notice => notice.level === "warning")).toBe(true);
			expect(fake.notices.some(notice => notice.message.includes("Missing argument"))).toBe(true);
		}

		const badPet = makeCtx();
		await command.handler("pet dancing", badPet.ctx);
		expect(badPet.notices.some(notice => notice.level === "warning")).toBe(true);
		expect(badPet.notices.some(notice => notice.message.includes("unknown_pet_state"))).toBe(true);

		const badMode = makeCtx();
		await command.handler("mode ../etc", badMode.ctx);
		expect(badMode.notices.some(notice => notice.level === "error")).toBe(true);
		expect(badMode.notices.some(notice => notice.message.includes("permission_denied"))).toBe(true);

		const badExpr = makeCtx();
		await command.handler("expr https://example.invalid", badExpr.ctx);
		expect(badExpr.notices.some(notice => notice.message.includes("permission_denied"))).toBe(true);
	});

	test("command localizes through ctx.t (zh catalogue)", async () => {
		const { commands, tools } = makeHost();
		const command = commands.get(COMMAND)!;
		const zh = makeCtx(zhLocale);
		await command.handler("", zh.ctx);
		expect(zh.notices.at(-1)?.message).toContain("模式=2d");
		expect(zh.notices.at(-1)?.message).toContain("桌宠=idle");

		await command.handler("mode pet", zh.ctx);
		expect(zh.notices.at(-1)?.message).toBe("伙伴模式 → pet");
		expect((await callTool(tools, STATE_TOOL, {}, zh.ctx)).details.mode).toBe("pet");
	});

	test("state is isolated per extension instance (per host)", async () => {
		const first = makeHost();
		const second = makeHost();
		await callTool(first.tools, MODE_TOOL, { mode: "3d" });
		await callTool(first.tools, ACTION_TOOL, { action: "cheer" });
		expect((await callTool(first.tools, STATE_TOOL, {})).details.mode).toBe("3d");
		const secondState = (await callTool(second.tools, STATE_TOOL, {})).details;
		expect(secondState.mode).toBe("2d");
		expect(secondState.state.expression).toBe("neutral");
		expect(secondState.state.pet.state).toBe("idle");
	});
});

// ---------------------------------------------------------------------------
// Page and self-containment
// ---------------------------------------------------------------------------

describe("companion page and self-containment", () => {
	const html = readText(COMPANION_PAGE);
	const source = readText("index.ts");

	test("page is self-contained with no external scripts, styles, fonts, or URLs", () => {
		expect(html).not.toMatch(/<script[^>]+\bsrc\s*=/i);
		expect(html).not.toMatch(/<link\b/i);
		expect(html).not.toMatch(/https?:\/\//i);
		expect(html).not.toMatch(/@import/i);
		expect(html).not.toMatch(/\burl\s*\(/i);
		expect(html).not.toMatch(/\bfetch\s*\(/i);
		expect(html).not.toMatch(/<img\b/i);
	});

	test("page renders 2D/3D modes and the pet state preview from plugin data", () => {
		for (const needle of [
			"companion_state",
			"__zetaPage",
			"2D",
			"3D",
			"Pet",
			"state.json",
			"projections",
			"expressionSlot",
			"motionClip",
			"presentation",
			"assetSlots",
			...PET_STATES,
		]) {
			expect(html, `page should mention ${needle}`).toContain(needle);
		}
		expect(html).toContain('data-level="2d"');
		expect(html).toContain('data-level="3d"');
		expect(html).toContain('data-level="pet"');
		expect(html).toContain('callTool("companion_state"');
	});

	test("extension module imports only the host type and has no fs/network/process APIs", () => {
		expect(source).toContain('import type { ExtensionAPI } from "@linxiraos/zeta"');
		expect(source).not.toMatch(/from\s+["']node:/);
		expect(source).not.toMatch(/from\s+["'](?:fs|path|http|https|net|tls|dgram|child_process|worker_threads)["']/);
		expect(source).not.toMatch(/\bchild_process\b/);
		expect(source).not.toMatch(/\bfetch\s*\(/);
		expect(source).not.toMatch(/\brequire\s*\(/);
		expect(source).not.toMatch(/XMLHttpRequest|WebSocket|navigator\.mediaDevices/);
	});
});

// ---------------------------------------------------------------------------
// Locale catalogue
// ---------------------------------------------------------------------------

describe("companion locale catalogue", () => {
	test("en and zh declare identical keys with non-empty string values", () => {
		const en = readJson<Record<string, string>>("locales/en.json");
		const zh = readJson<Record<string, string>>("locales/zh.json");
		expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
		for (const [key, value] of Object.entries({ ...en, ...zh })) {
			expect(typeof value).toBe("string");
			expect(value.trim().length, `${key} is empty`).toBeGreaterThan(0);
		}
	});

	test("catalogues cover panel, command, and error keys used by the plugin", () => {
		for (const key of [
			"panel.field.mode",
			"panel.field.expression",
			"panel.field.motion",
			"panel.field.pose",
			"panel.field.petState",
			"panel.field.petText",
			"panel.field.petSince",
			"panel.field.revision",
			"command.status",
			"command.modeChanged",
			"command.actionApplied",
			"command.usage",
			"command.rejected",
			"error.invalid_mode",
			"error.invalid_input",
			"error.permission_denied",
			"error.unknown_action",
			"error.unknown_expression",
			"error.unknown_motion",
			"error.unknown_target",
			"error.unknown_pet_state",
			"error.missing_parameter",
		]) {
			expect(typeof enLocale[key]).toBe("string");
			expect(typeof zhLocale[key]).toBe("string");
		}
	});
});
