import {
	hasControlCharacters,
	isPlainObject,
	isValidEntityId,
	isValidTimestamp,
	utf8ByteLength,
} from "./common.ts";
import { NotesWhiteboardError } from "./errors.ts";

export const NOTE_SCHEMA_VERSION = 1 as const;
export const MAX_NOTE_TITLE_LENGTH = 200;
export const MAX_NOTE_CONTENT_BYTES = 128 * 1024;
export const MAX_NOTE_FILE_BYTES = 512 * 1024;
export const MAX_NOTE_TAGS = 32;
export const MAX_NOTE_TAG_LENGTH = 48;
export const MAX_NOTE_QUERY_LENGTH = 200;
export const MAX_NOTE_SUMMARY_LENGTH = 160;
export const DEFAULT_NOTE_LIST_LIMIT = 50;
export const DEFAULT_NOTE_SEARCH_LIMIT = 20;
export const MAX_NOTE_LIST_LIMIT = 200;

export interface NoteRecord {
	schemaVersion: 1;
	id: string;
	title: string;
	content: string;
	tags: string[];
	summary: string;
	createdAt: string;
	updatedAt: string;
}

export interface NoteSummary {
	id: string;
	title: string;
	summary: string;
	tags: string[];
	createdAt: string;
	updatedAt: string;
	sizeBytes: number;
}

export interface NoteInput {
	id?: string;
	title: string;
	content: string;
	tags?: string[];
}

export type NoteValidation =
	| { ok: true; note: NoteRecord }
	| { ok: false; errors: string[] };

export interface ValidateNoteOptions {
	now?: string;
	existing?: NoteRecord;
	id?: string;
}

function validateTitleField(value: unknown, errors: string[]): string | undefined {
	if (typeof value !== "string") {
		errors.push("title must be a string");
		return undefined;
	}
	const title = value.trim();
	if (title.length === 0) {
		errors.push("title must not be empty");
		return undefined;
	}
	if (title.length > MAX_NOTE_TITLE_LENGTH) {
		errors.push(`title must be at most ${MAX_NOTE_TITLE_LENGTH} characters`);
		return undefined;
	}
	if (hasControlCharacters(title)) {
		errors.push("title must not contain control characters");
		return undefined;
	}
	return title;
}

function validateContentField(value: unknown, errors: string[]): string | undefined {
	if (typeof value !== "string") {
		errors.push("content must be a string");
		return undefined;
	}
	if (hasControlCharacters(value, { allowWhitespaceControls: true })) {
		errors.push("content must not contain NUL or disallowed control characters");
		return undefined;
	}
	const bytes = utf8ByteLength(value);
	if (bytes > MAX_NOTE_CONTENT_BYTES) {
		errors.push(`content is ${bytes} bytes, above the ${MAX_NOTE_CONTENT_BYTES} byte limit`);
		return undefined;
	}
	return value;
}

function normalizeTagsField(value: unknown, errors: string[]): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) {
		errors.push("tags must be an array of strings");
		return [];
	}
	if (value.length > MAX_NOTE_TAGS) {
		errors.push(`tags must contain at most ${MAX_NOTE_TAGS} entries`);
	}
	const tags: string[] = [];
	const seen = new Set<string>();
	for (let index = 0; index < value.length; index += 1) {
		const raw = value[index];
		if (typeof raw !== "string") {
			errors.push(`tags[${index}] must be a string`);
			continue;
		}
		const tag = raw.trim();
		if (tag.length === 0) {
			errors.push(`tags[${index}] must not be empty`);
			continue;
		}
		if (tag.length > MAX_NOTE_TAG_LENGTH) {
			errors.push(`tags[${index}] must be at most ${MAX_NOTE_TAG_LENGTH} characters`);
			continue;
		}
		if (hasControlCharacters(tag)) {
			errors.push(`tags[${index}] must not contain control characters`);
			continue;
		}
		const key = tag.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		tags.push(tag);
	}
	return tags;
}

/** Validate user-supplied note fields and produce a canonical note record. */
export function validateNoteInput(input: unknown, options: ValidateNoteOptions = {}): NoteValidation {
	if (!isPlainObject(input)) return { ok: false, errors: ["note input must be an object"] };
	const errors: string[] = [];
	const title = validateTitleField(input.title, errors);
	const content = validateContentField(input.content, errors);
	const tags = normalizeTagsField(input.tags, errors);
	let id: string | undefined;
	if (input.id !== undefined) {
		if (!isValidEntityId(input.id)) {
			errors.push(`id must match [A-Za-z0-9][A-Za-z0-9._-]* and be at most 64 characters`);
		} else {
			id = input.id;
		}
	} else if (options.id !== undefined) {
		if (!isValidEntityId(options.id)) errors.push("id is invalid");
		else id = options.id;
	} else if (options.existing !== undefined) {
		id = options.existing.id;
	} else {
		errors.push("id is required");
	}
	if (options.existing !== undefined && id !== undefined && options.existing.id !== id) {
		errors.push("existing note id does not match");
	}
	const now = options.now ?? new Date().toISOString();
	if (!isValidTimestamp(now)) errors.push("now must be a valid timestamp");
	const createdAt = options.existing?.createdAt;
	if (options.existing !== undefined && !isValidTimestamp(createdAt)) {
		errors.push("existing note createdAt is invalid");
	}
	if (
		errors.length > 0 ||
		title === undefined ||
		content === undefined ||
		id === undefined ||
		!isValidTimestamp(now)
	) {
		return { ok: false, errors: errors.length > 0 ? errors : ["invalid note input"] };
	}
	const note: NoteRecord = {
		schemaVersion: NOTE_SCHEMA_VERSION,
		id,
		title,
		content,
		tags,
		summary: summarizeMarkdown(content),
		createdAt: createdAt ?? now,
		updatedAt: now,
	};
	return { ok: true, note };
}

/** Validate a note record read from storage (strict schema + timestamps). */
export function validateNoteRecord(value: unknown): NoteValidation {
	if (!isPlainObject(value)) return { ok: false, errors: ["note record must be an object"] };
	const errors: string[] = [];
	if (value.schemaVersion !== NOTE_SCHEMA_VERSION) {
		errors.push(`schemaVersion must be ${NOTE_SCHEMA_VERSION}`);
	}
	if (!isValidEntityId(value.id)) {
		errors.push("id is invalid");
	}
	const title = validateTitleField(value.title, errors);
	const content = validateContentField(value.content, errors);
	let tags: string[] = [];
	if (!Array.isArray(value.tags)) {
		errors.push("tags must be an array of strings");
	} else {
		tags = normalizeTagsField(value.tags, errors);
	}
	if (
		typeof value.summary !== "string" ||
		value.summary.length > 1000 ||
		hasControlCharacters(value.summary, { allowWhitespaceControls: true })
	) {
		errors.push("summary must be a string of at most 1000 characters");
	}
	if (!isValidTimestamp(value.createdAt)) errors.push("createdAt is invalid");
	if (!isValidTimestamp(value.updatedAt)) errors.push("updatedAt is invalid");
	if (
		errors.length > 0 ||
		title === undefined ||
		content === undefined ||
		typeof value.id !== "string" ||
		typeof value.summary !== "string" ||
		typeof value.createdAt !== "string" ||
		typeof value.updatedAt !== "string"
	) {
		return { ok: false, errors: errors.length > 0 ? errors : ["invalid note record"] };
	}
	return {
		ok: true,
		note: {
			schemaVersion: NOTE_SCHEMA_VERSION,
			id: value.id,
			title,
			content,
			tags,
			summary: value.summary,
			createdAt: value.createdAt,
			updatedAt: value.updatedAt,
		},
	};
}

export function toNoteSummary(
	note: NoteRecord,
	sizeBytes: number = utf8ByteLength(JSON.stringify(note)),
): NoteSummary {
	return {
		id: note.id,
		title: note.title,
		summary: note.summary,
		tags: [...note.tags],
		createdAt: note.createdAt,
		updatedAt: note.updatedAt,
		sizeBytes,
	};
}

export function clampNoteLimit(value: unknown, fallback: number, max = MAX_NOTE_LIST_LIMIT): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	const integer = Math.floor(value);
	if (integer < 1) return 1;
	return Math.min(integer, max);
}

/** Strip common Markdown syntax into a single plain-text line for summaries. */
export function stripMarkdown(markdown: string): string {
	if (typeof markdown !== "string") return "";
	const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
	const output: string[] = [];
	let inFence = false;
	for (const rawLine of lines) {
		if (/^\s*(```|~~~)/.test(rawLine)) {
			inFence = !inFence;
			continue;
		}
		if (inFence) {
			output.push(rawLine.trim());
			continue;
		}
		let line = rawLine;
		line = line.replace(/^\s{0,3}#{1,6}\s+/, "");
		line = line.replace(/^\s{0,3}>\s?/, "");
		line = line.replace(/^\s*([-*+]|\d+[.)])\s+/, "");
		line = line.replace(/^\s*\[[ xX]\]\s+/, "");
		line = line.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
		line = line.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
		line = line.replace(/`([^`]*)`/g, "$1");
		line = line.replace(/<[^>]*>/g, " ");
		line = line.replace(/(\*\*|__|\*|_|~~)/g, "");
		output.push(line.trim());
	}
	return output.join(" ").replace(/\s+/g, " ").trim();
}

export function summarizeMarkdown(content: string, maxLength = MAX_NOTE_SUMMARY_LENGTH): string {
	if (maxLength <= 0) return "";
	const plain = stripMarkdown(content);
	const characters = Array.from(plain);
	if (characters.length <= maxLength) return plain;
	return `${characters.slice(0, Math.max(0, maxLength - 1)).join("")}…`;
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

const SAFE_LINK_PATTERN = /^(https?:|mailto:)/i;
const UNSAFE_URL_CHARACTERS = /[\s\u0000-\u001f\u007f"'<>]/;

function renderInlineSafe(source: string, depth = 0): string {
	if (depth > 4) return escapeHtml(source);
	let output = "";
	let index = 0;
	while (index < source.length) {
		const character = source[index]!;
		if (character === "\\" && index + 1 < source.length) {
			output += escapeHtml(source[index + 1]!);
			index += 2;
			continue;
		}
		if (character === "`") {
			const end = source.indexOf("`", index + 1);
			if (end > index) {
				output += `<code>${escapeHtml(source.slice(index + 1, end))}</code>`;
				index = end + 1;
				continue;
			}
		}
		if (character === "!" && source[index + 1] === "[") {
			const labelClose = source.indexOf("](", index + 2);
			if (labelClose !== -1) {
				const linkEnd = source.indexOf(")", labelClose + 2);
				if (linkEnd !== -1) {
					// Images are never rendered; only their alt text survives.
					output += renderInlineSafe(source.slice(index + 2, labelClose), depth + 1);
					index = linkEnd + 1;
					continue;
				}
			}
		}
		if (character === "[") {
			const labelClose = source.indexOf("](", index + 1);
			if (labelClose !== -1) {
				const linkEnd = source.indexOf(")", labelClose + 2);
				if (linkEnd !== -1) {
					const label = source.slice(index + 1, labelClose);
					const url = source.slice(labelClose + 2, linkEnd).trim();
					if (SAFE_LINK_PATTERN.test(url) && !UNSAFE_URL_CHARACTERS.test(url)) {
						output += `<a href="${escapeHtml(url)}" rel="noopener noreferrer">${renderInlineSafe(label, depth + 1)}</a>`;
					} else {
						output += renderInlineSafe(label, depth + 1);
					}
					index = linkEnd + 1;
					continue;
				}
			}
		}
		if (source.startsWith("**", index) || source.startsWith("__", index)) {
			const marker = source.slice(index, index + 2);
			const end = source.indexOf(marker, index + 2);
			if (end !== -1) {
				output += `<strong>${renderInlineSafe(source.slice(index + 2, end), depth + 1)}</strong>`;
				index = end + 2;
				continue;
			}
		}
		if (source.startsWith("~~", index)) {
			const end = source.indexOf("~~", index + 2);
			if (end !== -1) {
				output += `<del>${renderInlineSafe(source.slice(index + 2, end), depth + 1)}</del>`;
				index = end + 2;
				continue;
			}
		}
		if (character === "*" || character === "_") {
			const end = source.indexOf(character, index + 1);
			if (end > index + 1 && !/\s/.test(source[index + 1]!)) {
				output += `<em>${renderInlineSafe(source.slice(index + 1, end), depth + 1)}</em>`;
				index = end + 1;
				continue;
			}
		}
		output += escapeHtml(character);
		index += 1;
	}
	return output;
}

const FENCE_OPEN = /^\s*(```|~~~)\s*([A-Za-z0-9_+-]{0,24})\s*$/;
const FENCE_CLOSE = /^\s*(```|~~~)\s*$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*)$/;
const HORIZONTAL_RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const BLOCKQUOTE = /^\s{0,3}>\s?/;
const UNORDERED_LIST = /^\s{0,3}[-*+]\s+/;
const ORDERED_LIST = /^\s{0,3}\d+[.)]\s+/;

/**
 * Safe, deterministic Markdown-to-HTML subset renderer. All user text is
 * escaped; raw HTML is never passed through, images are reduced to alt text,
 * and links are limited to http(s)/mailto.
 */
export function renderMarkdownSafe(markdown: string): string {
	if (typeof markdown !== "string") return "";
	const input = markdown.length > 200_000 ? markdown.slice(0, 200_000) : markdown;
	const lines = input.replace(/\r\n?/g, "\n").split("\n");
	const html: string[] = [];
	let index = 0;
	while (index < lines.length) {
		const line = lines[index]!;
		const fence = FENCE_OPEN.exec(line);
		if (fence) {
			const marker = fence[1]!;
			const language = fence[2] ?? "";
			index += 1;
			const code: string[] = [];
			while (index < lines.length) {
				const closing = FENCE_CLOSE.exec(lines[index]!);
				if (closing && closing[1] === marker) break;
				code.push(lines[index]!);
				index += 1;
			}
			if (index < lines.length) index += 1;
			const className = language !== "" ? ` class="language-${escapeHtml(language)}"` : "";
			html.push(`<pre><code${className}>${escapeHtml(code.join("\n"))}</code></pre>`);
			continue;
		}
		if (/^\s*$/.test(line)) {
			index += 1;
			continue;
		}
		const heading = HEADING.exec(line);
		if (heading) {
			const level = heading[1]!.length;
			html.push(`<h${level}>${renderInlineSafe(heading[2]!.trim())}</h${level}>`);
			index += 1;
			continue;
		}
		if (HORIZONTAL_RULE.test(line)) {
			html.push("<hr />");
			index += 1;
			continue;
		}
		if (BLOCKQUOTE.test(line)) {
			const quoteLines: string[] = [];
			while (index < lines.length && BLOCKQUOTE.test(lines[index]!)) {
				quoteLines.push(lines[index]!.replace(BLOCKQUOTE, ""));
				index += 1;
			}
			html.push(`<blockquote><p>${renderInlineSafe(quoteLines.join(" "))}</p></blockquote>`);
			continue;
		}
		if (UNORDERED_LIST.test(line)) {
			const items: string[] = [];
			while (index < lines.length && UNORDERED_LIST.test(lines[index]!)) {
				items.push(lines[index]!.replace(UNORDERED_LIST, ""));
				index += 1;
			}
			html.push(`<ul>${items.map(item => `<li>${renderInlineSafe(item)}</li>`).join("")}</ul>`);
			continue;
		}
		if (ORDERED_LIST.test(line)) {
			const items: string[] = [];
			while (index < lines.length && ORDERED_LIST.test(lines[index]!)) {
				items.push(lines[index]!.replace(ORDERED_LIST, ""));
				index += 1;
			}
			html.push(`<ol>${items.map(item => `<li>${renderInlineSafe(item)}</li>`).join("")}</ol>`);
			continue;
		}
		const paragraphLines: string[] = [];
		while (index < lines.length) {
			const candidate = lines[index]!;
			if (
				/^\s*$/.test(candidate) ||
				FENCE_OPEN.test(candidate) ||
				HEADING.test(candidate) ||
				HORIZONTAL_RULE.test(candidate) ||
				BLOCKQUOTE.test(candidate) ||
				UNORDERED_LIST.test(candidate) ||
				ORDERED_LIST.test(candidate)
			) {
				break;
			}
			paragraphLines.push(candidate.trim());
			index += 1;
		}
		if (paragraphLines.length === 0) {
			index += 1;
			continue;
		}
		html.push(`<p>${renderInlineSafe(paragraphLines.join(" "))}</p>`);
	}
	return html.join("\n");
}

export interface NoteSearchResult {
	query: string;
	total: number;
	notes: NoteRecord[];
}

export function normalizeNoteQuery(query: unknown): { query: string; terms: string[] } {
	if (typeof query !== "string") {
		throw new NotesWhiteboardError("INVALID_QUERY", "query must be a string");
	}
	const trimmed = query.trim();
	if (trimmed.length > MAX_NOTE_QUERY_LENGTH) {
		throw new NotesWhiteboardError(
			"INVALID_QUERY",
			`query must be at most ${MAX_NOTE_QUERY_LENGTH} characters`,
		);
	}
	if (hasControlCharacters(trimmed, { allowWhitespaceControls: true })) {
		throw new NotesWhiteboardError("INVALID_QUERY", "query contains control characters");
	}
	return {
		query: trimmed,
		terms: trimmed === "" ? [] : trimmed.toLowerCase().split(/\s+/).filter(Boolean),
	};
}

/**
 * Deterministic all-terms search over title/content/tags. Every whitespace
 * term must match at least one field; title hits outrank tags, which outrank
 * content. Ties sort by updatedAt descending, then id ascending.
 */
export function searchNotes(
	notes: readonly NoteRecord[],
	query: unknown,
	options: { limit?: number } = {},
): NoteSearchResult {
	const normalized = normalizeNoteQuery(query);
	const scored: Array<{ note: NoteRecord; score: number }> = [];
	for (const note of notes) {
		const title = note.title.toLowerCase();
		const content = note.content.toLowerCase();
		const tags = note.tags.map(tag => tag.toLowerCase());
		let score = 0;
		let matched = true;
		for (const term of normalized.terms) {
			let hit = false;
			if (title.includes(term)) {
				score += 5;
				hit = true;
			}
			if (tags.some(tag => tag.includes(term))) {
				score += 3;
				hit = true;
			}
			if (content.includes(term)) {
				score += 1;
				hit = true;
			}
			if (!hit) {
				matched = false;
				break;
			}
		}
		if (matched) scored.push({ note, score });
	}
	scored.sort((left, right) => {
		if (right.score !== left.score) return right.score - left.score;
		const timeLeft = Date.parse(left.note.updatedAt);
		const timeRight = Date.parse(right.note.updatedAt);
		if (timeRight !== timeLeft) return timeRight - timeLeft;
		return left.note.id.localeCompare(right.note.id);
	});
	const limit = clampNoteLimit(options.limit, DEFAULT_NOTE_SEARCH_LIMIT);
	return {
		query: normalized.query,
		total: scored.length,
		notes: scored.slice(0, limit).map(entry => entry.note),
	};
}

/** Export a note as Markdown with a JSON-compatible YAML front matter block. */
export function exportNoteMarkdown(note: NoteRecord): string {
	return [
		"---",
		`id: ${JSON.stringify(note.id)}`,
		`title: ${JSON.stringify(note.title)}`,
		`tags: ${JSON.stringify(note.tags)}`,
		`createdAt: ${JSON.stringify(note.createdAt)}`,
		`updatedAt: ${JSON.stringify(note.updatedAt)}`,
		"---",
		"",
		note.content,
	].join("\n");
}

function parseFrontMatterValue(raw: string): unknown {
	const trimmed = raw.trim();
	if (trimmed === "") return "";
	if (trimmed.startsWith('"') || trimmed.startsWith("[") || trimmed.startsWith("{")) {
		try {
			return JSON.parse(trimmed);
		} catch {
			return trimmed;
		}
	}
	return trimmed;
}

/** Import a Markdown note exported by {@link exportNoteMarkdown} (or plain Markdown). */
export function importNoteMarkdown(
	markdown: string,
	options: { now?: string; id?: string } = {},
): NoteRecord {
	if (typeof markdown !== "string") {
		throw new NotesWhiteboardError("INVALID_INPUT", "markdown must be a string");
	}
	if (utf8ByteLength(markdown) > MAX_NOTE_FILE_BYTES) {
		throw new NotesWhiteboardError("NOTE_TOO_LARGE", `markdown exceeds ${MAX_NOTE_FILE_BYTES} bytes`);
	}
	const normalized = markdown.replace(/\r\n?/g, "\n");
	let body = normalized;
	const metadata: Record<string, unknown> = {};
	if (normalized.startsWith("---\n")) {
		const lines = normalized.split("\n");
		let closing = -1;
		for (let index = 1; index < lines.length; index += 1) {
			if (lines[index]!.trim() === "---") {
				closing = index;
				break;
			}
		}
		if (closing !== -1) {
			for (let index = 1; index < closing; index += 1) {
				const line = lines[index]!;
				const colon = line.indexOf(":");
				if (colon <= 0) continue;
				const key = line.slice(0, colon).trim();
				if (key !== "") metadata[key] = parseFrontMatterValue(line.slice(colon + 1));
			}
			body = lines.slice(closing + 1).join("\n");
			if (body.startsWith("\n")) body = body.slice(1);
		}
	}
	let title = typeof metadata.title === "string" ? metadata.title : "";
	if (title.trim() === "") {
		const heading = /^#\s+(.+)$/m.exec(body);
		title = heading ? heading[1]!.trim() : "Untitled";
	}
	let tags: unknown = metadata.tags;
	if (typeof tags === "string") {
		tags = tags
			.split(",")
			.map(part => part.trim())
			.filter(part => part !== "");
	}
	const id = typeof metadata.id === "string" ? metadata.id : (options.id ?? "imported-note");
	const now =
		isValidTimestamp(metadata.updatedAt) && metadata.updatedAt
			? metadata.updatedAt
			: (options.now ?? new Date().toISOString());
	const validation = validateNoteInput({ id, title, content: body, tags }, { now, id });
	if (!validation.ok) {
		throw new NotesWhiteboardError("INVALID_NOTE", validation.errors.join("; "));
	}
	const note = validation.note;
	if (isValidTimestamp(metadata.createdAt)) note.createdAt = metadata.createdAt;
	if (isValidTimestamp(metadata.updatedAt)) note.updatedAt = metadata.updatedAt;
	return note;
}
