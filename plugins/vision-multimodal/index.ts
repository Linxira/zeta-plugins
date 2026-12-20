/**
 * Vision Multimodal — Zeta plugin extension.
 *
 * Registers two read-only tools and one status command:
 *   - vision_fallback_status: capability metadata + routing plan (no image analysis)
 *   - vision_analysis_request: bounded image analysis through the Host adapter
 *   - /vision-status: short status notification
 *
 * Host contract: the plugin never touches HTTP, provider credentials or the
 * environment. Image analysis is delegated to `ctx.visionAdapter` when the
 * Host supplies one; otherwise direct vision uses Zeta's documented
 * `ctx.runEphemeralTurn` side-turn API with `promptImages` when the active
 * model advertises image input. Fallback description requires a Host adapter.
 */

import type { ExtensionAPI } from "@linxiraos/zeta";
import {
	COMMAND_STATUS,
	TOOL_ANALYZE,
	TOOL_STATUS,
	analyzeVisionRequest,
	getVisionStatus,
	modelLabel,
	toModelCapability,
	type HostVisionCapabilities,
	type VisionAnalysisRequest,
	type VisionAnalysisResponse,
	type VisionAnalysisResult,
	type VisionHostAdapter,
	type VisionModelCapability,
	type VisionStatus,
} from "./router.ts";

interface RunEphemeralTurnOptions {
	promptText: string;
	promptImages?: Array<{ type: "image"; data: string; mimeType: string }>;
	tools?: false;
	maxTokens?: number;
	dedupeReply?: boolean;
	signal?: AbortSignal;
}

interface VisionExtensionContext {
	t?: (key: string, fallback?: string) => string;
	model?: unknown;
	models?: {
		current?: () => unknown;
		list?: () => unknown[];
		resolve?: (spec: string) => unknown;
	};
	runEphemeralTurn?: (options: RunEphemeralTurnOptions) => Promise<{ replyText?: string }>;
	visionAdapter?: Partial<VisionHostAdapter>;
	ui?: { notify?: (message: string) => void };
}

/**
 * Build a Host adapter over the extension context.
 *
 * Capability metadata comes from `ctx.model` / `ctx.models` (or an explicit
 * `ctx.visionAdapter.capabilities()`). Invocation uses `ctx.visionAdapter.analyze`
 * when present, else `ctx.runEphemeralTurn` for the direct route only.
 */
export function createHostAdapter(rawCtx: unknown): VisionHostAdapter {
	// Boundary cast: the Host passes ExtensionContext; this plugin only reads these fields.
	const context = (rawCtx && typeof rawCtx === "object" ? rawCtx : {}) as VisionExtensionContext;
	const rawHostAdapter = context.visionAdapter;
	const hostAdapter = rawHostAdapter && typeof rawHostAdapter === "object" ? rawHostAdapter : undefined;
	const hostAnalyze = hostAdapter?.analyze;
	const hostCapabilities = hostAdapter?.capabilities;

	const deriveActive = (): VisionModelCapability | null => {
		try {
			const raw = context.model ?? context.models?.current?.();
			return toModelCapability(raw) ?? null;
		} catch {
			return null;
		}
	};

	const deriveCandidates = (): VisionModelCapability[] => {
		const collected: VisionModelCapability[] = [];
		const seen = new Set<string>();
		const push = (raw: unknown): void => {
			const capability = toModelCapability(raw);
			if (!capability || !capability.supportsImages) return;
			const key = `${capability.provider ?? ""}/${capability.id}`;
			if (seen.has(key)) return;
			seen.add(key);
			collected.push(capability);
		};
		const models = context.models;
		if (models && typeof models === "object") {
			try {
				if (typeof models.resolve === "function") push(models.resolve("@vision"));
			} catch {
				// An unresolved @vision role is not fatal; other candidates may still exist.
			}
			try {
				if (typeof models.list === "function") {
					const list = models.list();
					if (Array.isArray(list)) for (const model of list) push(model);
				}
			} catch {
				// An unavailable model registry is not fatal.
			}
		}
		return collected;
	};

	return {
		async capabilities(): Promise<HostVisionCapabilities> {
			let explicitCapabilities: HostVisionCapabilities | undefined;
			if (typeof hostCapabilities === "function") {
				const rawExplicit = await hostCapabilities.call(hostAdapter);
				if (rawExplicit && typeof rawExplicit === "object") explicitCapabilities = rawExplicit;
			}

			const explicitActive =
				explicitCapabilities && "activeModel" in explicitCapabilities
					? explicitCapabilities.activeModel
					: undefined;
			const activeModel = explicitActive !== undefined ? explicitActive : deriveActive();

			const explicitCandidates = explicitCapabilities?.visionCandidates;
			const candidates = Array.isArray(explicitCandidates) ? [...explicitCandidates] : deriveCandidates();
			const candidateCount = candidates.filter(
				candidate => candidate && typeof candidate === "object" && candidate.supportsImages === true,
			).length;

			const activeSupports = Boolean(
				activeModel && typeof activeModel === "object" && activeModel.supportsImages === true,
			);
			const directInvocation = Boolean(
				typeof hostAnalyze === "function" || typeof context.runEphemeralTurn === "function",
			);
			const fallbackInvocation = typeof hostAnalyze === "function";

			return {
				activeModel: activeModel ?? null,
				visionCandidates: candidates,
				directAvailable: explicitCapabilities?.directAvailable ?? (activeSupports && directInvocation),
				fallbackAvailable:
					explicitCapabilities?.fallbackAvailable ?? (fallbackInvocation && candidateCount > 0),
				...(explicitCapabilities?.contextBudgetTokens !== undefined
					? { contextBudgetTokens: explicitCapabilities.contextBudgetTokens }
					: {}),
			};
		},

		async analyze(request: VisionAnalysisRequest): Promise<VisionAnalysisResponse> {
			if (typeof hostAnalyze === "function") {
				return await hostAnalyze.call(hostAdapter, request);
			}
			if (request.route === "direct" && typeof context.runEphemeralTurn === "function") {
				const result = await context.runEphemeralTurn({
					promptText: request.prompt,
					promptImages: [
						{
							type: "image",
							data: request.image.data,
							mimeType: request.image.mimeType,
						},
					],
					tools: false,
					maxTokens: request.maxOutputTokens,
					dedupeReply: false,
					signal: request.signal,
				});
				const text = result && typeof result === "object" && typeof result.replyText === "string"
					? result.replyText
					: "";
				return {
					text,
					route: "direct",
					...(request.model ? { model: modelLabel(request.model) } : {}),
				};
			}
			throw new Error(
				`Host vision adapter does not implement ${request.route} image analysis; configure a Host vision adapter or a vision-capable active model.`,
			);
		},
	};
}

function translate(ctx: unknown, key: string, fallback: string): string {
	if (!ctx || typeof ctx !== "object" || !("t" in ctx)) return fallback;
	const translator: unknown = ctx.t;
	if (typeof translator !== "function") return fallback;
	try {
		const translated: unknown = translator.call(ctx, key, fallback);
		return typeof translated === "string" && translated.length > 0 ? translated : fallback;
	} catch {
		return fallback;
	}
}

function localizeStatus(ctx: unknown, status: VisionStatus): VisionStatus {
	if (status.error) {
		const template = translate(ctx, "status.adapterError", status.message);
		return { ...status, message: template.replace("{error}", status.error) };
	}
	return { ...status, message: translate(ctx, "status.message", status.message) };
}

function localizeResult(ctx: unknown, result: VisionAnalysisResult): VisionAnalysisResult {
	return { ...result, message: translate(ctx, `reason.${result.reason}`, result.message) };
}

function formatBytes(bytes: number): string {
	if (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0) return `${bytes / (1024 * 1024)} MiB`;
	if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
	return `${bytes} B`;
}

export interface StatusField {
	key: string;
	label: string;
	value: string;
}

/** Build localized read-only fields for the declarative status panel. */
export function statusFields(
	status: VisionStatus,
	t: (key: string, fallback?: string) => string,
): StatusField[] {
	const active = status.activeModel;
	const route = status.route;
	const target = route.target;
	return [
		{
			key: "activeModel",
			label: t("field.activeModel", "Active model"),
			value: active ? modelLabel(active) : t("value.none", "none"),
		},
		{
			key: "imageInput",
			label: t("field.imageInput", "Image input"),
			value: active?.supportsImages ? t("value.yes", "yes") : t("value.no", "no"),
		},
		{
			key: "route",
			label: t("field.route", "Route"),
			value: t(`route.${route.mode}`, route.mode),
		},
		{
			key: "target",
			label: t("field.target", "Vision target"),
			value: target ? modelLabel(target) : t("value.none", "none"),
		},
		{
			key: "maxImage",
			label: t("field.maxImage", "Max image size"),
			value: formatBytes(status.limits.maxImageBytes),
		},
		{
			key: "promptBudget",
			label: t("field.promptBudget", "Prompt budget"),
			value: t("unit.chars", "{n} chars").replace("{n}", String(status.limits.maxPromptChars)),
		},
		{
			key: "contextBudget",
			label: t("field.contextBudget", "Context budget"),
			value: t("unit.tokens", "{n} tokens").replace(
				"{n}",
				String(status.limits.effectiveContextBudgetTokens),
			),
		},
		{
			key: "supportedFormats",
			label: t("field.supportedFormats", "Image formats"),
			value: status.supportedMimeTypes.join(", "),
		},
		{
			key: "computerUse",
			label: t("field.computerUse", "Computer use"),
			value: t("value.disabled", "disabled"),
		},
	];
}

/**
 * The extension factory. Registers two read-only tools and one status command;
 * all behavior stays front-end neutral.
 */
export default function visionMultimodalPlugin(pi: ExtensionAPI): void {
	const Type = pi.typebox.Type;

	pi.registerTool({
		name: TOOL_STATUS,
		label: "Vision fallback status",
		description:
			"Report image capability, fallback routing plan, and bounds for the active model. Performs no image analysis and asserts no visual facts.",
		approval: "read",
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const status = localizeStatus(ctx, await getVisionStatus(createHostAdapter(ctx)));
			const t = (key: string, fallback?: string): string => translate(ctx, key, fallback ?? key);
			const fields = statusFields(status, t);
			const details = { ...status, fields };
			return {
				content: [{ type: "text" as const, text: JSON.stringify(status) }],
				details,
			};
		},
	});

	pi.registerTool({
		name: TOOL_ANALYZE,
		label: "Vision image analysis request",
		description:
			"Analyze a bounded image attachment through the Host vision adapter: direct vision when the active model accepts images, otherwise fallback vision-agent description; degrades without asserting visual facts when no vision result is available.",
		approval: "read",
		parameters: Type.Object({
			image: Type.Object({
				data: Type.Optional(
					Type.String({
						description:
							"Base64 image bytes (whitespace ignored) or a data: URL. Bounded by the plugin's image size and format limits.",
					}),
				),
				dataUrl: Type.Optional(
					Type.String({
						description: "data:image/<format>;base64,... URL; alternative to data.",
					}),
				),
				mimeType: Type.Optional(
					Type.String({
						description: "Declared MIME type: image/png | image/jpeg | image/webp | image/gif",
					}),
				),
				width: Type.Optional(
					Type.Number({
						description: "Optional pixel width metadata; must match detected dimensions when present.",
					}),
				),
				height: Type.Optional(
					Type.Number({
						description: "Optional pixel height metadata; must match detected dimensions when present.",
					}),
				),
				bytes: Type.Optional(
					Type.Number({
						description: "Optional decoded byte length metadata; must match the base64 payload length.",
					}),
				),
				name: Type.Optional(
					Type.String({ description: "Optional attachment name for display." }),
				),
			}),
			prompt: Type.Optional(
				Type.String({
					description:
						"Question or description prompt; bounded by the plugin's prompt and context budgets.",
				}),
			),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const adapter = createHostAdapter(ctx);
			const result = localizeResult(
				ctx,
				await analyzeVisionRequest(params, { adapter, signal }),
			);
			return {
				content: [{ type: "text" as const, text: JSON.stringify(result) }],
				details: result,
			};
		},
	});

	pi.registerCommand(COMMAND_STATUS, {
		description: "Show vision fallback status and routing plan",
		handler: async (_args, ctx) => {
			const status = await getVisionStatus(createHostAdapter(ctx));
			const t = (key: string, fallback?: string): string => translate(ctx, key, fallback ?? key);
			const routeLabel = t(`route.${status.route.mode}`, status.route.mode);
			const model = status.activeModel ? modelLabel(status.activeModel) : t("value.none", "none");
			const line = t(
				"command.status",
				"Vision route: {route} · active model: {model} · computer use: disabled",
			)
				.replace("{route}", routeLabel)
				.replace("{model}", model);
			ctx.ui.notify(line);
		},
	});
}
