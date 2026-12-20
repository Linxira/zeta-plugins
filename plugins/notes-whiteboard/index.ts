import type { ExtensionAPI } from "@linxiraos/zeta";
import { utf8ByteLength } from "./src/common.ts";
import { NotesWhiteboardError, errorMessage } from "./src/errors.ts";
import { type NoteSummary } from "./src/notes.ts";
import {
	getWhiteboard,
	listNotes,
	resolveStorageRoot,
	saveNote,
	saveWhiteboard,
	searchStoredNotes,
} from "./src/storage.ts";
import { validateScene } from "./src/whiteboard.ts";

export const PLUGIN_ID = "notes-whiteboard";

export const TOOL_NAMES = {
	notesCreate: "notes_create",
	notesSearch: "notes_search",
	notesList: "notes_list",
	whiteboardValidate: "whiteboard_validate",
	whiteboardSave: "whiteboard_save",
	whiteboardLoad: "whiteboard_load",
} as const;

export const COMMAND_NAMES = {
	notes: "notes-whiteboard",
	search: "notes-search",
} as const;

export const PAGE_ENTRIES = {
	notes: "pages/notes.html",
	whiteboard: "pages/whiteboard.html",
} as const;

export const PAGE_URLS = {
	notes: `/plugins/view/${PLUGIN_ID}/${PAGE_ENTRIES.notes}`,
	whiteboard: `/plugins/view/${PLUGIN_ID}/${PAGE_ENTRIES.whiteboard}`,
} as const;

function fieldOf(source: unknown, key: string): unknown {
	if (source !== null && typeof source === "object") return Reflect.get(source, key);
	return undefined;
}

function storageRootFor(ctx: unknown, pluginDataDir: string | undefined): string {
	const storage = fieldOf(ctx, "storage");
	const dataDir = fieldOf(storage, "dataDir");
	const cwd = fieldOf(ctx, "cwd");
	return resolveStorageRoot(
		{
			storage: { dataDir },
			cwd: typeof cwd === "string" ? cwd : undefined,
		},
		pluginDataDir,
	);
}

function translate(ctx: unknown, key: string, fallback: string): string {
	const t = fieldOf(ctx, "t");
	if (typeof t === "function") {
		try {
			const value = Reflect.apply(t, ctx, [key, fallback]);
			if (typeof value === "string" && value.length > 0) return value;
		} catch {
			// Fall back to the caller's English string.
		}
	}
	return fallback;
}

function formatTemplate(template: string, values: Record<string, string>): string {
	return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) =>
		Object.prototype.hasOwnProperty.call(values, key) ? (values[key] ?? "") : match,
	);
}

function notifyUi(ctx: unknown, message: string): void {
	const ui = fieldOf(ctx, "ui");
	const notify = fieldOf(ui, "notify");
	if (typeof notify === "function") {
		try {
			Reflect.apply(notify, ui, [message]);
		} catch {
			// Notification failure must not break the command.
		}
	}
}

function jsonResult(details: unknown) {
	const text = JSON.stringify(details);
	return {
		content: [{ type: "text" as const, text: text === undefined ? "null" : text }],
		details,
	};
}

function noteRow(ctx: unknown, note: Pick<NoteSummary, "id" | "title" | "summary">): string {
	return formatTemplate(translate(ctx, "command.row", "• {title} ({id}) — {summary}"), {
		title: note.title,
		id: note.id,
		summary: note.summary || translate(ctx, "command.row.no_summary", "(no summary)"),
	});
}

function formatSearchResults(
	ctx: unknown,
	found: { query: string; total: number; notes: Array<Pick<NoteSummary, "id" | "title" | "summary">> },
): string[] {
	if (found.notes.length === 0) {
		return [
			formatTemplate(translate(ctx, "command.search.none", 'No notes matched "{query}".'), {
				query: found.query,
			}),
		];
	}
	const lines = [
		formatTemplate(translate(ctx, "command.search.header", '{count} note(s) matched "{query}"'), {
			count: String(found.total),
			query: found.query,
		}),
	];
	for (const note of found.notes) lines.push(noteRow(ctx, note));
	return lines;
}

/**
 * Notes & Whiteboard extension factory: registers six storage-backed tools
 * (notes create/search/list, whiteboard validate/save/load) and two slash
 * commands. All file access resolves beneath the host plugin storage root (or
 * the project `.zeta/notes-whiteboard` fallback) with lexical containment.
 */
export default function notesWhiteboardPlugin(pi: ExtensionAPI): void {
	const Type = pi.typebox.Type;
	const pluginStorage = fieldOf(pi, "storage");
	const rawPluginDataDir = fieldOf(pluginStorage, "dataDir");
	const pluginDataDir = typeof rawPluginDataDir === "string" ? rawPluginDataDir : undefined;

	// The host injects the full TypeBox namespace; these fallbacks keep
	// registration working with minimal host/test shims that only provide
	// Object and String.
	const optionalSchema = (schema: unknown): unknown => {
		const builder = fieldOf(Type, "Optional");
		return typeof builder === "function" ? Reflect.apply(builder, Type, [schema]) : schema;
	};
	const arraySchema = (items: unknown, options: Record<string, unknown>): unknown => {
		const builder = fieldOf(Type, "Array");
		return typeof builder === "function"
			? Reflect.apply(builder, Type, [items, options])
			: { type: "array", items, ...options };
	};
	const numberSchema = (options: Record<string, unknown>): unknown => {
		const builder = fieldOf(Type, "Number");
		return typeof builder === "function"
			? Reflect.apply(builder, Type, [options])
			: { type: "number", ...options };
	};
	const anySchema = (options: Record<string, unknown>): unknown => {
		const builder = fieldOf(Type, "Any");
		return typeof builder === "function" ? Reflect.apply(builder, Type, [options]) : { ...options };
	};

	pi.registerTool({
		name: TOOL_NAMES.notesCreate,
		label: "Create note",
		description:
			"Create or update a Markdown note in plugin storage. Returns the saved note record (schemaVersion 1) with id, summary, tags and timestamps.",
		approval: "write",
		parameters: Type.Object({
			id: optionalSchema(
				Type.String({ description: "Optional existing note id to update (letters, digits, dot, underscore, hyphen; max 64)" }),
			),
			title: Type.String({ description: "Note title, 1-200 characters" }),
			content: Type.String({ description: "Markdown content, at most 128 KiB UTF-8" }),
			tags: optionalSchema(
				arraySchema(Type.String({ description: "Single tag, up to 48 characters" }), {
					description: "Optional tags, at most 32 unique entries",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const root = storageRootFor(ctx, pluginDataDir);
			const saved = saveNote(root, params);
			return jsonResult({
				created: saved.created,
				note: saved.note,
				bytes: saved.bytes,
				path: `notes/${saved.note.id}.json`,
			});
		},
	});

	pi.registerTool({
		name: TOOL_NAMES.notesSearch,
		label: "Search notes",
		description:
			"Search Markdown notes by whitespace-separated terms (all terms must match title, tags, or content). Returns matching note records. An empty query lists recent notes.",
		approval: "read",
		parameters: Type.Object({
			query: Type.String({ description: "Search terms, at most 200 characters; empty means list recent notes" }),
			limit: optionalSchema(numberSchema({ description: "Maximum notes to return (default 20, cap 200)" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const root = storageRootFor(ctx, pluginDataDir);
			const query = fieldOf(params, "query");
			const limit = fieldOf(params, "limit");
			const found = searchStoredNotes(root, query, {
				limit: typeof limit === "number" ? limit : undefined,
			});
			return jsonResult({
				query: found.query,
				count: found.notes.length,
				total: found.total,
				notes: found.notes,
			});
		},
	});

	pi.registerTool({
		name: TOOL_NAMES.notesList,
		label: "List notes",
		description:
			"List Markdown note metadata (id, title, summary, tags, timestamps, size) from plugin storage without content.",
		approval: "read",
		parameters: Type.Object({
			limit: optionalSchema(numberSchema({ description: "Maximum notes to return (default 50, cap 200)" })),
			tag: optionalSchema(Type.String({ description: "Optional exact tag filter" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const root = storageRootFor(ctx, pluginDataDir);
			const limit = fieldOf(params, "limit");
			const tag = fieldOf(params, "tag");
			const listed = listNotes(root, {
				limit: typeof limit === "number" ? limit : undefined,
				tag: typeof tag === "string" ? tag : undefined,
			});
			return jsonResult({
				count: listed.notes.length,
				total: listed.total,
				notes: listed.notes,
			});
		},
	});

	pi.registerTool({
		name: TOOL_NAMES.whiteboardValidate,
		label: "Validate whiteboard",
		description:
			'Validate an Excalidraw-compatible scene (type "excalidraw", version 2) without writing it. Reports malformed elements, bounds violations, external file URLs, and size-cap failures.',
		approval: "read",
		parameters: Type.Object({
			scene: anySchema({ description: "Scene JSON string or scene object" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			const validation = validateScene(fieldOf(params, "scene"));
			if (!validation.ok) {
				return jsonResult({
					valid: false,
					code: validation.code,
					errors: validation.errors,
				});
			}
			return jsonResult({
				valid: true,
				type: validation.scene.type,
				version: validation.scene.version,
				elementCount: validation.elementCount,
				bytes: validation.bytes,
				bounds: validation.bounds,
			});
		},
	});

	pi.registerTool({
		name: TOOL_NAMES.whiteboardSave,
		label: "Save whiteboard",
		description:
			"Validate and save an Excalidraw-compatible scene (type \"excalidraw\", version 2) as a whiteboard document (schemaVersion 1) in plugin storage.",
		approval: "write",
		parameters: Type.Object({
			id: optionalSchema(
				Type.String({ description: "Optional existing whiteboard id to update (max 64 characters)" }),
			),
			title: optionalSchema(Type.String({ description: "Optional board title, at most 200 characters" })),
			scene: anySchema({ description: "Scene JSON string or scene object" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const root = storageRootFor(ctx, pluginDataDir);
			const saved = saveWhiteboard(root, params);
			return jsonResult({
				saved: true,
				created: saved.created,
				id: saved.document.id,
				title: saved.document.title,
				schemaVersion: saved.document.schemaVersion,
				createdAt: saved.document.createdAt,
				updatedAt: saved.document.updatedAt,
				bytes: saved.bytes,
				elementCount: saved.elementCount,
				bounds: saved.bounds,
				path: `whiteboards/${saved.document.id}.json`,
			});
		},
	});

	pi.registerTool({
		name: TOOL_NAMES.whiteboardLoad,
		label: "Load whiteboard",
		description: "Load a saved whiteboard document (schemaVersion 1) and its validated scene by id.",
		approval: "read",
		parameters: Type.Object({
			id: Type.String({ description: "Whiteboard id" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const root = storageRootFor(ctx, pluginDataDir);
			const id = fieldOf(params, "id");
			if (typeof id !== "string") {
				throw new NotesWhiteboardError("INVALID_ID", "whiteboard id must be a string");
			}
			const document = getWhiteboard(root, id);
			if (document === undefined) {
				throw new NotesWhiteboardError("WHITEBOARD_NOT_FOUND", `whiteboard "${id}" was not found`);
			}
			const sceneResult = validateScene(document.scene);
			if (!sceneResult.ok) {
				throw new NotesWhiteboardError(sceneResult.code, sceneResult.errors.join("; "));
			}
			return jsonResult({
				schemaVersion: document.schemaVersion,
				id: document.id,
				title: document.title,
				createdAt: document.createdAt,
				updatedAt: document.updatedAt,
				bytes: utf8ByteLength(JSON.stringify(document)),
				elementCount: sceneResult.elementCount,
				bounds: sceneResult.bounds,
				scene: document.scene,
			});
		},
	});

	pi.registerCommand(COMMAND_NAMES.notes, {
		description: "Show Notes & Whiteboard status/pages, list notes, or search notes",
		handler: async (args, ctx) => {
			const text = typeof args === "string" ? args.trim() : "";
			const parts = text === "" ? [] : text.split(/\s+/);
			const subcommand = (parts[0] ?? "help").toLowerCase();
			try {
				const root = storageRootFor(ctx, pluginDataDir);
				if (subcommand === "pages") {
					notifyUi(
						ctx,
						formatTemplate(
							translate(
								ctx,
								"command.pages",
								"Notes page: {notes}\nWhiteboard page: {whiteboard}",
							),
							{ notes: PAGE_URLS.notes, whiteboard: PAGE_URLS.whiteboard },
						),
					);
					return;
				}
				if (subcommand === "list" || subcommand === "ls") {
					const limit =
						parts[1] !== undefined && Number.isFinite(Number(parts[1]))
							? Number(parts[1])
							: undefined;
					const listed = listNotes(root, { limit });
					if (listed.notes.length === 0) {
						notifyUi(ctx, translate(ctx, "command.list.empty", "No notes yet."));
						return;
					}
					notifyUi(
						ctx,
						formatTemplate(translate(ctx, "command.list.header", "{count} note(s)"), {
							count: String(listed.total),
						}),
					);
					for (const note of listed.notes) notifyUi(ctx, noteRow(ctx, note));
					return;
				}
				if (subcommand === "search") {
					const query = parts.slice(1).join(" ");
					if (query === "") {
						notifyUi(
							ctx,
							translate(ctx, "command.search.usage", "Usage: /notes-search <terms>"),
						);
						return;
					}
					const found = searchStoredNotes(root, query, { limit: 10 });
					for (const line of formatSearchResults(ctx, found)) notifyUi(ctx, line);
					return;
				}
				const listed = listNotes(root, { limit: 1 });
				const help = formatTemplate(
					translate(
						ctx,
						"command.help",
						"Notes & Whiteboard\nStorage: {root}\nNotes: {count}\nUsage: /notes-whiteboard [list [limit] | search <terms> | pages]\nPages: {notes} | {whiteboard}",
					),
					{
						root,
						count: String(listed.total),
						notes: PAGE_URLS.notes,
						whiteboard: PAGE_URLS.whiteboard,
					},
				);
				notifyUi(ctx, help);
			} catch (error) {
				notifyUi(
					ctx,
					formatTemplate(
						translate(ctx, "command.error", "Notes & Whiteboard error: {message}"),
						{ message: errorMessage(error) },
					),
				);
			}
		},
	});

	pi.registerCommand(COMMAND_NAMES.search, {
		description: "Search Markdown notes",
		handler: async (args, ctx) => {
			const query = typeof args === "string" ? args.trim() : "";
			try {
				if (query === "") {
					notifyUi(ctx, translate(ctx, "command.search.usage", "Usage: /notes-search <terms>"));
					return;
				}
				const root = storageRootFor(ctx, pluginDataDir);
				const found = searchStoredNotes(root, query, { limit: 10 });
				for (const line of formatSearchResults(ctx, found)) notifyUi(ctx, line);
			} catch (error) {
				notifyUi(
					ctx,
					formatTemplate(
						translate(ctx, "command.error", "Notes & Whiteboard error: {message}"),
						{ message: errorMessage(error) },
					),
				);
			}
		},
	});
}
