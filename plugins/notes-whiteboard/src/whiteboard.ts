import {
	hasControlCharacters,
	isPlainObject,
	isValidEntityId,
	isValidTimestamp,
	utf8ByteLength,
} from "./common.ts";
import { NotesWhiteboardError, errorMessage } from "./errors.ts";

export const WHITEBOARD_SCHEMA_VERSION = 1 as const;
export const EXCALIDRAW_VERSION = 2 as const;
export const DEFAULT_SCENE_SOURCE = "zeta-notes-whiteboard";

export const MAX_SCENE_BYTES = 512 * 1024;
export const MAX_WHITEBOARD_FILE_BYTES = 1024 * 1024;
export const MAX_SCENE_ELEMENTS = 2000;
export const MAX_SCENE_COORDINATE = 1_000_000;
export const MAX_SCENE_POINTS = 4096;
export const MAX_SCENE_TEXT_LENGTH = 10_000;
export const MAX_SCENE_FILES = 64;
export const MAX_SCENE_FILE_DATA_LENGTH = 256 * 1024;
export const MAX_WHITEBOARD_TITLE_LENGTH = 200;
export const MAX_JSON_DEPTH = 8;

export const WHITEBOARD_ELEMENT_TYPES = [
	"rectangle",
	"ellipse",
	"diamond",
	"line",
	"arrow",
	"text",
	"freedraw",
	"image",
	"frame",
] as const;

export type WhiteboardElementType = (typeof WHITEBOARD_ELEMENT_TYPES)[number];
const ELEMENT_TYPE_SET: Readonly<Record<string, true>> = Object.fromEntries(
	WHITEBOARD_ELEMENT_TYPES.map(type => [type, true]),
);

export interface WhiteboardElement {
	id: string;
	type: WhiteboardElementType;
	x: number;
	y: number;
	width: number;
	height: number;
	[key: string]: unknown;
}

export interface WhiteboardScene {
	type: "excalidraw";
	version: 2;
	source: string;
	elements: WhiteboardElement[];
	appState: Record<string, unknown>;
	files: Record<string, unknown>;
}

export interface SceneBounds {
	minX: number;
	minY: number;
	maxX: number;
	maxY: number;
	width: number;
	height: number;
}

export type SceneValidation =
	| {
			ok: true;
			scene: WhiteboardScene;
			bounds: SceneBounds;
			elementCount: number;
			bytes: number;
	  }
	| { ok: false; code: "INVALID_SCENE" | "SCENE_TOO_LARGE"; errors: string[] };

export interface WhiteboardDocument {
	schemaVersion: 1;
	id: string;
	title: string;
	createdAt: string;
	updatedAt: string;
	scene: WhiteboardScene;
}

export type WhiteboardDocumentValidation =
	| {
			ok: true;
			document: WhiteboardDocument;
			bounds: SceneBounds;
			elementCount: number;
			bytes: number;
	  }
	| {
			ok: false;
			code:
				| "INVALID_WHITEBOARD"
				| "WHITEBOARD_TOO_LARGE"
				| "INVALID_SCENE"
				| "SCENE_TOO_LARGE";
			errors: string[];
	  };

const FORBIDDEN_KEYS: Readonly<Record<string, true>> = {
	["__proto__"]: true,
	constructor: true,
	prototype: true,
};
const NESTED_ARRAY_LIMIT = 10_000;
const OBJECT_KEY_LIMIT = 500;
const OBJECT_KEY_LENGTH = 128;

function sanitizeJsonValue(
	value: unknown,
	depth: number,
	path: string,
	errors: string[],
): unknown {
	const start = errors.length;
	if (depth > MAX_JSON_DEPTH) {
		errors.push(`${path} is nested too deeply`);
		return undefined;
	}
	if (value === null || typeof value === "string" || typeof value === "boolean") return value;
	if (typeof value === "number") {
		if (!Number.isFinite(value)) {
			errors.push(`${path} must be a finite number`);
			return undefined;
		}
		return value;
	}
	if (Array.isArray(value)) {
		if (value.length > NESTED_ARRAY_LIMIT) {
			errors.push(`${path} has too many items`);
			return undefined;
		}
		const output: unknown[] = [];
		for (let index = 0; index < value.length; index += 1) {
			const item = sanitizeJsonValue(value[index], depth + 1, `${path}[${index}]`, errors);
			if (errors.length > start) return undefined;
			output.push(item);
		}
		return output;
	}
	if (isPlainObject(value)) {
		const keys = Object.keys(value);
		if (keys.length > OBJECT_KEY_LIMIT) {
			errors.push(`${path} has too many keys`);
			return undefined;
		}
		const output: Record<string, unknown> = {};
		for (const key of keys) {
			if (FORBIDDEN_KEYS[key] === true) {
				errors.push(`${path}.${key} is not allowed`);
				return undefined;
			}
			if (key.length === 0 || key.length > OBJECT_KEY_LENGTH || hasControlCharacters(key)) {
				errors.push(`${path} has an invalid key`);
				return undefined;
			}
			const child = sanitizeJsonValue(value[key], depth + 1, `${path}.${key}`, errors);
			if (errors.length > start) return undefined;
			output[key] = child;
		}
		return output;
	}
	errors.push(`${path} is not valid JSON data`);
	return undefined;
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function isWithinCoordinate(value: number): boolean {
	return value >= -MAX_SCENE_COORDINATE && value <= MAX_SCENE_COORDINATE;
}

function failScene(
	code: "INVALID_SCENE" | "SCENE_TOO_LARGE",
	errors: string[],
): SceneValidation {
	return { ok: false, code, errors: errors.slice(0, 20) };
}

function validateElement(
	raw: unknown,
	index: number,
	seenIds: Set<string>,
	errors: string[],
): WhiteboardElement | undefined {
	const path = `elements[${index}]`;
	const start = errors.length;
	if (!isPlainObject(raw)) {
		errors.push(`${path} must be an object`);
		return undefined;
	}
	const id = raw.id;
	if (typeof id !== "string" || id.length === 0 || id.length > 128 || hasControlCharacters(id)) {
		errors.push(`${path}.id must be a non-empty string up to 128 characters`);
	} else if (seenIds.has(id)) {
		errors.push(`${path}.id duplicates "${id}"`);
	} else {
		seenIds.add(id);
	}
	const type = raw.type;
	if (typeof type !== "string" || ELEMENT_TYPE_SET[type] !== true) {
		errors.push(`${path}.type must be one of: ${WHITEBOARD_ELEMENT_TYPES.join(", ")}`);
	}
	const x = raw.x;
	const y = raw.y;
	const width = raw.width;
	const height = raw.height;
	const coordinatesValid =
		isFiniteNumber(x) &&
		isFiniteNumber(y) &&
		isFiniteNumber(width) &&
		isFiniteNumber(height) &&
		isWithinCoordinate(x) &&
		isWithinCoordinate(y) &&
		width >= 0 &&
		height >= 0 &&
		width <= MAX_SCENE_COORDINATE &&
		height <= MAX_SCENE_COORDINATE &&
		isWithinCoordinate(x + width) &&
		isWithinCoordinate(y + height);
	if (!coordinatesValid) {
		errors.push(
			`${path} x/y/width/height must be finite within ±${MAX_SCENE_COORDINATE} with non-negative width/height and in-bounds edges`,
		);
	}
	if (raw.angle !== undefined) {
		if (!isFiniteNumber(raw.angle) || Math.abs(raw.angle) > MAX_SCENE_COORDINATE) {
			errors.push(`${path}.angle must be a finite number within ±${MAX_SCENE_COORDINATE}`);
		}
	}
	if (raw.link !== undefined) {
		if (
			typeof raw.link !== "string" ||
			raw.link.length > 2048 ||
			hasControlCharacters(raw.link) ||
			/\s/.test(raw.link) ||
			!(/^(https?:|mailto:)/i.test(raw.link))
		) {
			errors.push(`${path}.link must be an http(s)/mailto URL without whitespace`);
		}
	}
	if (typeof type === "string" && (type === "line" || type === "arrow" || type === "freedraw")) {
		if (!Array.isArray(raw.points) || raw.points.length < 1 || raw.points.length > MAX_SCENE_POINTS) {
			errors.push(`${path}.points must be an array of 1..${MAX_SCENE_POINTS} [x, y] pairs`);
		} else if (isFiniteNumber(x) && isFiniteNumber(y)) {
			for (let pointIndex = 0; pointIndex < raw.points.length; pointIndex += 1) {
				const point = raw.points[pointIndex];
				if (
					!Array.isArray(point) ||
					point.length !== 2 ||
					!isFiniteNumber(point[0]) ||
					!isFiniteNumber(point[1]) ||
					!isWithinCoordinate(x + point[0]) ||
					!isWithinCoordinate(y + point[1])
				) {
					errors.push(`${path}.points[${pointIndex}] must be an in-bounds [x, y] pair`);
					break;
				}
			}
		}
	}
	if (raw.text !== undefined || type === "text") {
		if (
			typeof raw.text !== "string" ||
			raw.text.length > MAX_SCENE_TEXT_LENGTH ||
			hasControlCharacters(raw.text, { allowWhitespaceControls: true })
		) {
			errors.push(`${path}.text must be a string of at most ${MAX_SCENE_TEXT_LENGTH} characters`);
		}
	}
	if (raw.fontSize !== undefined) {
		if (!isFiniteNumber(raw.fontSize) || raw.fontSize <= 0 || raw.fontSize > 10_000) {
			errors.push(`${path}.fontSize must be a finite number in (0, 10000]`);
		}
	}
	if (errors.length > start) return undefined;
	const clean = sanitizeJsonValue(raw, 0, path, errors);
	if (errors.length > start || !isPlainObject(clean)) return undefined;
	return clean as WhiteboardElement;
}

function validateFiles(raw: unknown, errors: string[]): Record<string, unknown> {
	const start = errors.length;
	if (!isPlainObject(raw)) {
		errors.push("scene.files must be an object");
		return {};
	}
	const keys = Object.keys(raw);
	if (keys.length > MAX_SCENE_FILES) {
		errors.push(`scene.files exceeds ${MAX_SCENE_FILES} entries`);
		return {};
	}
	const cleaned = sanitizeJsonValue(raw, 0, "files", errors);
	if (errors.length > start || !isPlainObject(cleaned)) return {};
	for (const [fileId, fileValue] of Object.entries(cleaned)) {
		if (fileId.length === 0 || fileId.length > 128 || hasControlCharacters(fileId)) {
			errors.push("scene.files contains an invalid key");
			continue;
		}
		if (!isPlainObject(fileValue)) {
			errors.push(`scene.files.${fileId} must be an object`);
			continue;
		}
		if (fileValue.dataURL !== undefined) {
			if (
				typeof fileValue.dataURL !== "string" ||
				!fileValue.dataURL.startsWith("data:") ||
				fileValue.dataURL.length > MAX_SCENE_FILE_DATA_LENGTH
			) {
				errors.push(
					`scene.files.${fileId}.dataURL must be an inline data: URL of at most ${MAX_SCENE_FILE_DATA_LENGTH} characters`,
				);
			}
		}
		if (
			fileValue.mimeType !== undefined &&
			(typeof fileValue.mimeType !== "string" || fileValue.mimeType.length > 128)
		) {
			errors.push(`scene.files.${fileId}.mimeType must be a short string`);
		}
	}
	return cleaned;
}

/**
 * Validate and normalize an Excalidraw-compatible scene (`type: "excalidraw"`,
 * `version: 2`). Accepts a JSON string or object. Rejects unsupported
 * versions, non-finite/out-of-bounds geometry, malformed elements, external
 * file URLs, and payloads above {@link MAX_SCENE_BYTES}.
 */
export function validateScene(input: unknown): SceneValidation {
	let raw: unknown = input;
	if (typeof raw === "string") {
		const rawBytes = utf8ByteLength(raw);
		if (rawBytes > MAX_SCENE_BYTES) {
			return failScene("SCENE_TOO_LARGE", [
				`scene JSON is ${rawBytes} bytes, above the ${MAX_SCENE_BYTES} byte limit`,
			]);
		}
		try {
			raw = JSON.parse(raw);
		} catch (error) {
			return failScene("INVALID_SCENE", [`scene is not valid JSON: ${errorMessage(error)}`]);
		}
	}
	if (!isPlainObject(raw)) {
		return failScene("INVALID_SCENE", ["scene must be a JSON object"]);
	}
	const errors: string[] = [];
	let sizeExceeded = false;
	if (raw.type !== "excalidraw") {
		errors.push('scene.type must be "excalidraw"');
	}
	if (raw.version !== EXCALIDRAW_VERSION) {
		errors.push(`scene.version must be ${EXCALIDRAW_VERSION}`);
	}
	if (raw.source !== undefined) {
		if (
			typeof raw.source !== "string" ||
			raw.source.length > 256 ||
			hasControlCharacters(raw.source)
		) {
			errors.push("scene.source must be a short string");
		}
	}
	if (!Array.isArray(raw.elements)) {
		errors.push("scene.elements must be an array");
		return failScene("INVALID_SCENE", errors);
	}
	if (raw.elements.length > MAX_SCENE_ELEMENTS) {
		return failScene("SCENE_TOO_LARGE", [
			`scene has ${raw.elements.length} elements, above the ${MAX_SCENE_ELEMENTS} element limit`,
		]);
	}
	const seenIds = new Set<string>();
	const elements: WhiteboardElement[] = [];
	for (let index = 0; index < raw.elements.length && errors.length < 20; index += 1) {
		const element = validateElement(raw.elements[index], index, seenIds, errors);
		if (element !== undefined) elements.push(element);
	}
	let appState: Record<string, unknown> = {};
	if (raw.appState !== undefined) {
		if (!isPlainObject(raw.appState)) {
			errors.push("scene.appState must be an object");
		} else {
			const start = errors.length;
			const cleaned = sanitizeJsonValue(raw.appState, 0, "appState", errors);
			if (errors.length === start && isPlainObject(cleaned)) appState = cleaned;
		}
	}
	let files: Record<string, unknown> = {};
	if (raw.files !== undefined) {
		if (!isPlainObject(raw.files)) {
			errors.push("scene.files must be an object");
		} else {
			if (Object.keys(raw.files).length > MAX_SCENE_FILES) {
				sizeExceeded = true;
				errors.push(`scene.files exceeds ${MAX_SCENE_FILES} entries`);
			} else {
				files = validateFiles(raw.files, errors);
			}
		}
	}
	if (errors.length > 0) {
		return failScene(sizeExceeded ? "SCENE_TOO_LARGE" : "INVALID_SCENE", errors);
	}
	const scene: WhiteboardScene = {
		type: "excalidraw",
		version: EXCALIDRAW_VERSION,
		source:
			typeof raw.source === "string" && raw.source.trim() !== ""
				? raw.source
				: DEFAULT_SCENE_SOURCE,
		elements,
		appState,
		files,
	};
	let serialized: string;
	try {
		serialized = JSON.stringify(scene);
	} catch (error) {
		return failScene("INVALID_SCENE", [`scene cannot be serialized: ${errorMessage(error)}`]);
	}
	const bytes = utf8ByteLength(serialized);
	if (bytes > MAX_SCENE_BYTES) {
		return failScene("SCENE_TOO_LARGE", [
			`scene is ${bytes} bytes, above the ${MAX_SCENE_BYTES} byte limit`,
		]);
	}
	const bounds = computeSceneBounds(elements);
	return { ok: true, scene, bounds, elementCount: elements.length, bytes };
}

/** Axis-aligned union of element rectangles and line/freedraw points. */
export function computeSceneBounds(elements: readonly WhiteboardElement[]): SceneBounds {
	let minX = Number.POSITIVE_INFINITY;
	let minY = Number.POSITIVE_INFINITY;
	let maxX = Number.NEGATIVE_INFINITY;
	let maxY = Number.NEGATIVE_INFINITY;
	const include = (left: number, top: number, right: number, bottom: number): void => {
		if (left < minX) minX = left;
		if (top < minY) minY = top;
		if (right > maxX) maxX = right;
		if (bottom > maxY) maxY = bottom;
	};
	for (const element of elements) {
		if (!isPlainObject(element)) continue;
		const x = element.x;
		const y = element.y;
		const width = element.width;
		const height = element.height;
		if (
			!isFiniteNumber(x) ||
			!isFiniteNumber(y) ||
			!isFiniteNumber(width) ||
			!isFiniteNumber(height)
		) {
			continue;
		}
		const left = Math.min(x, x + width);
		const right = Math.max(x, x + width);
		const top = Math.min(y, y + height);
		const bottom = Math.max(y, y + height);
		include(left, top, right, bottom);
		if (Array.isArray(element.points)) {
			for (const point of element.points) {
				if (
					Array.isArray(point) &&
					isFiniteNumber(point[0]) &&
					isFiniteNumber(point[1])
				) {
					const pointX = x + point[0];
					const pointY = y + point[1];
					include(pointX, pointY, pointX, pointY);
				}
			}
		}
	}
	if (!Number.isFinite(minX)) {
		return { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 };
	}
	return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
}

export function importScene(input: unknown): WhiteboardScene {
	const result = validateScene(input);
	if (!result.ok) throw new NotesWhiteboardError(result.code, result.errors.join("; "));
	return result.scene;
}

/** Canonical scene JSON string, validated against schema and byte cap. */
export function exportScene(input: unknown, options: { pretty?: boolean } = {}): string {
	const result = validateScene(input);
	if (!result.ok) throw new NotesWhiteboardError(result.code, result.errors.join("; "));
	const text = JSON.stringify(result.scene, null, options.pretty ? 2 : undefined);
	if (utf8ByteLength(text) > MAX_SCENE_BYTES) {
		throw new NotesWhiteboardError(
			"SCENE_TOO_LARGE",
			`exported scene exceeds ${MAX_SCENE_BYTES} bytes`,
		);
	}
	return text;
}

export function validateWhiteboardDocument(value: unknown): WhiteboardDocumentValidation {
	if (!isPlainObject(value)) {
		return { ok: false, code: "INVALID_WHITEBOARD", errors: ["whiteboard document must be an object"] };
	}
	const errors: string[] = [];
	const schemaVersion = value.schemaVersion;
	const id = value.id;
	const titleValue = value.title;
	const createdAt = value.createdAt;
	const updatedAt = value.updatedAt;
	if (schemaVersion !== WHITEBOARD_SCHEMA_VERSION) {
		errors.push(`schemaVersion must be ${WHITEBOARD_SCHEMA_VERSION}`);
	}
	if (!isValidEntityId(id)) errors.push("id is invalid");
	let title: string | undefined;
	if (typeof titleValue !== "string") {
		errors.push("title must be a string");
	} else {
		title = titleValue.trim();
		if (title.length === 0) errors.push("title must not be empty");
		else if (title.length > MAX_WHITEBOARD_TITLE_LENGTH) {
			errors.push(`title must be at most ${MAX_WHITEBOARD_TITLE_LENGTH} characters`);
		} else if (hasControlCharacters(title)) {
			errors.push("title must not contain control characters");
		}
	}
	if (!isValidTimestamp(createdAt)) errors.push("createdAt is invalid");
	if (!isValidTimestamp(updatedAt)) errors.push("updatedAt is invalid");
	const sceneResult = validateScene(value.scene);
	if (!sceneResult.ok) {
		errors.push(...sceneResult.errors);
		if (sceneResult.code === "SCENE_TOO_LARGE") {
			return { ok: false, code: "SCENE_TOO_LARGE", errors: errors.slice(0, 20) };
		}
	}
	if (
		errors.length > 0 ||
		!sceneResult.ok ||
		!isValidEntityId(id) ||
		title === undefined ||
		!isValidTimestamp(createdAt) ||
		!isValidTimestamp(updatedAt)
	) {
		return { ok: false, code: "INVALID_WHITEBOARD", errors: errors.slice(0, 20) };
	}
	const document: WhiteboardDocument = {
		schemaVersion: WHITEBOARD_SCHEMA_VERSION,
		id,
		title,
		createdAt,
		updatedAt,
		scene: sceneResult.scene,
	};
	let bytes: number;
	try {
		bytes = utf8ByteLength(JSON.stringify(document));
	} catch (error) {
		return {
			ok: false,
			code: "INVALID_WHITEBOARD",
			errors: [`document cannot be serialized: ${errorMessage(error)}`],
		};
	}
	if (bytes > MAX_WHITEBOARD_FILE_BYTES) {
		return {
			ok: false,
			code: "WHITEBOARD_TOO_LARGE",
			errors: [`whiteboard document is ${bytes} bytes, above the ${MAX_WHITEBOARD_FILE_BYTES} byte limit`],
		};
	}
	return {
		ok: true,
		document,
		bounds: sceneResult.bounds,
		elementCount: sceneResult.elementCount,
		bytes,
	};
}
