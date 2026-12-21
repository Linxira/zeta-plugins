import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import visionMultimodalPlugin, { createHostAdapter, statusFields } from "../index.ts";
import {
	COMMAND_STATUS,
	DEFAULT_LIMITS,
	DEFAULT_PROMPT,
	SUPPORTED_IMAGE_MIMES,
	TOOL_ANALYZE,
	TOOL_STATUS,
	analyzeVisionRequest,
	getVisionStatus,
	modelSupportsImages,
	planVisionRoute,
	normalizeCapabilities,
	toModelCapability,
	validateImageAttachment,
	type HostVisionCapabilities,
	type VisionAnalysisRequest,
	type VisionAnalysisResponse,
	type VisionAnalysisResult,
	type VisionHostAdapter,
	type VisionStatus,
} from "../router.ts";

const ROOT = path.resolve(import.meta.dir, "..");

interface RegisteredTool {
	name: string;
	label: string;
	description: string;
	approval: string;
	parameters: unknown;
	execute: (
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: unknown,
	) => Promise<{
		content: Array<{ type: string; text: string }>;
		details: Record<string, unknown>;
	}>;
}

interface RegisteredCommand {
	description: string;
	handler: (args: string[], ctx: unknown) => Promise<void>;
}

interface PanelDecl {
	id: string;
	title: string;
	kind: string;
	source?: { tool: string; args?: Record<string, unknown> };
	entry?: string;
}

interface FakeHost {
	api: Parameters<typeof visionMultimodalPlugin>[0];
	tools: Map<string, RegisteredTool>;
	commands: Map<string, RegisteredCommand>;
}

function readJson<T>(relative: string): T {
	return JSON.parse(fs.readFileSync(path.join(ROOT, relative), "utf8")) as T;
}

function bytesToBase64(bytes: readonly number[]): string {
	return btoa(String.fromCharCode(...bytes));
}

function pngBytes(width: number, height: number): number[] {
	const bytes = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52];
	for (const value of [width, height]) {
		bytes.push((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
	}
	return bytes;
}

const VALID_PNG = bytesToBase64(pngBytes(16, 16));
const VALID_GIF = bytesToBase64([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x10, 0x00, 0x20, 0x00]);
const VALID_JPEG = bytesToBase64([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const VALID_WEBP = bytesToBase64([
	0x52, 0x49, 0x46, 0x46, 0x1a, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x58,
	0x0a, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x0f, 0x00, 0x00,
]);

const VISION_MODEL = {
	provider: "host",
	id: "vision-1",
	input: ["text", "image"],
	contextWindow: 16384,
	maxTokens: 2048,
};

const TEXT_MODEL = {
	provider: "host",
	id: "text-1",
	input: ["text"],
	contextWindow: 8192,
	maxTokens: 1024,
};

const translateFallback = (key: string, fallback?: string): string => fallback ?? key;

function fakeHost(): FakeHost {
	const tools = new Map<string, RegisteredTool>();
	const commands = new Map<string, RegisteredCommand>();
	const schema =
		(type: string) =>
		(options?: Record<string, unknown>) => ({
			type,
			...(options ?? {}),
		});
	const Type = {
		Object: (properties: Record<string, unknown>) => ({ type: "object", properties }),
		String: schema("string"),
		Number: schema("number"),
		Boolean: schema("boolean"),
		Optional: (value: unknown) => value,
	};
	const api = {
		typebox: { Type },
		registerTool: (tool: RegisteredTool) => {
			tools.set(tool.name, tool);
		},
		registerCommand: (name: string, command: RegisteredCommand) => {
			commands.set(name, command);
		},
	};
	return { api: api as Parameters<typeof visionMultimodalPlugin>[0], tools, commands };
}

function makeAdapter(options: {
	capabilities:
		| HostVisionCapabilities
		| (() => HostVisionCapabilities | Promise<HostVisionCapabilities>);
	onAnalyze?: (request: VisionAnalysisRequest) => VisionAnalysisResponse | Promise<VisionAnalysisResponse>;
}): {
	adapter: VisionHostAdapter;
	requests: VisionAnalysisRequest[];
	capabilityCalls: () => number;
} {
	const requests: VisionAnalysisRequest[] = [];
	let capabilityCalls = 0;
	const adapter: VisionHostAdapter = {
		async capabilities() {
			capabilityCalls += 1;
			return typeof options.capabilities === "function"
				? await options.capabilities()
				: options.capabilities;
		},
		async analyze(request) {
			requests.push(request);
			if (options.onAnalyze) return await options.onAnalyze(request);
			return { text: "A default description." };
		},
	};
	return { adapter, requests, capabilityCalls: () => capabilityCalls };
}

const DIRECT_CAPABILITIES: HostVisionCapabilities = {
	activeModel: {
		provider: "host",
		id: "vision-1",
		supportsImages: true,
		contextWindow: 16384,
		maxOutputTokens: 2048,
	},
	visionCandidates: [],
	directAvailable: true,
	fallbackAvailable: false,
};

const FALLBACK_CAPABILITIES: HostVisionCapabilities = {
	activeModel: {
		provider: "host",
		id: "text-1",
		supportsImages: false,
		contextWindow: 8192,
	},
	visionCandidates: [
		{ provider: "vision", id: "desc-1", supportsImages: true, contextWindow: 8192 },
	],
	directAvailable: false,
	fallbackAvailable: true,
};

describe("vision-multimodal manifests and locales", () => {
	const pkg = readJson<{
		name?: string;
		version?: string;
		type?: string;
		zeta?: { version?: string; extensions?: string[]; locales?: Record<string, string> };
	}>("package.json");
	const manifest = readJson<{
		id?: string;
		category?: string;
		official?: boolean;
		ui?: { panels?: PanelDecl[] };
	}>("plugin.json");
	const panels = manifest.ui?.panels ?? [];

	test("package manifest matches the official plugin contract", () => {
		expect(pkg.name).toBe("@linxiraos/zeta-plugin-vision-multimodal");
		expect(pkg.version).toBe("0.0.1");
		expect(pkg.type).toBe("module");
		expect(pkg.zeta?.extensions).toEqual(["./index.ts"]);
		expect(pkg.zeta?.locales).toEqual({ en: "locales/en.json", zh: "locales/zh.json" });
		for (const file of pkg.zeta?.extensions ?? []) {
			expect(fs.existsSync(path.join(ROOT, file))).toBe(true);
		}
		for (const file of Object.values(pkg.zeta?.locales ?? {})) {
			expect(fs.existsSync(path.join(ROOT, file))).toBe(true);
		}
	});

	test("plugin.json is official, multimodal, and exposes only a status form panel", () => {
		expect(manifest.id).toBe("vision-multimodal");
		expect(manifest.category).toBe("multimodal");
		expect(manifest.official).toBe(true);
		expect(panels).toHaveLength(1);
		const panel = panels[0]!;
		expect(panel.id).toBe("status");
		expect(panel.kind).toBe("form");
		expect(panel.source?.tool).toBe(TOOL_STATUS);
		expect(panel.source?.args).toEqual({});
		expect(panels.some(decl => decl.kind === "html" || decl.entry !== undefined)).toBe(false);
		expect(fs.existsSync(path.join(ROOT, "pages"))).toBe(false);
	});

	test("en and zh catalogues declare identical non-empty keys", () => {
		const en = readJson<Record<string, string>>("locales/en.json");
		const zh = readJson<Record<string, string>>("locales/zh.json");
		expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
		for (const [key, value] of Object.entries({ ...en, ...zh })) {
			expect(typeof value).toBe("string");
			expect(value.trim().length, `${key} is empty`).toBeGreaterThan(0);
		}
		for (const reason of [
			"direct_vision",
			"vision_agent_fallback",
			"no_active_model",
			"model_lacks_image_input",
			"vision_fallback_unavailable",
			"direct_adapter_unavailable",
			"missing_image",
			"malformed_data_url",
			"malformed_base64",
			"unsupported_mime",
			"mime_mismatch",
			"malformed_image",
			"image_too_large",
			"invalid_metadata",
			"prompt_budget_exceeded",
			"context_budget_exceeded",
			"cancelled",
			"adapter_unavailable",
			"adapter_error",
			"empty_vision_result",
		]) {
			expect(en[`reason.${reason}`]).toBeDefined();
			expect(zh[`reason.${reason}`]).toBeDefined();
		}
	});
});

describe("vision-multimodal extension registration", () => {
	test("registers both read-only tools and the status command", () => {
		const host = fakeHost();
		visionMultimodalPlugin(host.api);
		expect([...host.tools.keys()].sort()).toEqual([TOOL_ANALYZE, TOOL_STATUS].sort());
		expect([...host.commands.keys()]).toEqual([COMMAND_STATUS]);
		for (const tool of host.tools.values()) {
			expect(tool.approval).toBe("read");
			expect(tool.parameters).toBeDefined();
		}
	});

	test("status tool returns a form panel shape without analyzing anything", async () => {
		const host = fakeHost();
		visionMultimodalPlugin(host.api);
		const tool = host.tools.get(TOOL_STATUS)!;
		const hostileCtx = {
			t: translateFallback,
			model: VISION_MODEL,
			runEphemeralTurn: async () => ({ replyText: "should not be called" }),
		};
		const result = await tool.execute("call-1", {}, undefined, undefined, hostileCtx);
		const details = result.details;

		expect(details.status).toBeUndefined();
		expect(details.visualFactsAvailable).toBe(false);
		const route = details.route as VisionStatus["route"];
		expect(route.mode).toBe("direct");
		expect(route.canAnalyze).toBe(true);
		const capabilities = details.capabilities as VisionStatus["capabilities"];
		expect(capabilities.computerUse).toBe(false);
		expect(capabilities.screenControl).toBe(false);
		expect(capabilities.networkAccess).toBe(false);

		const fields = details.fields as Array<{ key: string; label: string; value: string }>;
		expect(Array.isArray(fields)).toBe(true);
		const keys = fields.map(field => field.key);
		expect(keys).toContain("activeModel");
		expect(keys).toContain("imageInput");
		expect(keys).toContain("route");
		expect(keys).toContain("maxImage");
		expect(keys).toContain("computerUse");
		for (const field of fields) {
			expect(field.label.trim().length).toBeGreaterThan(0);
			expect(field.value.trim().length).toBeGreaterThan(0);
		}
		const routeField = fields.find(field => field.key === "route");
		expect(routeField?.value).toBe("direct");
		const statusField = fields.find(field => field.key === "imageInput");
		expect(statusField?.value).toBe("yes");

		const textPayload = JSON.parse(result.content[0]!.text) as VisionStatus;
		expect(textPayload.plugin).toBe("vision-multimodal");
		expect(textPayload.visualFactsAvailable).toBe(false);
	});

	test("status tool and command report missing capability without crashing", async () => {
		const host = fakeHost();
		visionMultimodalPlugin(host.api);
		const notifications: string[] = [];
		const ctx = {
			t: translateFallback,
			model: TEXT_MODEL,
			ui: { notify: (message: string) => notifications.push(message) },
		};
		const statusResult = await host.tools.get(TOOL_STATUS)!.execute("call-1", {}, undefined, undefined, ctx);
		const route = statusResult.details.route as VisionStatus["route"];
		expect(route.mode).toBe("unavailable");
		expect(route.degradation?.code).toBe("model_lacks_image_input");
		const fields = statusResult.details.fields as Array<{ key: string; value: string }>;
		expect(fields.find(field => field.key === "route")?.value).toBe("unavailable");
		expect(fields.find(field => field.key === "imageInput")?.value).toBe("no");
		expect(fields.find(field => field.key === "computerUse")?.value).toBe("disabled");

		await host.commands.get(COMMAND_STATUS)!.handler([], ctx);
		expect(notifications).toHaveLength(1);
		expect(notifications[0]).toContain("unavailable");
		expect(notifications[0]).toContain("computer use: disabled");
	});

	test("analysis tool localizes messages through ctx.t", async () => {
		const host = fakeHost();
		visionMultimodalPlugin(host.api);
		const zh = readJson<Record<string, string>>("locales/zh.json");
		const ctx = {
			t: (key: string, fallback?: string): string => zh[key] ?? fallback ?? key,
			model: VISION_MODEL,
			runEphemeralTurn: async () => ({ replyText: "一张图片。" }),
		};
		const result = await host.tools.get(TOOL_ANALYZE)!.execute(
			"call-1",
			{ image: { data: VALID_PNG }, prompt: "描述" },
			undefined,
			undefined,
			ctx,
		);
		const details = result.details as VisionAnalysisResult;
		expect(details.status).toBe("completed");
		expect(details.message).toBe(zh["reason.direct_vision"]);
	});
});

describe("vision-multimodal direct and fallback routing", () => {
	test("routes to direct vision when the active model supports images", async () => {
		const harness = makeAdapter({
			capabilities: DIRECT_CAPABILITIES,
			onAnalyze: () => ({ text: "  A red square on a white background.  ", model: "host/vision-1" }),
		});
		const result = await analyzeVisionRequest(
			{ image: { data: VALID_PNG }, prompt: "What is shown?" },
			{ adapter: harness.adapter },
		);
		expect(result.status).toBe("completed");
		expect(result.route).toBe("direct");
		expect(result.reason).toBe("direct_vision");
		expect(result.visualFactsAvailable).toBe(true);
		expect(result.analysis).toBe("A red square on a white background.");
		expect(result.description).toBe(result.analysis);
		expect(result.model).toBe("host/vision-1");
		expect(result.image?.mimeType).toBe("image/png");
		expect(result.image?.format).toBe("png");
		expect(result.image?.width).toBe(16);
		expect(result.image?.height).toBe(16);
		expect(result.truncated).toBe(false);
		expect(harness.requests).toHaveLength(1);
		const request = harness.requests[0]!;
		expect(request.route).toBe("direct");
		expect(request.model).toEqual({ provider: "host", id: "vision-1" });
		expect(request.image.data).toBe(VALID_PNG);
		expect(request.prompt).toBe("What is shown?");
		expect(request.maxOutputTokens).toBeGreaterThan(0);
	});

	test("routes to fallback vision-agent description for text-only active models", async () => {
		const harness = makeAdapter({
			capabilities: FALLBACK_CAPABILITIES,
			onAnalyze: () => ({ text: "Diagram with three boxes.", model: "vision/desc-1" }),
		});
		const result = await analyzeVisionRequest(
			{
				image: { dataUrl: `data:image/png;base64,${VALID_PNG}` },
				prompt: "Summarize.",
			},
			{ adapter: harness.adapter },
		);
		expect(result.status).toBe("completed");
		expect(result.route).toBe("fallback");
		expect(result.reason).toBe("vision_agent_fallback");
		expect(result.visualFactsAvailable).toBe(true);
		expect(result.analysis).toBe("Diagram with three boxes.");
		expect(result.description).toBe("Diagram with three boxes.");
		expect(result.target).toEqual({
			provider: "vision",
			id: "desc-1",
			supportsImages: true,
			contextWindow: 8192,
		});
		expect(harness.requests).toHaveLength(1);
		expect(harness.requests[0]?.route).toBe("fallback");
		expect(harness.requests[0]?.model).toEqual({ provider: "vision", id: "desc-1" });
	});

	test("falls back when the active model supports images but direct invocation is unavailable", async () => {
		const harness = makeAdapter({
			capabilities: {
				activeModel: {
					provider: "host",
					id: "vision-1",
					supportsImages: true,
					contextWindow: 8192,
				},
				visionCandidates: [{ provider: "vision", id: "desc-1", supportsImages: true }],
				directAvailable: false,
				fallbackAvailable: true,
			},
			onAnalyze: () => ({ text: "Fallback description." }),
		});
		const result = await analyzeVisionRequest({ image: { data: VALID_PNG } }, { adapter: harness.adapter });
		expect(result.status).toBe("completed");
		expect(result.route).toBe("fallback");
		expect(result.reason).toBe("vision_agent_fallback");
		expect(result.visualFactsAvailable).toBe(true);
	});

	test("direct host invocation uses ctx.runEphemeralTurn with normalized promptImages", async () => {
		const host = fakeHost();
		visionMultimodalPlugin(host.api);
		const calls: Array<Record<string, unknown>> = [];
		const ctx = {
			t: translateFallback,
			model: VISION_MODEL,
			runEphemeralTurn: async (options: Record<string, unknown>) => {
				calls.push(options);
				return { replyText: "Ephemeral vision reply." };
			},
		};
		const result = await host.tools.get(TOOL_ANALYZE)!.execute(
			"call-1",
			{ image: { data: VALID_PNG }, prompt: "Which shape?" },
			undefined,
			undefined,
			ctx,
		);
		const details = result.details as VisionAnalysisResult;
		expect(details.status).toBe("completed");
		expect(details.route).toBe("direct");
		expect(details.visualFactsAvailable).toBe(true);
		expect(details.analysis).toBe("Ephemeral vision reply.");
		expect(calls).toHaveLength(1);
		expect(calls[0]?.promptText).toBe("Which shape?");
		expect(calls[0]?.tools).toBe(false);
		expect(calls[0]?.dedupeReply).toBe(false);
		expect(typeof calls[0]?.maxTokens).toBe("number");
		const promptImages = calls[0]?.promptImages as Array<Record<string, unknown>>;
		expect(promptImages).toEqual([
			{ type: "image", data: VALID_PNG, mimeType: "image/png" },
		]);
	});

	test("explicit ctx.visionAdapter handles fallback with ctx.models vision candidate", async () => {
		const host = fakeHost();
		visionMultimodalPlugin(host.api);
		const requests: VisionAnalysisRequest[] = [];
		const ctx = {
			t: translateFallback,
			model: TEXT_MODEL,
			models: {
				resolve: (spec: string) => (spec === "@vision" ? VISION_MODEL : undefined),
				list: () => [TEXT_MODEL],
			},
			visionAdapter: {
				capabilities: () => ({ directAvailable: false, fallbackAvailable: true }),
				analyze: async (request: VisionAnalysisRequest) => {
					requests.push(request);
					return { text: "Fallback via explicit adapter.", model: "host/vision-1" };
				},
			},
		};
		const result = await host.tools.get(TOOL_ANALYZE)!.execute(
			"call-1",
			{ image: { data: VALID_PNG }, prompt: "Explain." },
			undefined,
			undefined,
			ctx,
		);
		const details = result.details as VisionAnalysisResult;
		expect(details.status).toBe("completed");
		expect(details.route).toBe("fallback");
		expect(details.reason).toBe("vision_agent_fallback");
		expect(details.description).toBe("Fallback via explicit adapter.");
		expect(requests).toHaveLength(1);
		expect(requests[0]?.route).toBe("fallback");
		expect(requests[0]?.model).toEqual({ provider: "host", id: "vision-1" });
	});

	test("model capability metadata is derived from model.input and compat.stripImageInput", () => {
		expect(modelSupportsImages(VISION_MODEL)).toBe(true);
		expect(modelSupportsImages(TEXT_MODEL)).toBe(false);
		expect(
			modelSupportsImages({
				provider: "p",
				id: "m",
				input: ["text", "image"],
				compat: { stripImageInput: true },
			}),
		).toBe(false);
		const capability = toModelCapability(VISION_MODEL);
		expect(capability?.supportsImages).toBe(true);
		expect(capability?.contextWindow).toBe(16384);
		expect(capability?.maxOutputTokens).toBe(2048);
	});
});

describe("vision-multimodal missing capability degradation", () => {
	test("text-only active model without fallback degrades with no visual facts", async () => {
		const harness = makeAdapter({
			capabilities: {
				activeModel: {
					provider: "host",
					id: "text-1",
					supportsImages: false,
					contextWindow: 8192,
				},
				visionCandidates: [],
				directAvailable: false,
				fallbackAvailable: false,
			},
		});
		const result = await analyzeVisionRequest({ image: { data: VALID_PNG } }, { adapter: harness.adapter });
		expect(result.status).toBe("degraded");
		expect(result.route).toBe("none");
		expect(result.reason).toBe("model_lacks_image_input");
		expect(result.visualFactsAvailable).toBe(false);
		expect(result.analysis).toBeNull();
		expect(result.description).toBeNull();
		expect(result.message).toContain("No visual facts are asserted.");
		expect(result.plan?.degradation?.code).toBe("model_lacks_image_input");
		expect(result.image?.mimeType).toBe("image/png");
		expect(harness.requests).toHaveLength(0);
		expect(harness.capabilityCalls()).toBe(1);
	});

	test("no active model and no candidates degrades as no_active_model", async () => {
		const harness = makeAdapter({ capabilities: { visionCandidates: [], directAvailable: false, fallbackAvailable: false } });
		const result = await analyzeVisionRequest({ image: { data: VALID_PNG } }, { adapter: harness.adapter });
		expect(result.status).toBe("degraded");
		expect(result.reason).toBe("no_active_model");
		expect(result.visualFactsAvailable).toBe(false);
		expect(result.analysis).toBeNull();
		expect(result.description).toBeNull();
		expect(harness.requests).toHaveLength(0);
	});

	test("image-capable active model without direct adapter degrades as direct_adapter_unavailable", async () => {
		const harness = makeAdapter({
			capabilities: {
				activeModel: {
					provider: "host",
					id: "vision-1",
					supportsImages: true,
				},
				visionCandidates: [],
				directAvailable: false,
				fallbackAvailable: false,
			},
		});
		const result = await analyzeVisionRequest({ image: { data: VALID_PNG } }, { adapter: harness.adapter });
		expect(result.status).toBe("degraded");
		expect(result.reason).toBe("direct_adapter_unavailable");
		expect(result.visualFactsAvailable).toBe(false);
		expect(result.analysis).toBeNull();
		expect(harness.requests).toHaveLength(0);
	});

	test("vision candidates without fallback adapter degrade as vision_fallback_unavailable", async () => {
		const capabilities = normalizeCapabilities({
			activeModel: {
				provider: "host",
				id: "text-1",
				supportsImages: false,
			},
			visionCandidates: [{ provider: "vision", id: "desc-1", supportsImages: true }],
			directAvailable: false,
			fallbackAvailable: false,
		});
		const plan = planVisionRoute(capabilities);
		expect(plan.mode).toBe("unavailable");
		expect(plan.reason).toBe("vision_fallback_unavailable");
		const status = await getVisionStatus(
			makeAdapter({ capabilities: { ...capabilities, fallbackAvailable: false } }).adapter,
		);
		expect(status.route.mode).toBe("unavailable");
		expect(status.visualFactsAvailable).toBe(false);
		expect(status.capabilities.computerUse).toBe(false);
	});

	test("status planner ignores non-image vision candidates", async () => {
		const normalized = normalizeCapabilities({
			activeModel: { provider: "host", id: "text-1", supportsImages: false },
			visionCandidates: [{ provider: "vision", id: "not-vision", supportsImages: false }],
			fallbackAvailable: true,
		});
		expect(normalized.visionCandidates).toHaveLength(0);
		expect(planVisionRoute(normalized).reason).toBe("model_lacks_image_input");
	});

	test("capability lookup failure degrades status and analysis without throwing", async () => {
		const harness = makeAdapter({
			capabilities: () => {
				throw new Error("registry offline");
			},
		});
		const status = await getVisionStatus(harness.adapter);
		expect(status.error).toContain("registry offline");
		expect(status.route.mode).toBe("unavailable");
		expect(status.visualFactsAvailable).toBe(false);

		const result = await analyzeVisionRequest({ image: { data: VALID_PNG } }, { adapter: harness.adapter });
		expect(result.status).toBe("failed");
		expect(result.reason).toBe("adapter_error");
		expect(result.visualFactsAvailable).toBe(false);
		expect(result.analysis).toBeNull();
		expect(result.message).toContain("registry offline");
	});

	test("missing adapter reports adapter_unavailable without visual facts", async () => {
		const result = await analyzeVisionRequest(
			{ image: { data: VALID_PNG } },
			{ adapter: undefined as unknown as VisionHostAdapter },
		);
		expect(result.status).toBe("failed");
		expect(result.reason).toBe("adapter_unavailable");
		expect(result.visualFactsAvailable).toBe(false);
		expect(result.analysis).toBeNull();
	});
});

describe("vision-multimodal attachment validation", () => {
	test("accepts supported PNG, JPEG, GIF and WebP headers", () => {
		const png = validateImageAttachment({ data: VALID_PNG });
		expect(png.ok).toBe(true);
		if (png.ok) {
			expect(png.image.mimeType).toBe("image/png");
			expect(png.image.width).toBe(16);
			expect(png.image.height).toBe(16);
			expect(png.image.bytes).toBe(24);
		}
		const gif = validateImageAttachment({ data: VALID_GIF, mimeType: "image/gif" });
		expect(gif.ok).toBe(true);
		if (gif.ok) {
			expect(gif.image.mimeType).toBe("image/gif");
			expect(gif.image.width).toBe(16);
			expect(gif.image.height).toBe(32);
		}
		const jpeg = validateImageAttachment({ data: VALID_JPEG, mimeType: "image/jpg" });
		expect(jpeg.ok).toBe(true);
		if (jpeg.ok) expect(jpeg.image.mimeType).toBe("image/jpeg");
		const webp = validateImageAttachment({ data: VALID_WEBP });
		expect(webp.ok).toBe(true);
		if (webp.ok) {
			expect(webp.image.mimeType).toBe("image/webp");
			expect(webp.image.width).toBe(32);
			expect(webp.image.height).toBe(16);
		}
	});

	test("accepts a data URL and ignores base64 whitespace", () => {
		const dataUrl = validateImageAttachment({
			dataUrl: `data:image/png;base64,${VALID_PNG.slice(0, 8)}\n${VALID_PNG.slice(8)}`,
		});
		expect(dataUrl.ok).toBe(true);
		if (dataUrl.ok) {
			expect(dataUrl.image.data).toBe(VALID_PNG);
			expect(dataUrl.image.mimeType).toBe("image/png");
		}
	});

	test("rejects missing, malformed, unsupported and mismatched attachments", () => {
		expect(validateImageAttachment(undefined)).toMatchObject({ ok: false, reason: "missing_image" });
		expect(validateImageAttachment({})).toMatchObject({ ok: false, reason: "missing_image" });
		expect(validateImageAttachment({ data: 42 })).toMatchObject({ ok: false, reason: "invalid_metadata" });
		expect(validateImageAttachment({ data: "not base64!!" })).toMatchObject({
			ok: false,
			reason: "malformed_base64",
		});
		expect(validateImageAttachment({ data: "AAAAA" })).toMatchObject({
			ok: false,
			reason: "malformed_base64",
		});
		expect(validateImageAttachment({ data: VALID_PNG, mimeType: "image/bmp" })).toMatchObject({
			ok: false,
			reason: "unsupported_mime",
		});
		expect(validateImageAttachment({ data: VALID_GIF, mimeType: "image/png" })).toMatchObject({
			ok: false,
			reason: "mime_mismatch",
		});
		expect(
			validateImageAttachment({ data: bytesToBase64([1, 2, 3, 4, 5, 6, 7, 8]), mimeType: "image/png" }),
		).toMatchObject({ ok: false, reason: "malformed_image" });
		expect(validateImageAttachment({ dataUrl: "data:image/png,AAAA" })).toMatchObject({
			ok: false,
			reason: "malformed_data_url",
		});
		expect(validateImageAttachment({ dataUrl: "data:image/bmp;base64,AAAA" })).toMatchObject({
			ok: false,
			reason: "unsupported_mime",
		});
	});

	test("enforces size, dimension, pixel and metadata bounds", () => {
		expect(
			validateImageAttachment({ data: VALID_PNG }, { ...DEFAULT_LIMITS, maxImageBytes: 16 }),
		).toMatchObject({ ok: false, reason: "image_too_large" });
		expect(
			validateImageAttachment({ data: VALID_PNG, bytes: 999 }),
		).toMatchObject({ ok: false, reason: "invalid_metadata" });
		expect(
			validateImageAttachment({ data: VALID_PNG, width: 32, height: 16 }),
		).toMatchObject({ ok: false, reason: "invalid_metadata" });
		expect(
			validateImageAttachment({ data: VALID_JPEG, width: 20 }),
		).toMatchObject({ ok: false, reason: "invalid_metadata" });
		expect(
			validateImageAttachment({ data: VALID_JPEG, width: 20000, height: 100 }),
		).toMatchObject({ ok: false, reason: "image_too_large" });
		expect(
			validateImageAttachment({ data: VALID_PNG }, { ...DEFAULT_LIMITS, maxImagePixels: 100 }),
		).toMatchObject({ ok: false, reason: "image_too_large" });
		expect(
			validateImageAttachment({ data: VALID_JPEG, width: 100, height: 50 }),
		).toMatchObject({ ok: true });
	});

	test("analysis rejects malformed attachments before capability lookup or adapter calls", async () => {
		const harness = makeAdapter({ capabilities: DIRECT_CAPABILITIES });
		const result = await analyzeVisionRequest(
			{ image: { data: VALID_GIF, mimeType: "image/png" } },
			{ adapter: harness.adapter },
		);
		expect(result.status).toBe("invalid_attachment");
		expect(result.reason).toBe("mime_mismatch");
		expect(result.visualFactsAvailable).toBe(false);
		expect(result.analysis).toBeNull();
		expect(result.description).toBeNull();
		expect(harness.capabilityCalls()).toBe(0);
		expect(harness.requests).toHaveLength(0);

		const oversized = await analyzeVisionRequest(
			{ image: { data: VALID_PNG } },
			{ adapter: harness.adapter, limits: { maxImageBytes: 16 } },
		);
		expect(oversized.status).toBe("invalid_attachment");
		expect(oversized.reason).toBe("image_too_large");
		expect(oversized.visualFactsAvailable).toBe(false);
		expect(harness.capabilityCalls()).toBe(0);
	});
});

describe("vision-multimodal budgets and cancellation", () => {
	test("rejects prompts over the prompt budget before calling the adapter", async () => {
		const harness = makeAdapter({ capabilities: DIRECT_CAPABILITIES });
		const result = await analyzeVisionRequest(
			{ image: { data: VALID_PNG }, prompt: "x".repeat(40) },
			{ adapter: harness.adapter, limits: { maxPromptChars: 20 } },
		);
		expect(result.status).toBe("degraded");
		expect(result.reason).toBe("prompt_budget_exceeded");
		expect(result.visualFactsAvailable).toBe(false);
		expect(result.analysis).toBeNull();
		expect(harness.capabilityCalls()).toBe(0);
		expect(harness.requests).toHaveLength(0);
	});

	test("rejects requests that exceed the model context budget", async () => {
		const harness = makeAdapter({
			capabilities: {
				activeModel: {
					provider: "host",
					id: "vision-1",
					supportsImages: true,
					contextWindow: 100,
				},
				directAvailable: true,
				fallbackAvailable: false,
			},
		});
		const result = await analyzeVisionRequest(
			{ image: { data: VALID_PNG }, prompt: "Describe." },
			{ adapter: harness.adapter },
		);
		expect(result.status).toBe("degraded");
		expect(result.reason).toBe("context_budget_exceeded");
		expect(result.visualFactsAvailable).toBe(false);
		expect(result.analysis).toBeNull();
		expect(result.description).toBeNull();
		expect(harness.requests).toHaveLength(0);
	});

	test("uses the default prompt and bounds adapter output by maxDescriptionChars", async () => {
		const harness = makeAdapter({
			capabilities: FALLBACK_CAPABILITIES,
			onAnalyze: () => ({ text: "y".repeat(500) }),
		});
		const result = await analyzeVisionRequest(
			{ image: { data: VALID_PNG } },
			{ adapter: harness.adapter, limits: { maxDescriptionChars: 32 } },
		);
		expect(result.status).toBe("completed");
		expect(result.visualFactsAvailable).toBe(true);
		expect(result.truncated).toBe(true);
		expect(result.analysis?.length).toBeLessThanOrEqual(32);
		expect(result.description?.length).toBeLessThanOrEqual(32);
		expect(harness.requests[0]?.prompt).toBe(DEFAULT_PROMPT);
		expect(harness.requests[0]?.maxDescriptionChars).toBe(32);
	});

	test("bounds fallback description by the active text model context window", async () => {
		const harness = makeAdapter({
			capabilities: {
				activeModel: {
					provider: "host",
					id: "text-1",
					supportsImages: false,
					contextWindow: 120,
				},
				visionCandidates: [{ provider: "vision", id: "desc-1", supportsImages: true, contextWindow: 8192 }],
				directAvailable: false,
				fallbackAvailable: true,
			},
			onAnalyze: () => ({ text: "word ".repeat(200) }),
		});
		const result = await analyzeVisionRequest({ image: { data: VALID_PNG } }, { adapter: harness.adapter });
		expect(result.status).toBe("completed");
		expect(result.truncated).toBe(true);
		expect(result.description?.length).toBeLessThanOrEqual(160);
	});

	test("pre-aborted signal cancels before any adapter call", async () => {
		const harness = makeAdapter({ capabilities: DIRECT_CAPABILITIES });
		const controller = new AbortController();
		controller.abort();
		const result = await analyzeVisionRequest(
			{ image: { data: VALID_PNG } },
			{ adapter: harness.adapter, signal: controller.signal },
		);
		expect(result.status).toBe("cancelled");
		expect(result.reason).toBe("cancelled");
		expect(result.visualFactsAvailable).toBe(false);
		expect(result.analysis).toBeNull();
		expect(result.description).toBeNull();
		expect(harness.capabilityCalls()).toBe(0);
		expect(harness.requests).toHaveLength(0);
	});

	test("mid-flight abort cancels promptly even if the adapter never settles", async () => {
		const started = Promise.withResolvers<void>();
		const harness = makeAdapter({
			capabilities: DIRECT_CAPABILITIES,
			onAnalyze: () => {
				started.resolve();
				return Promise.withResolvers<VisionAnalysisResponse>().promise;
			},
		});
		const controller = new AbortController();
		const pending = analyzeVisionRequest(
			{ image: { data: VALID_PNG }, prompt: "Describe." },
			{ adapter: harness.adapter, signal: controller.signal },
		);
		await started.promise;
		controller.abort();
		const result = await pending;
		expect(result.status).toBe("cancelled");
		expect(result.reason).toBe("cancelled");
		expect(result.visualFactsAvailable).toBe(false);
		expect(result.analysis).toBeNull();
		expect(result.description).toBeNull();
	});

	test("adapter failure and empty results never assert visual facts", async () => {
		const failing = makeAdapter({
			capabilities: DIRECT_CAPABILITIES,
			onAnalyze: () => {
				throw new Error("host vision failed");
			},
		});
		const failed = await analyzeVisionRequest(
			{ image: { data: VALID_PNG } },
			{ adapter: failing.adapter },
		);
		expect(failed.status).toBe("failed");
		expect(failed.reason).toBe("adapter_error");
		expect(failed.visualFactsAvailable).toBe(false);
		expect(failed.analysis).toBeNull();
		expect(failed.description).toBeNull();
		expect(failed.message).toContain("No visual facts are asserted.");

		const empty = makeAdapter({
			capabilities: DIRECT_CAPABILITIES,
			onAnalyze: () => ({ text: "   " }),
		});
		const degraded = await analyzeVisionRequest(
			{ image: { data: VALID_PNG } },
			{ adapter: empty.adapter },
		);
		expect(degraded.status).toBe("degraded");
		expect(degraded.reason).toBe("empty_vision_result");
		expect(degraded.visualFactsAvailable).toBe(false);
		expect(degraded.analysis).toBeNull();
		expect(degraded.description).toBeNull();
	});
});

describe("vision-multimodal status/panel helpers and no computer-use surface", () => {
	test("statusFields localizes labels and values", async () => {
		const harness = makeAdapter({ capabilities: DIRECT_CAPABILITIES });
		const status = await getVisionStatus(harness.adapter);
		const zh = readJson<Record<string, string>>("locales/zh.json");
		const t = (key: string, fallback?: string): string => zh[key] ?? fallback ?? key;
		const fields = statusFields(status, t);
		const active = fields.find(field => field.key === "activeModel");
		expect(active?.label).toBe(zh["field.activeModel"]);
		expect(active?.value).toBe("host/vision-1");
		const route = fields.find(field => field.key === "route");
		expect(route?.label).toBe(zh["field.route"]);
		expect(route?.value).toBe(zh["route.direct"]);
		const computerUse = fields.find(field => field.key === "computerUse");
		expect(computerUse?.value).toBe(zh["value.disabled"]);
	});

	test("host adapter derives direct capability without an explicit visionAdapter", async () => {
		const adapter = createHostAdapter({
			model: VISION_MODEL,
			runEphemeralTurn: async () => ({ replyText: "ok" }),
		});
		const capabilities = await adapter.capabilities();
		expect(capabilities.activeModel?.id).toBe("vision-1");
		expect(capabilities.activeModel?.supportsImages).toBe(true);
		expect(capabilities.directAvailable).toBe(true);
		expect(capabilities.fallbackAvailable).toBe(false);
	});

	test("host adapter treats compat.stripImageInput models as text-only", async () => {
		const adapter = createHostAdapter({
			model: {
				provider: "host",
				id: "guarded",
				input: ["text", "image"],
				compat: { stripImageInput: true },
			},
			runEphemeralTurn: async () => ({ replyText: "should not run" }),
		});
		const capabilities = await adapter.capabilities();
		expect(capabilities.activeModel?.supportsImages).toBe(false);
		expect(capabilities.directAvailable).toBe(false);
	});

	test("no network, credential, or computer-use surface exists in code or manifests", () => {
		expect(TOOL_STATUS).not.toMatch(/computer|screen|desktop|mouse|keyboard|click|screenshot/i);
		expect(TOOL_ANALYZE).not.toMatch(/computer|screen|desktop|mouse|keyboard|click|screenshot/i);
		expect(COMMAND_STATUS).not.toMatch(/computer|screen|desktop|mouse|keyboard|click|screenshot/i);
		expect(SUPPORTED_IMAGE_MIMES).toEqual(["image/png", "image/jpeg", "image/webp", "image/gif"]);

		const codeFiles = ["index.ts", "router.ts"];
		for (const file of codeFiles) {
			const source = fs.readFileSync(path.join(ROOT, file), "utf8");
			expect(source, `${file} must not call fetch`).not.toMatch(/\bfetch\s*\(/);
			expect(source, `${file} must not use network/socket/node APIs`).not.toMatch(
				/XMLHttpRequest|WebSocket|node:https?|node:net|node:tls|node:child_process|require\(["'](?:http|https|net|tls)/,
			);
			expect(source, `${file} must not handle credentials or env`).not.toMatch(
				/api[_-]?key|authorization|process\.env|bearer\s/i,
			);
			expect(source, `${file} must not expose computer-use controls`).not.toMatch(
				/computer[- ]use\s*(?:controller|enabled|true)|computer[- ]use\s*:\s*true|mouse|keyboard|screenshot|desktop automation|getDisplayMedia|mediaDevices/i,
			);
			expect(source, `${file} must not hardcode external URLs`).not.toMatch(/https?:\/\//);
		}
	});
});
