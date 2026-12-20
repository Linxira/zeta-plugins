/**
 * Pure capability router for the vision-multimodal plugin.
 *
 * This module has no Host, filesystem, network, or credential dependencies:
 * the extension supplies a `VisionHostAdapter` (implemented by the Host or a
 * test double) and the router decides between:
 *
 *   direct  — the active model declares image input and the Host can invoke it
 *   fallback — a vision-capable model/vision agent produces a text description
 *   none    — degrade to metadata only; never assert visual facts
 *
 * Image attachments are validated for MIME type, magic bytes, byte size and
 * optional dimensions before any Host adapter call. Requests are bounded by a
 * prompt budget and a context-window budget, and all asynchronous work is
 * cancellable through an AbortSignal.
 */

export const PLUGIN_ID = "vision-multimodal";
export const TOOL_STATUS = "vision_fallback_status";
export const TOOL_ANALYZE = "vision_analysis_request";
export const COMMAND_STATUS = "vision-status";

export const SUPPORTED_IMAGE_MIMES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
export type SupportedImageMime = (typeof SUPPORTED_IMAGE_MIMES)[number];

export const DEFAULT_PROMPT = "Describe this image in detail.";

export interface VisionLimits {
	/** Maximum decoded image bytes accepted for analysis (default 20 MiB). */
	maxImageBytes: number;
	/** Maximum width or height accepted in pixels. */
	maxImageDimension: number;
	/** Maximum width * height pixel count. */
	maxImagePixels: number;
	/** Maximum prompt length in characters. */
	maxPromptChars: number;
	/** Maximum vision description length in characters. */
	maxDescriptionChars: number;
	/** Default output-token cap requested from the Host adapter. */
	maxOutputTokens: number;
	/** Default context budget in tokens (lowered by Host/model metadata). */
	contextBudgetTokens: number;
}

export const DEFAULT_LIMITS: VisionLimits = Object.freeze({
	maxImageBytes: 20 * 1024 * 1024,
	maxImageDimension: 16384,
	maxImagePixels: 50_000_000,
	maxPromptChars: 2000,
	maxDescriptionChars: 4000,
	maxOutputTokens: 512,
	contextBudgetTokens: 8192,
});

export type VisionLimitsInput = Partial<VisionLimits>;

const CHARS_PER_TOKEN = 4;
const PIXELS_PER_TOKEN = 750;
const DEFAULT_IMAGE_TOKENS = 1024;
const MIN_IMAGE_TOKENS = 256;
const MAX_IMAGE_TOKENS = 2048;
const REQUEST_OVERHEAD_TOKENS = 64;
const MIN_OUTPUT_TOKENS = 16;
const MAX_VISION_CANDIDATES = 16;

function positiveInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function nonNegativeInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

/** Resolve limits; overrides may tighten the built-in ceilings but never raise them. */
export function resolveLimits(overrides?: VisionLimitsInput): VisionLimits {
	const tighten = (value: unknown, fallback: number): number => {
		const parsed = positiveInt(value);
		return parsed !== undefined && parsed < fallback ? parsed : fallback;
	};
	return {
		maxImageBytes: tighten(overrides?.maxImageBytes, DEFAULT_LIMITS.maxImageBytes),
		maxImageDimension: tighten(overrides?.maxImageDimension, DEFAULT_LIMITS.maxImageDimension),
		maxImagePixels: tighten(overrides?.maxImagePixels, DEFAULT_LIMITS.maxImagePixels),
		maxPromptChars: tighten(overrides?.maxPromptChars, DEFAULT_LIMITS.maxPromptChars),
		maxDescriptionChars: tighten(overrides?.maxDescriptionChars, DEFAULT_LIMITS.maxDescriptionChars),
		maxOutputTokens: tighten(overrides?.maxOutputTokens, DEFAULT_LIMITS.maxOutputTokens),
		contextBudgetTokens: tighten(overrides?.contextBudgetTokens, DEFAULT_LIMITS.contextBudgetTokens),
	};
}

export interface VisionModelCapability {
	provider?: string;
	id: string;
	supportsImages: boolean;
	contextWindow?: number;
	maxOutputTokens?: number;
}

/** Host-provided capability metadata and invocation adapter contract. */
export interface HostVisionCapabilities {
	activeModel?: VisionModelCapability | null;
	/** Vision-capable models or vision agents the Host can invoke as fallback, in preference order. */
	visionCandidates?: readonly VisionModelCapability[];
	/** Whether the Host can execute a direct vision request with the active model. */
	directAvailable?: boolean;
	/** Whether the Host can execute a fallback vision-agent description request. */
	fallbackAvailable?: boolean;
	/** Optional Host context-budget ceiling in tokens. */
	contextBudgetTokens?: number;
}

export interface VisionAnalysisRequest {
	route: "direct" | "fallback";
	model?: { provider?: string; id: string };
	prompt: string;
	image: {
		mimeType: SupportedImageMime;
		format: "png" | "jpeg" | "webp" | "gif";
		/** Normalized base64 payload without a data URL prefix or whitespace. */
		data: string;
		bytes: number;
		width?: number;
		height?: number;
		name?: string;
	};
	maxOutputTokens: number;
	maxDescriptionChars: number;
	signal?: AbortSignal;
}

export interface VisionUsage {
	inputTokens?: number;
	outputTokens?: number;
}

export interface VisionAnalysisResponse {
	/** Text produced by the Host vision model or vision agent. Empty means no vision result. */
	text: string;
	model?: string;
	route?: "direct" | "fallback";
	usage?: VisionUsage;
}

export interface VisionHostAdapter {
	capabilities(): HostVisionCapabilities | Promise<HostVisionCapabilities>;
	analyze(request: VisionAnalysisRequest): Promise<VisionAnalysisResponse>;
}

export type VisionReason =
	// Completed routes
	| "direct_vision"
	| "vision_agent_fallback"
	// Capability / routing degradation
	| "no_active_model"
	| "model_lacks_image_input"
	| "vision_fallback_unavailable"
	| "direct_adapter_unavailable"
	// Attachment validation
	| "missing_image"
	| "malformed_data_url"
	| "malformed_base64"
	| "unsupported_mime"
	| "mime_mismatch"
	| "malformed_image"
	| "image_too_large"
	| "invalid_metadata"
	// Budgets
	| "prompt_budget_exceeded"
	| "context_budget_exceeded"
	// Runtime outcomes
	| "cancelled"
	| "adapter_unavailable"
	| "adapter_error"
	| "empty_vision_result";

export interface NormalizedCapabilities {
	activeModel: VisionModelCapability | null;
	visionCandidates: VisionModelCapability[];
	directAvailable: boolean;
	fallbackAvailable: boolean;
	contextBudgetTokens?: number;
}

export interface VisionRoutePlan {
	mode: "direct" | "fallback" | "unavailable";
	canAnalyze: boolean;
	reason: VisionReason;
	activeModel: VisionModelCapability | null;
	activeModelSupportsImages: boolean;
	target: VisionModelCapability | null;
	fallbackAvailable: boolean;
	visionCandidates: VisionModelCapability[];
	degradation: { code: VisionReason; message: string } | null;
}

export function modelLabel(model: { provider?: string; id: string } | null | undefined): string {
	if (!model) return "none";
	return model.provider ? `${model.provider}/${model.id}` : model.id;
}

/** Whether a Host model descriptor advertises image input on the wire. */
export function modelSupportsImages(model: unknown): boolean {
	if (!model || typeof model !== "object") return false;
	if (!("input" in model) || !Array.isArray(model.input) || !model.input.includes("image")) return false;
	if ("compat" in model && model.compat && typeof model.compat === "object") {
		if ("stripImageInput" in model.compat && model.compat.stripImageInput === true) return false;
	}
	return true;
}

/** Convert a Host model descriptor (Zeta Model shape) into capability metadata. */
export function toModelCapability(model: unknown): VisionModelCapability | undefined {
	if (!model || typeof model !== "object") return undefined;
	const rawId = "id" in model ? model.id : undefined;
	const id = typeof rawId === "string" && rawId.trim() ? rawId.trim() : undefined;
	if (!id) return undefined;
	const rawProvider = "provider" in model ? model.provider : undefined;
	const provider = typeof rawProvider === "string" && rawProvider.trim() ? rawProvider.trim() : undefined;
	const contextWindow = "contextWindow" in model ? positiveInt(model.contextWindow) : undefined;
	const maxOutputTokens = "maxTokens" in model ? positiveInt(model.maxTokens) : undefined;
	return {
		...(provider ? { provider } : {}),
		id,
		supportsImages: modelSupportsImages(model),
		...(contextWindow ? { contextWindow } : {}),
		...(maxOutputTokens ? { maxOutputTokens } : {}),
	};
}

function normalizeModelCapability(model: VisionModelCapability | null | undefined): VisionModelCapability | null {
	if (!model || typeof model !== "object") return null;
	const id = typeof model.id === "string" && model.id.trim() ? model.id.trim() : "";
	if (!id) return null;
	const provider = typeof model.provider === "string" && model.provider.trim() ? model.provider.trim() : undefined;
	const contextWindow = positiveInt(model.contextWindow);
	const maxOutputTokens = positiveInt(model.maxOutputTokens);
	return {
		...(provider ? { provider } : {}),
		id,
		supportsImages: model.supportsImages === true,
		...(contextWindow ? { contextWindow } : {}),
		...(maxOutputTokens ? { maxOutputTokens } : {}),
	};
}

export function normalizeCapabilities(raw: HostVisionCapabilities | null | undefined): NormalizedCapabilities {
	const activeModel = raw?.activeModel ? normalizeModelCapability(raw.activeModel) : null;
	const candidates: VisionModelCapability[] = [];
	const seen = new Set<string>();
	for (const candidate of raw?.visionCandidates ?? []) {
		const normalized = normalizeModelCapability(candidate);
		if (!normalized || !normalized.supportsImages) continue;
		const key = `${normalized.provider ?? ""}/${normalized.id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		candidates.push(normalized);
		if (candidates.length >= MAX_VISION_CANDIDATES) break;
	}
	const directAvailable =
		typeof raw?.directAvailable === "boolean"
			? raw.directAvailable
			: Boolean(activeModel?.supportsImages);
	const fallbackAvailable =
		typeof raw?.fallbackAvailable === "boolean"
			? raw.fallbackAvailable
			: candidates.length > 0;
	const contextBudgetTokens = positiveInt(raw?.contextBudgetTokens);
	return {
		activeModel,
		visionCandidates: candidates,
		directAvailable,
		fallbackAvailable,
		...(contextBudgetTokens !== undefined ? { contextBudgetTokens } : {}),
	};
}

export function planVisionRoute(capabilities: NormalizedCapabilities): VisionRoutePlan {
	const active = capabilities.activeModel;
	const activeSupports = Boolean(active?.supportsImages);
	const canFallback = capabilities.fallbackAvailable && capabilities.visionCandidates.length > 0;
	const fallbackTarget = canFallback ? capabilities.visionCandidates[0]! : null;

	if (active && activeSupports && capabilities.directAvailable) {
		return {
			mode: "direct",
			canAnalyze: true,
			reason: "direct_vision",
			activeModel: active,
			activeModelSupportsImages: true,
			target: active,
			fallbackAvailable: capabilities.fallbackAvailable,
			visionCandidates: [...capabilities.visionCandidates],
			degradation: null,
		};
	}

	if (canFallback) {
		return {
			mode: "fallback",
			canAnalyze: true,
			reason: "vision_agent_fallback",
			activeModel: active,
			activeModelSupportsImages: activeSupports,
			target: fallbackTarget,
			fallbackAvailable: true,
			visionCandidates: [...capabilities.visionCandidates],
			degradation: null,
		};
	}

	let code: VisionReason;
	let message: string;
	if (!active) {
		if (capabilities.visionCandidates.length > 0) {
			code = "vision_fallback_unavailable";
			message = "Vision-capable candidates exist, but the Host reports no fallback vision adapter.";
		} else {
			code = "no_active_model";
			message = "No active model is available and no vision fallback candidate exists.";
		}
	} else if (activeSupports) {
		code = "direct_adapter_unavailable";
		message = `Active model ${modelLabel(active)} supports images, but the Host provides no direct vision adapter.`;
	} else if (capabilities.visionCandidates.length > 0) {
		code = "vision_fallback_unavailable";
		message = `Active model ${modelLabel(active)} cannot accept images and the Host provides no fallback vision adapter.`;
	} else {
		code = "model_lacks_image_input";
		message = `Active model ${modelLabel(active)} does not support image input and no vision fallback candidate is available.`;
	}

	return {
		mode: "unavailable",
		canAnalyze: false,
		reason: code,
		activeModel: active,
		activeModelSupportsImages: activeSupports,
		target: null,
		fallbackAvailable: capabilities.fallbackAvailable,
		visionCandidates: [...capabilities.visionCandidates],
		degradation: { code, message },
	};
}

export interface ImageMetadata {
	mimeType: SupportedImageMime;
	format: "png" | "jpeg" | "webp" | "gif";
	bytes: number;
	width?: number;
	height?: number;
	name?: string;
}

export interface ValidatedImage extends ImageMetadata {
	/** Normalized base64 payload (no data URL prefix, no whitespace). */
	data: string;
}

export type ImageValidationReason =
	| "missing_image"
	| "malformed_data_url"
	| "malformed_base64"
	| "unsupported_mime"
	| "mime_mismatch"
	| "malformed_image"
	| "image_too_large"
	| "invalid_metadata";

export type ImageValidationResult =
	| { ok: true; image: ValidatedImage }
	| { ok: false; reason: ImageValidationReason; message: string };

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const SUPPORTED_IMAGE_MIME_SET: ReadonlySet<string> = new Set(SUPPORTED_IMAGE_MIMES);
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_DECODE = (() => {
	const table = new Int16Array(128).fill(-1);
	for (let index = 0; index < BASE64_ALPHABET.length; index++) {
		table[BASE64_ALPHABET.charCodeAt(index)] = index;
	}
	return table;
})();

function failImage(reason: ImageValidationReason, message: string): ImageValidationResult {
	return { ok: false, reason, message };
}

function normalizeMime(value: string): string {
	const normalized = value.trim().toLowerCase();
	return normalized === "image/jpg" ? "image/jpeg" : normalized;
}

function splitDataUrl(value: string): { ok: true; mime?: string; payload: string } | { ok: false; message: string } {
	const comma = value.indexOf(",");
	if (comma < 0) return { ok: false, message: "Image data URL is missing its comma separator" };
	const header = value.slice(0, comma);
	const payload = value.slice(comma + 1);
	if (!/^data:/i.test(header)) return { ok: false, message: "Image data URL must start with data:" };
	const parts = header.slice(5).split(";");
	const mime = parts.shift()?.trim().toLowerCase();
	const isBase64 = parts.some(part => part.trim().toLowerCase() === "base64");
	if (!isBase64) return { ok: false, message: "Image data URL must declare ;base64" };
	return { ok: true, mime: mime || undefined, payload };
}

/** Decode at most `maxBytes` from the start of a validated base64 string. */
function decodeBase64Prefix(payload: string, maxBytes: number): Uint8Array {
	const out: number[] = [];
	let buffer = 0;
	let bits = 0;
	const limit = Math.min(payload.length, Math.ceil(maxBytes / 3) * 4);
	for (let index = 0; index < limit; index++) {
		const code = payload.charCodeAt(index);
		if (code === 61) break; // '='
		const value = code < 128 ? BASE64_DECODE[code]! : -1;
		if (value < 0) break;
		buffer = (buffer << 6) | value;
		bits += 6;
		if (bits >= 8) {
			bits -= 8;
			out.push((buffer >> bits) & 0xff);
			buffer &= (1 << bits) - 1;
			if (out.length >= maxBytes) break;
		}
	}
	return Uint8Array.from(out);
}

function ascii(bytes: Uint8Array, start: number, length: number): string {
	let out = "";
	for (let index = 0; index < length; index++) out += String.fromCharCode(bytes[start + index]!);
	return out;
}

function readUInt16LE(bytes: Uint8Array, offset: number): number {
	return bytes[offset]! | (bytes[offset + 1]! << 8);
}

function readUInt32BE(bytes: Uint8Array, offset: number): number {
	return (
		((bytes[offset]! << 24) | (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!) >>> 0
	);
}

function readUIntLE(bytes: Uint8Array, offset: number, length: number): number {
	let value = 0;
	for (let index = 0; index < length; index++) value += bytes[offset + index]! * 2 ** (8 * index);
	return value;
}

interface SniffedImage {
	format: "png" | "jpeg" | "webp" | "gif";
	mimeType: SupportedImageMime;
	width?: number;
	height?: number;
}

function sniffImage(prefix: Uint8Array): SniffedImage | undefined {
	const length = prefix.length;

	if (length >= 8 && PNG_SIGNATURE.every((byte, index) => prefix[index] === byte)) {
		if (length < 24 || ascii(prefix, 12, 4) !== "IHDR") return undefined;
		const width = readUInt32BE(prefix, 16);
		const height = readUInt32BE(prefix, 20);
		if (width <= 0 || height <= 0) return undefined;
		return { format: "png", mimeType: "image/png", width, height };
	}

	if (length >= 3 && prefix[0] === 0xff && prefix[1] === 0xd8 && prefix[2] === 0xff) {
		return { format: "jpeg", mimeType: "image/jpeg" };
	}

	if (length >= 10) {
		const header = ascii(prefix, 0, 6);
		if (header === "GIF87a" || header === "GIF89a") {
			const width = readUInt16LE(prefix, 6);
			const height = readUInt16LE(prefix, 8);
			if (width <= 0 || height <= 0) return undefined;
			return { format: "gif", mimeType: "image/gif", width, height };
		}
	}

	if (length >= 12 && ascii(prefix, 0, 4) === "RIFF" && ascii(prefix, 8, 4) === "WEBP") {
		let width: number | undefined;
		let height: number | undefined;
		if (length >= 16) {
			const fourcc = ascii(prefix, 12, 4);
			if (fourcc === "VP8X" && length >= 30) {
				width = 1 + readUIntLE(prefix, 24, 3);
				height = 1 + readUIntLE(prefix, 27, 3);
			} else if (fourcc === "VP8 " && length >= 30) {
				if (prefix[23] === 0x9d && prefix[24] === 0x01 && prefix[25] === 0x2a) {
					width = readUInt16LE(prefix, 26) & 0x3fff;
					height = readUInt16LE(prefix, 28) & 0x3fff;
				}
			} else if (fourcc === "VP8L" && length >= 25) {
				if (prefix[20] === 0x2f) {
					const bits = readUIntLE(prefix, 21, 4);
					width = (bits & 0x3fff) + 1;
					height = ((bits >>> 14) & 0x3fff) + 1;
				}
			}
		}
		if (width !== undefined && (width <= 0 || height === undefined || height <= 0)) return undefined;
		return { format: "webp", mimeType: "image/webp", width, height };
	}

	return undefined;
}

/**
 * Validate a bounded image attachment. Accepts `image.data` (base64) or
 * `image.dataUrl` / data-URL `image.data`, plus optional metadata that must be
 * consistent with the decoded header when supplied.
 */
export function validateImageAttachment(input: unknown, limits: VisionLimits = DEFAULT_LIMITS): ImageValidationResult {
	if (input === null || typeof input !== "object" || Array.isArray(input)) {
		return failImage("missing_image", "image attachment must be an object containing base64 data or a data URL");
	}
	const rawDataUrl = "dataUrl" in input ? input.dataUrl : undefined;
	const rawData = "data" in input ? input.data : undefined;
	const rawMimeType = "mimeType" in input ? input.mimeType : undefined;
	const rawWidth = "width" in input ? input.width : undefined;
	const rawHeight = "height" in input ? input.height : undefined;
	const rawBytes = "bytes" in input ? input.bytes : undefined;
	const rawName = "name" in input ? input.name : undefined;

	if (rawDataUrl !== undefined && typeof rawDataUrl !== "string") {
		return failImage("invalid_metadata", "image.dataUrl must be a string");
	}
	if (rawData !== undefined && typeof rawData !== "string") {
		return failImage("invalid_metadata", "image.data must be a string");
	}
	if (rawMimeType !== undefined && typeof rawMimeType !== "string") {
		return failImage("invalid_metadata", "image.mimeType must be a string");
	}

	let declaredMime =
		typeof rawMimeType === "string" && rawMimeType.trim() ? normalizeMime(rawMimeType) : undefined;

	const dataUrlValue = typeof rawDataUrl === "string" ? rawDataUrl.trim() : "";
	const dataValue = typeof rawData === "string" ? rawData.trim() : "";
	const candidate = dataUrlValue || dataValue;
	if (!candidate) {
		return failImage("missing_image", "image.data or image.dataUrl must contain base64 image bytes");
	}

	let payload: string;
	let urlMime: string | undefined;
	if (/^data:/i.test(candidate)) {
		const parsed = splitDataUrl(candidate);
		if (!parsed.ok) return failImage("malformed_data_url", parsed.message);
		payload = parsed.payload;
		urlMime = parsed.mime;
	} else if (dataUrlValue) {
		return failImage("malformed_data_url", "image.dataUrl must be a data:<mime>;base64,... URL");
	} else {
		payload = candidate;
	}

	if (urlMime !== undefined) {
		const normalizedUrlMime = normalizeMime(urlMime);
		if (declaredMime !== undefined && declaredMime !== normalizedUrlMime) {
			return failImage(
				"mime_mismatch",
				`image.mimeType (${declaredMime}) does not match the data URL MIME (${normalizedUrlMime})`,
			);
		}
		declaredMime = normalizedUrlMime;
	}

	if (declaredMime !== undefined && !SUPPORTED_IMAGE_MIME_SET.has(declaredMime)) {
		return failImage(
			"unsupported_mime",
			`Unsupported image MIME type "${declaredMime}". Supported: ${SUPPORTED_IMAGE_MIMES.join(", ")}`,
		);
	}

	const maxEncodedChars = Math.ceil(limits.maxImageBytes / 3) * 4;
	if (payload.length > maxEncodedChars + 64 * 1024) {
		return failImage("image_too_large", `Image payload exceeds the ${limits.maxImageBytes}-byte limit`);
	}
	const compact = payload.replace(/\s+/g, "");
	if (compact.length === 0) return failImage("malformed_base64", "Image base64 payload is empty");
	if (compact.length > maxEncodedChars) {
		return failImage("image_too_large", `Image payload exceeds the ${limits.maxImageBytes}-byte limit`);
	}
	if (!BASE64_RE.test(compact)) return failImage("malformed_base64", "Image payload is not valid base64");
	if (compact.length % 4 === 1) {
		return failImage("malformed_base64", "Image base64 payload has an invalid length");
	}
	if (compact.includes("=") && compact.length % 4 !== 0) {
		return failImage("malformed_base64", "Image base64 payload has invalid padding");
	}
	const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
	const byteLength = Math.floor((compact.length * 3) / 4) - padding;
	if (byteLength <= 0) return failImage("malformed_base64", "Image payload decodes to zero bytes");
	if (byteLength > limits.maxImageBytes) {
		return failImage("image_too_large", `Image payload (${byteLength} bytes) exceeds the ${limits.maxImageBytes}-byte limit`);
	}

	if (rawBytes !== undefined) {
		if (
			typeof rawBytes !== "number" ||
			!Number.isFinite(rawBytes) ||
			rawBytes < 0 ||
			!Number.isInteger(rawBytes)
		) {
			return failImage("invalid_metadata", "image.bytes must be a non-negative integer");
		}
		if (rawBytes > limits.maxImageBytes) {
			return failImage("image_too_large", `image.bytes (${rawBytes}) exceeds the ${limits.maxImageBytes}-byte limit`);
		}
		if (rawBytes !== byteLength) {
			return failImage(
				"invalid_metadata",
				`image.bytes (${rawBytes}) does not match the decoded payload size (${byteLength})`,
			);
		}
	}

	const sniffed = sniffImage(decodeBase64Prefix(compact, 48));
	if (!sniffed) {
		if (declaredMime) {
			return failImage("malformed_image", `Image bytes do not match a supported image header (${declaredMime})`);
		}
		return failImage(
			"unsupported_mime",
			`Image format is not recognized. Supported: ${SUPPORTED_IMAGE_MIMES.join(", ")}`,
		);
	}
	if (declaredMime !== undefined && declaredMime !== sniffed.mimeType) {
		return failImage(
			"mime_mismatch",
			`image.mimeType (${declaredMime}) does not match the detected ${sniffed.format} payload`,
		);
	}
	const mimeType = sniffed.mimeType;

	const readDimension = (
		label: "width" | "height",
		value: unknown,
	):
		| { ok: true; value?: number }
		| { ok: false; reason: "invalid_metadata" | "image_too_large"; message: string } => {
		if (value === undefined || value === null) return { ok: true };
		if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
			return { ok: false, reason: "invalid_metadata", message: `image.${label} must be a positive integer` };
		}
		if (value > limits.maxImageDimension) {
			return {
				ok: false,
				reason: "image_too_large",
				message: `image.${label} (${value}px) exceeds the ${limits.maxImageDimension}px limit`,
			};
		}
		return { ok: true, value };
	};
	const suppliedWidth = readDimension("width", rawWidth);
	if (!suppliedWidth.ok) return failImage(suppliedWidth.reason, suppliedWidth.message);
	const suppliedHeight = readDimension("height", rawHeight);
	if (!suppliedHeight.ok) return failImage(suppliedHeight.reason, suppliedHeight.message);
	if ((suppliedWidth.value !== undefined) !== (suppliedHeight.value !== undefined)) {
		return failImage("invalid_metadata", "image.width and image.height must be supplied together");
	}

	let width = sniffed.width;
	let height = sniffed.height;
	if (suppliedWidth.value !== undefined && suppliedHeight.value !== undefined) {
		if (width !== undefined && width !== suppliedWidth.value) {
			return failImage(
				"invalid_metadata",
				`image.width (${suppliedWidth.value}) does not match the detected width (${width})`,
			);
		}
		if (height !== undefined && height !== suppliedHeight.value) {
			return failImage(
				"invalid_metadata",
				`image.height (${suppliedHeight.value}) does not match the detected height (${height})`,
			);
		}
		width = suppliedWidth.value;
		height = suppliedHeight.value;
	}

	if (width !== undefined && height !== undefined) {
		if (width > limits.maxImageDimension || height > limits.maxImageDimension) {
			return failImage(
				"image_too_large",
				`Image dimensions (${width}x${height}) exceed the ${limits.maxImageDimension}px limit`,
			);
		}
		if (width * height > limits.maxImagePixels) {
			return failImage(
				"image_too_large",
				`Image pixel count (${width * height}) exceeds the ${limits.maxImagePixels} pixel limit`,
			);
		}
	}

	if (rawName !== undefined && typeof rawName !== "string") {
		return failImage("invalid_metadata", "image.name must be a string");
	}
	const name =
		typeof rawName === "string" && rawName.trim() ? rawName.trim().slice(0, 200) : undefined;

	const image: ValidatedImage = {
		data: compact,
		mimeType,
		format: sniffed.format,
		bytes: byteLength,
		...(width !== undefined && height !== undefined ? { width, height } : {}),
		...(name !== undefined ? { name } : {}),
	};
	return { ok: true, image };
}

export function estimateTextTokens(text: string): number {
	return text.length === 0 ? 0 : Math.ceil(text.length / CHARS_PER_TOKEN);
}

export function estimateImageTokens(image: { width?: number; height?: number } | null | undefined): number {
	const width = positiveInt(image?.width);
	const height = positiveInt(image?.height);
	if (width === undefined || height === undefined) return DEFAULT_IMAGE_TOKENS;
	const raw = Math.ceil((width * height) / PIXELS_PER_TOKEN);
	return Math.max(MIN_IMAGE_TOKENS, Math.min(MAX_IMAGE_TOKENS, raw));
}

export function resolveContextBudget(
	model: VisionModelCapability | null | undefined,
	hostBudget: number | undefined,
	limits: VisionLimits,
): number {
	let budget = limits.contextBudgetTokens;
	const host = positiveInt(hostBudget);
	if (host !== undefined) budget = Math.min(budget, host);
	const window = positiveInt(model?.contextWindow);
	if (window !== undefined) budget = Math.min(budget, window);
	return Math.max(1, budget);
}

export interface RequestBudget {
	route: "direct" | "fallback";
	contextBudgetTokens: number;
	estimatedInputTokens: number;
	maxOutputTokens: number;
	maxDescriptionChars: number;
}

export type BudgetResult =
	| { ok: true; budget: RequestBudget }
	| {
			ok: false;
			reason: "prompt_budget_exceeded" | "context_budget_exceeded";
			message: string;
			contextBudgetTokens: number;
			estimatedInputTokens: number;
	  };

export function resolveRequestBudget(input: {
	prompt: string;
	route: "direct" | "fallback";
	image?: ImageMetadata | null;
	plan: VisionRoutePlan;
	capabilities: NormalizedCapabilities;
	limits: VisionLimits;
}): BudgetResult {
	const { prompt, route, image, plan, capabilities, limits } = input;
	const promptTokens = estimateTextTokens(prompt);

	if (route === "direct") {
		const target = plan.activeModel;
		if (!target) {
			return {
				ok: false,
				reason: "context_budget_exceeded",
				message: "No active model is available for the direct vision budget.",
				contextBudgetTokens: 0,
				estimatedInputTokens: promptTokens,
			};
		}
		const contextBudgetTokens = resolveContextBudget(target, capabilities.contextBudgetTokens, limits);
		const estimatedInputTokens = promptTokens + estimateImageTokens(image) + REQUEST_OVERHEAD_TOKENS;
		const remaining = contextBudgetTokens - estimatedInputTokens;
		if (remaining < MIN_OUTPUT_TOKENS) {
			return {
				ok: false,
				reason: "context_budget_exceeded",
				message: `Estimated input (${estimatedInputTokens} tokens) plus output reserve exceeds the ${contextBudgetTokens}-token context budget.`,
				contextBudgetTokens,
				estimatedInputTokens,
			};
		}
		const configuredCap = positiveInt(target.maxOutputTokens) ?? limits.maxOutputTokens;
		const maxOutputTokens = Math.max(1, Math.min(limits.maxOutputTokens, configuredCap, remaining));
		return {
			ok: true,
			budget: {
				route,
				contextBudgetTokens,
				estimatedInputTokens,
				maxOutputTokens,
				maxDescriptionChars: limits.maxDescriptionChars,
			},
		};
	}

	const target = plan.target;
	if (!target) {
		return {
			ok: false,
			reason: "context_budget_exceeded",
			message: "No fallback vision target is available for the request budget.",
			contextBudgetTokens: 0,
			estimatedInputTokens: promptTokens,
		};
	}
	const contextBudgetTokens = resolveContextBudget(target, capabilities.contextBudgetTokens, limits);
	const estimatedInputTokens = promptTokens + estimateImageTokens(image) + REQUEST_OVERHEAD_TOKENS;
	const remaining = contextBudgetTokens - estimatedInputTokens;
	if (remaining < MIN_OUTPUT_TOKENS) {
		return {
			ok: false,
			reason: "context_budget_exceeded",
			message: `Estimated vision input (${estimatedInputTokens} tokens) plus output reserve exceeds the ${contextBudgetTokens}-token context budget.`,
			contextBudgetTokens,
			estimatedInputTokens,
		};
	}
	const configuredCap = positiveInt(target.maxOutputTokens) ?? limits.maxOutputTokens;
	const maxOutputTokens = Math.max(1, Math.min(limits.maxOutputTokens, configuredCap, remaining));

	let maxDescriptionChars = limits.maxDescriptionChars;
	const active = plan.activeModel;
	if (active) {
		const activeBudget = resolveContextBudget(active, capabilities.contextBudgetTokens, limits);
		const allowedDescriptionTokens = activeBudget - REQUEST_OVERHEAD_TOKENS - MIN_OUTPUT_TOKENS;
		if (allowedDescriptionTokens <= 0) {
			return {
				ok: false,
				reason: "context_budget_exceeded",
				message: `Active text model ${modelLabel(active)} has no room for a fallback description within its ${activeBudget}-token context budget.`,
				contextBudgetTokens: activeBudget,
				estimatedInputTokens,
			};
		}
		maxDescriptionChars = Math.min(maxDescriptionChars, allowedDescriptionTokens * CHARS_PER_TOKEN);
	}

	return {
		ok: true,
		budget: {
			route,
			contextBudgetTokens,
			estimatedInputTokens,
			maxOutputTokens,
			maxDescriptionChars: Math.max(1, maxDescriptionChars),
		},
	};
}

export interface VisionStatus {
	plugin: typeof PLUGIN_ID;
	activeModel: VisionModelCapability | null;
	route: VisionRoutePlan;
	limits: VisionLimits & { effectiveContextBudgetTokens: number };
	supportedMimeTypes: readonly SupportedImageMime[];
	capabilities: {
		imageAnalysis: boolean;
		visionFallback: boolean;
		computerUse: false;
		screenControl: false;
		networkAccess: false;
		credentialsRequired: false;
	};
	visualFactsAvailable: false;
	message: string;
	error?: string;
}

export async function getVisionStatus(
	adapter: VisionHostAdapter,
	options: { limits?: VisionLimitsInput } = {},
): Promise<VisionStatus> {
	const limits = resolveLimits(options.limits);
	let normalized = normalizeCapabilities(undefined);
	let error: string | undefined;

	if (!adapter || typeof adapter.capabilities !== "function") {
		error = "Host vision adapter is unavailable";
	} else {
		try {
			normalized = normalizeCapabilities(await adapter.capabilities());
		} catch (caught) {
			error = errorMessage(caught);
		}
	}

	const plan = planVisionRoute(normalized);
	const budgetModel = plan.mode === "fallback" ? plan.target : plan.activeModel;
	const effectiveContextBudgetTokens = resolveContextBudget(
		budgetModel ?? plan.activeModel,
		normalized.contextBudgetTokens,
		limits,
	);
	const status: VisionStatus = {
		plugin: PLUGIN_ID,
		activeModel: plan.activeModel,
		route: plan,
		limits: { ...limits, effectiveContextBudgetTokens },
		supportedMimeTypes: [...SUPPORTED_IMAGE_MIMES],
		capabilities: {
			imageAnalysis: true,
			visionFallback: plan.fallbackAvailable && plan.visionCandidates.length > 0,
			computerUse: false,
			screenControl: false,
			networkAccess: false,
			credentialsRequired: false,
		},
		visualFactsAvailable: false,
		message: error
			? `Vision status metadata could not be read from the Host adapter: ${error}. No visual facts are asserted.`
			: "Vision status and routing plan only; no image was analyzed and no visual facts are asserted.",
	};
	if (error) status.error = error;
	return status;
}

export interface VisionAnalysisResult {
	status: "completed" | "degraded" | "invalid_attachment" | "cancelled" | "failed";
	route: "direct" | "fallback" | "none";
	reason: VisionReason;
	/** True only when a vision model/agent produced non-empty analysis text. */
	visualFactsAvailable: boolean;
	/** Vision-produced text; null unless visualFactsAvailable is true. */
	analysis: string | null;
	/** Bounded text description safe to feed a text-only model; null unless completed. */
	description: string | null;
	image: ImageMetadata | null;
	target: VisionModelCapability | null;
	model: string | null;
	plan: VisionRoutePlan | null;
	truncated: boolean;
	message: string;
	usage?: VisionUsage;
}

export interface AnalyzeVisionOptions {
	adapter: VisionHostAdapter;
	signal?: AbortSignal;
	limits?: VisionLimitsInput;
}

type AbortRaceResult<T> = { aborted: true } | { aborted: false; value: T };

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<AbortRaceResult<T>> {
	if (!signal) return promise.then(value => ({ aborted: false as const, value }));
	if (signal.aborted) {
		promise.catch(() => {});
		return Promise.resolve({ aborted: true as const });
	}
	const { promise: result, resolve, reject } = Promise.withResolvers<AbortRaceResult<T>>();
	let settled = false;
	const cleanup = () => signal.removeEventListener("abort", onAbort);
	const onAbort = () => {
		if (settled) return;
		settled = true;
		cleanup();
		promise.catch(() => {});
		resolve({ aborted: true });
	};
	signal.addEventListener("abort", onAbort, { once: true });
	promise.then(
		value => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve({ aborted: false, value });
		},
		error => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(error);
		},
	);
	return result;
}

function errorMessage(error: unknown): string {
	if (error instanceof Error) {
		const message = error.message || error.name;
		return message.slice(0, 300);
	}
	if (typeof error === "string") return error.slice(0, 300);
	return "unknown error";
}

function noFactsMessage(reason: VisionReason, detail: string): string {
	const trimmed = detail.trim();
	return `Vision analysis not completed (${reason}): ${trimmed}${trimmed.endsWith(".") ? "" : "."} No visual facts are asserted.`;
}

function clampText(text: string, maxChars: number): { text: string; truncated: boolean } {
	if (text.length <= maxChars) return { text, truncated: false };
	const marker = "\n…[truncated]";
	if (maxChars <= marker.length) return { text: text.slice(0, maxChars), truncated: true };
	return { text: text.slice(0, maxChars - marker.length) + marker, truncated: true };
}

function routeFromPlan(plan: VisionRoutePlan | null): VisionAnalysisResult["route"] {
	return plan && (plan.mode === "direct" || plan.mode === "fallback") ? plan.mode : "none";
}

function imageMetadataOf(image: ValidatedImage): ImageMetadata {
	return {
		mimeType: image.mimeType,
		format: image.format,
		bytes: image.bytes,
		...(image.width !== undefined && image.height !== undefined
			? { width: image.width, height: image.height }
			: {}),
		...(image.name !== undefined ? { name: image.name } : {}),
	};
}

function cancelledResult(image: ImageMetadata | null, plan: VisionRoutePlan | null): VisionAnalysisResult {
	return {
		status: "cancelled",
		route: routeFromPlan(plan),
		reason: "cancelled",
		visualFactsAvailable: false,
		analysis: null,
		description: null,
		image,
		target: plan?.target ?? null,
		model: null,
		plan,
		truncated: false,
		message: noFactsMessage("cancelled", "The request was cancelled before a vision result was produced."),
	};
}

function failedAdapterResult(
	reason: "adapter_unavailable" | "adapter_error",
	detail: string,
	image: ImageMetadata | null,
	plan: VisionRoutePlan | null,
): VisionAnalysisResult {
	return {
		status: "failed",
		route: routeFromPlan(plan),
		reason,
		visualFactsAvailable: false,
		analysis: null,
		description: null,
		image,
		target: plan?.target ?? null,
		model: null,
		plan,
		truncated: false,
		message: noFactsMessage(reason, detail),
	};
}

function degradedResult(
	reason: VisionReason,
	detail: string,
	image: ImageMetadata | null,
	plan: VisionRoutePlan | null,
): VisionAnalysisResult {
	return {
		status: "degraded",
		route: routeFromPlan(plan),
		reason,
		visualFactsAvailable: false,
		analysis: null,
		description: null,
		image,
		target: plan?.target ?? null,
		model: null,
		plan,
		truncated: false,
		message: noFactsMessage(reason, detail),
	};
}

function normalizeUsage(value: unknown): VisionUsage | undefined {
	if (!value || typeof value !== "object") return undefined;
	const inputTokens = "inputTokens" in value ? nonNegativeInt(value.inputTokens) : undefined;
	const outputTokens = "outputTokens" in value ? nonNegativeInt(value.outputTokens) : undefined;
	if (inputTokens === undefined && outputTokens === undefined) return undefined;
	return {
		...(inputTokens !== undefined ? { inputTokens } : {}),
		...(outputTokens !== undefined ? { outputTokens } : {}),
	};
}

function resolvePrompt(
	input: unknown,
	limits: VisionLimits,
): { ok: true; prompt: string } | { ok: false; reason: "prompt_budget_exceeded" | "invalid_metadata"; message: string } {
	if (input === undefined || input === null) return { ok: true, prompt: DEFAULT_PROMPT };
	if (typeof input !== "string") {
		return { ok: false, reason: "invalid_metadata", message: "prompt must be a string" };
	}
	const trimmed = input.trim();
	const prompt = trimmed.length > 0 ? trimmed : DEFAULT_PROMPT;
	if (prompt.length > limits.maxPromptChars) {
		return {
			ok: false,
			reason: "prompt_budget_exceeded",
			message: `Prompt length (${prompt.length} chars) exceeds the ${limits.maxPromptChars}-character prompt budget.`,
		};
	}
	return { ok: true, prompt };
}

/**
 * Route and execute one bounded image-analysis request through the Host adapter.
 * Non-completed outcomes always carry `visualFactsAvailable: false` with
 * `analysis`/`description` set to null.
 */
export async function analyzeVisionRequest(
	input: unknown,
	options: AnalyzeVisionOptions,
): Promise<VisionAnalysisResult> {
	const limits = resolveLimits(options?.limits);
	const signal = options?.signal;
	const body = input !== null && typeof input === "object" ? input : undefined;
	const rawPrompt = body && "prompt" in body ? body.prompt : undefined;
	const rawImage = body && "image" in body ? body.image : undefined;

	if (signal?.aborted) return cancelledResult(null, null);

	const promptResult = resolvePrompt(rawPrompt, limits);
	if (!promptResult.ok) {
		return degradedResult(promptResult.reason, promptResult.message, null, null);
	}
	const prompt = promptResult.prompt;

	const validation = validateImageAttachment(rawImage, limits);
	if (!validation.ok) {
		return {
			status: "invalid_attachment",
			route: "none",
			reason: validation.reason,
			visualFactsAvailable: false,
			analysis: null,
			description: null,
			image: null,
			target: null,
			model: null,
			plan: null,
			truncated: false,
			message: noFactsMessage(validation.reason, validation.message),
		};
	}
	const image = validation.image;
	const metadata = imageMetadataOf(image);

	const adapter = options?.adapter;
	if (!adapter || typeof adapter.capabilities !== "function" || typeof adapter.analyze !== "function") {
		return failedAdapterResult(
			"adapter_unavailable",
			"The Host vision adapter is unavailable or incomplete.",
			metadata,
			null,
		);
	}

	let rawCapabilities: HostVisionCapabilities;
	try {
		const raced = await raceWithAbort(
			Promise.resolve().then(() => adapter.capabilities()),
			signal,
		);
		if (raced.aborted) return cancelledResult(metadata, null);
		rawCapabilities = raced.value;
	} catch (caught) {
		if (signal?.aborted) return cancelledResult(metadata, null);
		return failedAdapterResult(
			"adapter_error",
			`Host capability lookup failed: ${errorMessage(caught)}`,
			metadata,
			null,
		);
	}

	const capabilities = normalizeCapabilities(rawCapabilities);
	const plan = planVisionRoute(capabilities);
	if (plan.mode === "unavailable") {
		return degradedResult(
			plan.reason,
			plan.degradation?.message ?? "No vision route is available.",
			metadata,
			plan,
		);
	}

	const budgetResult = resolveRequestBudget({
		prompt,
		route: plan.mode,
		image: metadata,
		plan,
		capabilities,
		limits,
	});
	if (!budgetResult.ok) {
		return degradedResult(budgetResult.reason, budgetResult.message, metadata, plan);
	}
	const budget = budgetResult.budget;

	const request: VisionAnalysisRequest = {
		route: plan.mode,
		...(plan.target
			? { model: { ...(plan.target.provider ? { provider: plan.target.provider } : {}), id: plan.target.id } }
			: {}),
		prompt,
		image: {
			mimeType: image.mimeType,
			format: image.format,
			data: image.data,
			bytes: image.bytes,
			...(image.width !== undefined && image.height !== undefined
				? { width: image.width, height: image.height }
				: {}),
			...(image.name !== undefined ? { name: image.name } : {}),
		},
		maxOutputTokens: budget.maxOutputTokens,
		maxDescriptionChars: budget.maxDescriptionChars,
		...(signal ? { signal } : {}),
	};

	let response: VisionAnalysisResponse;
	try {
		const raced = await raceWithAbort(
			Promise.resolve().then(() => adapter.analyze(request)),
			signal,
		);
		if (raced.aborted) return cancelledResult(metadata, plan);
		response = raced.value;
	} catch (caught) {
		if (signal?.aborted) return cancelledResult(metadata, plan);
		return failedAdapterResult(
			"adapter_error",
			`Host vision adapter failed: ${errorMessage(caught)}`,
			metadata,
			plan,
		);
	}

	let rawText = "";
	if (response && typeof response === "object" && typeof response.text === "string") {
		rawText = response.text.trim();
	}
	if (!rawText) {
		return degradedResult(
			"empty_vision_result",
			"The Host vision adapter returned no usable text.",
			metadata,
			plan,
		);
	}

	const clamped = clampText(rawText, Math.max(1, budget.maxDescriptionChars));
	const modelName =
		response && typeof response.model === "string" && response.model.trim()
			? response.model.trim().slice(0, 200)
			: modelLabel(plan.target);
	const usage = normalizeUsage(response?.usage);

	return {
		status: "completed",
		route: plan.mode,
		reason: plan.mode === "direct" ? "direct_vision" : "vision_agent_fallback",
		visualFactsAvailable: true,
		analysis: clamped.text,
		description: clamped.text,
		image: metadata,
		target: plan.target,
		model: modelName,
		plan,
		truncated: clamped.truncated,
		message:
			plan.mode === "direct"
				? `Image analyzed by the direct vision model (${modelName}).`
				: `Image described by the fallback vision agent (${modelName}); text description for a text-only model.`,
		...(usage ? { usage } : {}),
	};
}
