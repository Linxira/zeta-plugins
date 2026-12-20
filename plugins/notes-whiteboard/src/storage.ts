import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	hasControlCharacters,
	isPlainObject,
	isValidEntityId,
	isValidTimestamp,
	utf8ByteLength,
} from "./common.ts";
import { NotesWhiteboardError, errorMessage } from "./errors.ts";
import {
	DEFAULT_NOTE_LIST_LIMIT,
	MAX_NOTE_FILE_BYTES,
	MAX_NOTE_TAG_LENGTH,
	type NoteRecord,
	type NoteSearchResult,
	type NoteSummary,
	clampNoteLimit,
	normalizeNoteQuery,
	searchNotes,
	toNoteSummary,
	validateNoteInput,
	validateNoteRecord,
} from "./notes.ts";
import {
	MAX_SCENE_BYTES,
	MAX_WHITEBOARD_FILE_BYTES,
	MAX_WHITEBOARD_TITLE_LENGTH,
	WHITEBOARD_SCHEMA_VERSION,
	type SceneBounds,
	type WhiteboardDocument,
	type WhiteboardScene,
	validateScene,
	validateWhiteboardDocument,
} from "./whiteboard.ts";

export { MAX_SCENE_BYTES, MAX_WHITEBOARD_FILE_BYTES } from "./whiteboard.ts";
export { MAX_NOTE_CONTENT_BYTES, MAX_NOTE_FILE_BYTES } from "./notes.ts";

const MAX_RELATIVE_PATH_LENGTH = 512;

export interface StorageRootContext {
	storage?: { dataDir?: unknown } | undefined;
	cwd?: unknown;
}

export interface SaveNoteOptions {
	now?: string;
	id?: string;
}

export interface SaveWhiteboardOptions {
	now?: string;
	id?: string;
}

export interface StoredNoteSaveResult {
	note: NoteRecord;
	created: boolean;
	bytes: number;
}

export interface StoredWhiteboardSaveResult {
	document: WhiteboardDocument;
	created: boolean;
	bytes: number;
	bounds: SceneBounds;
	elementCount: number;
}

function fsErrorCode(error: unknown): string | undefined {
	if (error !== null && typeof error === "object" && "code" in error) {
		const code = error.code;
		if (typeof code === "string") return code;
	}
	return undefined;
}

function isNotFound(error: unknown): boolean {
	const code = fsErrorCode(error);
	return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Resolve the storage root from host-provided plugin storage first, then the
 * project-local `.zeta/notes-whiteboard` fallback (the documented project
 * `.zeta/` write area).
 */
export function resolveStorageRoot(
	context: StorageRootContext | undefined,
	pluginDataDir?: string,
): string {
	const contextDataDir =
		context?.storage !== undefined &&
		context.storage !== null &&
		typeof context.storage.dataDir === "string"
			? context.storage.dataDir.trim()
			: "";
	const pluginDir = typeof pluginDataDir === "string" ? pluginDataDir.trim() : "";
	const cwd =
		typeof context?.cwd === "string" && context.cwd.trim() !== ""
			? context.cwd.trim()
			: process.cwd();
	const root =
		contextDataDir !== ""
			? path.resolve(contextDataDir)
			: pluginDir !== ""
				? path.resolve(pluginDir)
				: path.resolve(cwd, ".zeta", "notes-whiteboard");
	if (root.includes("\0")) {
		throw new NotesWhiteboardError("INVALID_PATH", "storage root contains a NUL byte");
	}
	return root;
}

export function isWithinRoot(root: string, candidate: string): boolean {
	const relative = path.relative(path.resolve(root), path.resolve(candidate));
	return (
		relative === "" ||
		(relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
	);
}

/**
 * Resolve a slash-separated relative storage path lexically inside `root`.
 * Rejects absolute paths, drive letters, backslash/percent-free traversal
 * segments, NUL/control characters, and anything that normalizes outside root.
 */
export function resolveContainedPath(root: string, relativePath: string): string {
	if (typeof root !== "string" || root.trim() === "") {
		throw new NotesWhiteboardError("INVALID_PATH", "storage root must be a non-empty path");
	}
	if (
		typeof relativePath !== "string" ||
		relativePath.length === 0 ||
		relativePath.length > MAX_RELATIVE_PATH_LENGTH
	) {
		throw new NotesWhiteboardError(
			"INVALID_PATH",
			`relative path must be a non-empty string up to ${MAX_RELATIVE_PATH_LENGTH} characters`,
		);
	}
	if (relativePath.includes("\0")) {
		throw new NotesWhiteboardError("PATH_ESCAPE", "path contains a NUL byte");
	}
	const normalized = relativePath.replaceAll("\\", "/");
	if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
		throw new NotesWhiteboardError("PATH_ESCAPE", "absolute paths are not allowed");
	}
	const segments = normalized.split("/");
	for (const segment of segments) {
		if (segment === "" || segment === "." || segment === "..") {
			throw new NotesWhiteboardError("PATH_ESCAPE", "path traversal segments are not allowed");
		}
		if (segment.includes(":") || /[\u0000-\u001f\u007f]/.test(segment)) {
			throw new NotesWhiteboardError("PATH_ESCAPE", "path contains invalid characters");
		}
	}
	const resolvedRoot = path.resolve(root);
	const candidate = path.resolve(resolvedRoot, ...segments);
	if (candidate === resolvedRoot || !isWithinRoot(resolvedRoot, candidate)) {
		throw new NotesWhiteboardError("PATH_ESCAPE", "path resolves outside the storage root");
	}
	return candidate;
}

export function noteRelativePath(id: string): string {
	if (!isValidEntityId(id)) {
		throw new NotesWhiteboardError(
			"INVALID_ID",
			"note id must match [A-Za-z0-9][A-Za-z0-9._-]* and be at most 64 characters",
		);
	}
	return `notes/${id}.json`;
}

export function whiteboardRelativePath(id: string): string {
	if (!isValidEntityId(id)) {
		throw new NotesWhiteboardError(
			"INVALID_ID",
			"whiteboard id must match [A-Za-z0-9][A-Za-z0-9._-]* and be at most 64 characters",
		);
	}
	return `whiteboards/${id}.json`;
}

export function resolveNotePath(root: string, id: string): string {
	return resolveContainedPath(root, noteRelativePath(id));
}

export function resolveWhiteboardPath(root: string, id: string): string {
	return resolveContainedPath(root, whiteboardRelativePath(id));
}

export function generateEntityId(prefix: "note" | "board", title: string): string {
	const normalized =
		typeof title === "string"
			? title
					.normalize("NFKD")
					.replace(/[\u0300-\u036f]/g, "")
					.toLowerCase()
					.replace(/[^a-z0-9]+/g, "-")
					.replace(/^-+|-+$/g, "")
					.slice(0, 24)
			: "";
	const slug = normalized === "" ? "untitled" : normalized;
	return `${prefix}-${slug}-${randomBytes(4).toString("hex")}`;
}

function ensureStoreDirs(root: string): { root: string; notesDir: string; whiteboardsDir: string } {
	const resolvedRoot = path.resolve(root);
	try {
		fs.mkdirSync(resolvedRoot, { recursive: true });
	} catch (error) {
		throw new NotesWhiteboardError(
			"INVALID_PATH",
			`cannot create storage root: ${errorMessage(error)}`,
		);
	}
	const realRoot = fs.realpathSync(resolvedRoot);
	const directories: string[] = [];
	for (const name of ["notes", "whiteboards"] as const) {
		const dir = resolveContainedPath(resolvedRoot, name);
		try {
			const stat = fs.lstatSync(dir);
			if (stat.isSymbolicLink() || !stat.isDirectory()) {
				throw new NotesWhiteboardError(
					"PATH_ESCAPE",
					`storage component "${name}" is not a real directory`,
				);
			}
		} catch (error) {
			if (error instanceof NotesWhiteboardError) throw error;
			if (!isNotFound(error)) throw error;
		}
		try {
			fs.mkdirSync(dir, { recursive: true });
		} catch (error) {
			throw new NotesWhiteboardError(
				"INVALID_PATH",
				`cannot create storage directory "${name}": ${errorMessage(error)}`,
			);
		}
		const realDir = fs.realpathSync(dir);
		if (!isWithinRoot(realRoot, realDir)) {
			throw new NotesWhiteboardError(
				"PATH_ESCAPE",
				`storage directory "${name}" resolves outside the storage root`,
			);
		}
		directories.push(dir);
	}
	return {
		root: resolvedRoot,
		notesDir: directories[0]!,
		whiteboardsDir: directories[1]!,
	};
}

function readContainedTextFile(
	root: string,
	relativePath: string,
	maxBytes: number,
	tooLargeCode: "NOTE_TOO_LARGE" | "WHITEBOARD_TOO_LARGE",
): string | undefined {
	const resolvedRoot = path.resolve(root);
	let realRoot: string;
	try {
		realRoot = fs.realpathSync(resolvedRoot);
	} catch (error) {
		if (isNotFound(error)) return undefined;
		throw error;
	}
	const target = resolveContainedPath(resolvedRoot, relativePath);
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(target);
	} catch (error) {
		if (isNotFound(error)) return undefined;
		throw error;
	}
	if (stat.isSymbolicLink() || !stat.isFile()) {
		throw new NotesWhiteboardError("PATH_ESCAPE", `refusing to read non-regular file ${relativePath}`);
	}
	const realTarget = fs.realpathSync(target);
	if (!isWithinRoot(realRoot, realTarget)) {
		throw new NotesWhiteboardError(
			"PATH_ESCAPE",
			`${relativePath} resolves outside the storage root`,
		);
	}
	if (stat.size > maxBytes) {
		throw new NotesWhiteboardError(
			tooLargeCode,
			`${relativePath} is ${stat.size} bytes, above the ${maxBytes} byte limit`,
		);
	}
	const text = fs.readFileSync(target, "utf8");
	const bytes = utf8ByteLength(text);
	if (bytes > maxBytes) {
		throw new NotesWhiteboardError(
			tooLargeCode,
			`${relativePath} is ${bytes} bytes, above the ${maxBytes} byte limit`,
		);
	}
	return text;
}

function writeContainedTextFile(
	root: string,
	relativePath: string,
	text: string,
	maxBytes: number,
	tooLargeCode: "NOTE_TOO_LARGE" | "WHITEBOARD_TOO_LARGE",
): { path: string; bytes: number } {
	const bytes = utf8ByteLength(text);
	if (bytes > maxBytes) {
		throw new NotesWhiteboardError(
			tooLargeCode,
			`content is ${bytes} bytes, above the ${maxBytes} byte limit`,
		);
	}
	const dirs = ensureStoreDirs(root);
	const resolvedRoot = dirs.root;
	const realRoot = fs.realpathSync(resolvedRoot);
	const target = resolveContainedPath(resolvedRoot, relativePath);
	const parent = path.dirname(target);
	try {
		fs.mkdirSync(parent, { recursive: true });
	} catch (error) {
		throw new NotesWhiteboardError(
			"INVALID_PATH",
			`cannot create target directory: ${errorMessage(error)}`,
		);
	}
	const realParent = fs.realpathSync(parent);
	if (!isWithinRoot(realRoot, realParent)) {
		throw new NotesWhiteboardError(
			"PATH_ESCAPE",
			"target directory resolves outside the storage root",
		);
	}
	try {
		const stat = fs.lstatSync(target);
		if (stat.isSymbolicLink() || !stat.isFile()) {
			throw new NotesWhiteboardError(
				"PATH_ESCAPE",
				`refusing to overwrite non-regular file ${relativePath}`,
			);
		}
	} catch (error) {
		if (error instanceof NotesWhiteboardError) throw error;
		if (!isNotFound(error)) throw error;
	}
	const temporary = path.join(
		parent,
		`.${path.basename(target)}.${randomBytes(4).toString("hex")}.tmp`,
	);
	try {
		fs.writeFileSync(temporary, text, { encoding: "utf8", flag: "wx" });
		fs.renameSync(temporary, target);
	} catch (error) {
		try {
			fs.rmSync(temporary, { force: true });
		} catch {
			// Best-effort cleanup of the temporary file.
		}
		throw error;
	}
	return { path: target, bytes };
}

function listEntityIds(root: string, subdir: "notes" | "whiteboards"): string[] {
	const resolvedRoot = path.resolve(root);
	let realRoot: string;
	try {
		realRoot = fs.realpathSync(resolvedRoot);
	} catch (error) {
		if (isNotFound(error)) return [];
		throw error;
	}
	const dir = resolveContainedPath(resolvedRoot, subdir);
	let entries: fs.Dirent[];
	try {
		const stat = fs.lstatSync(dir);
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
			throw new NotesWhiteboardError(
				"PATH_ESCAPE",
				`storage component "${subdir}" is not a real directory`,
			);
		}
		const realDir = fs.realpathSync(dir);
		if (!isWithinRoot(realRoot, realDir)) {
			throw new NotesWhiteboardError(
				"PATH_ESCAPE",
				`storage directory "${subdir}" resolves outside the storage root`,
			);
		}
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch (error) {
		if (error instanceof NotesWhiteboardError) throw error;
		if (isNotFound(error)) return [];
		throw error;
	}
	const ids: string[] = [];
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
		const id = entry.name.slice(0, -".json".length);
		if (isValidEntityId(id)) ids.push(id);
	}
	return ids.sort();
}

export function getNote(root: string, id: string): NoteRecord | undefined {
	const relative = noteRelativePath(id);
	const text = readContainedTextFile(root, relative, MAX_NOTE_FILE_BYTES, "NOTE_TOO_LARGE");
	if (text === undefined) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw new NotesWhiteboardError("INVALID_NOTE", `note "${id}" is not valid JSON: ${errorMessage(error)}`);
	}
	const validation = validateNoteRecord(parsed);
	if (!validation.ok) {
		throw new NotesWhiteboardError(
			"INVALID_NOTE",
			`note "${id}" is malformed: ${validation.errors.join("; ")}`,
		);
	}
	if (validation.note.id !== id) {
		throw new NotesWhiteboardError(
			"INVALID_NOTE",
			`note "${id}" contains a mismatched id "${validation.note.id}"`,
		);
	}
	return validation.note;
}

/** Create or update a Markdown note. Updating preserves createdAt. */
export function saveNote(
	root: string,
	input: unknown,
	options: SaveNoteOptions = {},
): StoredNoteSaveResult {
	if (!isPlainObject(input)) {
		throw new NotesWhiteboardError("INVALID_NOTE", "note input must be an object");
	}
	let id: string;
	if ("id" in input && input.id !== undefined) {
		if (!isValidEntityId(input.id)) {
			throw new NotesWhiteboardError(
				"INVALID_ID",
				"note id must match [A-Za-z0-9][A-Za-z0-9._-]* and be at most 64 characters",
			);
		}
		id = input.id;
	} else {
		id = options.id ?? generateEntityId("note", typeof input.title === "string" ? input.title : "");
		if (!isValidEntityId(id)) throw new NotesWhiteboardError("INVALID_ID", "note id is invalid");
	}
	const existing = getNote(root, id);
	const now = options.now ?? new Date().toISOString();
	if (!isValidTimestamp(now)) {
		throw new NotesWhiteboardError("INVALID_INPUT", "now must be a valid timestamp");
	}
	const validation = validateNoteInput(input, { now, existing, id });
	if (!validation.ok) {
		throw new NotesWhiteboardError("INVALID_NOTE", validation.errors.join("; "));
	}
	const text = JSON.stringify(validation.note, null, 2);
	const written = writeContainedTextFile(
		root,
		noteRelativePath(validation.note.id),
		text,
		MAX_NOTE_FILE_BYTES,
		"NOTE_TOO_LARGE",
	);
	return { note: validation.note, created: existing === undefined, bytes: written.bytes };
}

export interface ListNotesOptions {
	limit?: number;
	tag?: string;
}

export function listNotes(
	root: string,
	options: ListNotesOptions = {},
): { total: number; notes: NoteSummary[] } {
	let tagFilter: string | undefined;
	if (options.tag !== undefined) {
		if (
			typeof options.tag !== "string" ||
			options.tag.trim() === "" ||
			options.tag.trim().length > MAX_NOTE_TAG_LENGTH ||
			hasControlCharacters(options.tag.trim())
		) {
			throw new NotesWhiteboardError("INVALID_INPUT", "tag filter is invalid");
		}
		tagFilter = options.tag.trim().toLowerCase();
	}
	const records: NoteRecord[] = [];
	for (const id of listEntityIds(root, "notes")) {
		try {
			const note = getNote(root, id);
			if (note !== undefined) records.push(note);
		} catch {
			// One corrupt or oversized file must not block listing the rest.
		}
	}
	const filtered =
		tagFilter === undefined
			? records
			: records.filter(note => note.tags.some(tag => tag.toLowerCase() === tagFilter));
	filtered.sort((left, right) => {
		const timeLeft = Date.parse(left.updatedAt);
		const timeRight = Date.parse(right.updatedAt);
		if (timeRight !== timeLeft) return timeRight - timeLeft;
		return left.id.localeCompare(right.id);
	});
	const limit = clampNoteLimit(options.limit, DEFAULT_NOTE_LIST_LIMIT);
	return {
		total: filtered.length,
		notes: filtered.slice(0, limit).map(note => toNoteSummary(note)),
	};
}

export function searchStoredNotes(
	root: string,
	query: unknown,
	options: { limit?: number } = {},
): NoteSearchResult {
	const normalized = normalizeNoteQuery(query);
	const records: NoteRecord[] = [];
	for (const id of listEntityIds(root, "notes")) {
		try {
			const note = getNote(root, id);
			if (note !== undefined) records.push(note);
		} catch {
			// Skip corrupt/oversized files; they remain reachable via strict getNote.
		}
	}
	return searchNotes(records, normalized.query, { limit: options.limit });
}

export function getWhiteboard(root: string, id: string): WhiteboardDocument | undefined {
	const relative = whiteboardRelativePath(id);
	const text = readContainedTextFile(root, relative, MAX_WHITEBOARD_FILE_BYTES, "WHITEBOARD_TOO_LARGE");
	if (text === undefined) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw new NotesWhiteboardError(
			"INVALID_WHITEBOARD",
			`whiteboard "${id}" is not valid JSON: ${errorMessage(error)}`,
		);
	}
	const validation = validateWhiteboardDocument(parsed);
	if (!validation.ok) {
		throw new NotesWhiteboardError(
			validation.code,
			`whiteboard "${id}" is malformed: ${validation.errors.join("; ")}`,
		);
	}
	if (validation.document.id !== id) {
		throw new NotesWhiteboardError(
			"INVALID_WHITEBOARD",
			`whiteboard "${id}" contains a mismatched id "${validation.document.id}"`,
		);
	}
	return validation.document;
}

/** Create or update a whiteboard document with a validated scene. */
export function saveWhiteboard(
	root: string,
	input: unknown,
	options: SaveWhiteboardOptions = {},
): StoredWhiteboardSaveResult {
	if (!isPlainObject(input)) {
		throw new NotesWhiteboardError("INVALID_INPUT", "whiteboard input must be an object");
	}
	let id: string;
	if ("id" in input && input.id !== undefined) {
		if (!isValidEntityId(input.id)) {
			throw new NotesWhiteboardError(
				"INVALID_ID",
				"whiteboard id must match [A-Za-z0-9][A-Za-z0-9._-]* and be at most 64 characters",
			);
		}
		id = input.id;
	} else {
		id =
			options.id ??
			generateEntityId("board", typeof input.title === "string" ? input.title : "");
		if (!isValidEntityId(id)) {
			throw new NotesWhiteboardError("INVALID_ID", "whiteboard id is invalid");
		}
	}
	const existing = getWhiteboard(root, id);
	const now = options.now ?? new Date().toISOString();
	if (!isValidTimestamp(now)) {
		throw new NotesWhiteboardError("INVALID_INPUT", "now must be a valid timestamp");
	}
	let title: string;
	if (input.title !== undefined) {
		if (typeof input.title !== "string") {
			throw new NotesWhiteboardError("INVALID_INPUT", "title must be a string");
		}
		const trimmed = input.title.trim();
		title = trimmed === "" ? "Untitled" : trimmed;
		if (title.length > MAX_WHITEBOARD_TITLE_LENGTH || hasControlCharacters(title)) {
			throw new NotesWhiteboardError(
				"INVALID_INPUT",
				`title must be at most ${MAX_WHITEBOARD_TITLE_LENGTH} characters without control characters`,
			);
		}
	} else {
		title = existing?.title ?? "Untitled";
	}
	if (!("scene" in input)) {
		throw new NotesWhiteboardError("INVALID_SCENE", "scene is required");
	}
	const sceneResult = validateScene(input.scene);
	if (!sceneResult.ok) {
		throw new NotesWhiteboardError(sceneResult.code, sceneResult.errors.join("; "));
	}
	const document: WhiteboardDocument = {
		schemaVersion: WHITEBOARD_SCHEMA_VERSION,
		id,
		title,
		createdAt: existing?.createdAt ?? now,
		updatedAt: now,
		scene: sceneResult.scene as WhiteboardScene,
	};
	const text = JSON.stringify(document);
	const bytes = utf8ByteLength(text);
	if (bytes > MAX_WHITEBOARD_FILE_BYTES) {
		throw new NotesWhiteboardError(
			"WHITEBOARD_TOO_LARGE",
			`whiteboard document is ${bytes} bytes, above the ${MAX_WHITEBOARD_FILE_BYTES} byte limit`,
		);
	}
	const written = writeContainedTextFile(
		root,
		whiteboardRelativePath(id),
		text,
		MAX_WHITEBOARD_FILE_BYTES,
		"WHITEBOARD_TOO_LARGE",
	);
	return {
		document,
		created: existing === undefined,
		bytes: written.bytes,
		bounds: sceneResult.bounds,
		elementCount: sceneResult.elementCount,
	};
}
