import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import notesWhiteboardPlugin, {
	COMMAND_NAMES,
	PAGE_ENTRIES,
	PAGE_URLS,
	PLUGIN_ID,
	TOOL_NAMES,
} from "../index.ts";
import { NotesWhiteboardError } from "../src/errors.ts";
import { MAX_SCENE_BYTES } from "../src/whiteboard.ts";

const ROOT = path.resolve(import.meta.dir, "..");

interface ToolLike {
	name: string;
	approval?: string;
	description?: string;
	parameters?: unknown;
	execute: (
		toolCallId: string,
		params: unknown,
		signal: undefined,
		onUpdate: undefined,
		ctx: unknown,
	) => Promise<{ content: Array<{ type: string; text: string }>; details: unknown }>;
}

interface CommandLike {
	description?: string;
	handler: (args: string, ctx: unknown) => Promise<void>;
}

function readJson<T>(relative: string): T {
	return JSON.parse(fs.readFileSync(path.join(ROOT, relative), "utf8")) as T;
}

function fakeHost(
	extra: Record<string, unknown> = {},
): {
	api: Parameters<typeof notesWhiteboardPlugin>[0];
	tools: Map<string, ToolLike>;
	commands: Map<string, CommandLike>;
} {
	const tools = new Map<string, ToolLike>();
	const commands = new Map<string, CommandLike>();
	const stringSchema = (options?: Record<string, unknown>) => ({ type: "string", ...options });
	const api = {
		typebox: {
			Type: {
				Object: (properties: unknown, options?: Record<string, unknown>) => ({
					type: "object",
					properties,
					...options,
				}),
				String: stringSchema,
				Optional: (schema: unknown) => ({ optional: true, schema }),
				Array: (items: unknown, options?: Record<string, unknown>) => ({
					type: "array",
					items,
					...options,
				}),
				Number: (options?: Record<string, unknown>) => ({ type: "number", ...options }),
				Any: (options?: Record<string, unknown>) => ({ type: "any", ...options }),
			},
		},
		registerTool: (tool: ToolLike) => {
			tools.set(tool.name, tool);
		},
		registerCommand: (name: string, command: CommandLike) => {
			commands.set(name, command);
		},
		...extra,
	};
	return {
		api: api as unknown as Parameters<typeof notesWhiteboardPlugin>[0],
		tools,
		commands,
	};
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), `zeta-notes-whiteboard-ext-${prefix}-`));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

function makeContext(root: string, notifications: string[] = []): Record<string, unknown> {
	return {
		storage: { dataDir: root },
		cwd: root,
		t: (key: string, fallback?: string) => fallback ?? key,
		ui: { notify: (message: string) => notifications.push(message) },
	};
}

describe("manifest and locales", () => {
	test("package manifest and plugin catalogue declare the expected plugin", () => {
		const pkg = readJson<{
			name: string;
			version: string;
			type: string;
			zeta: { version: string; extensions: string[]; locales: Record<string, string> };
		}>("package.json");
		expect(pkg.name).toBe("@linxiraos/zeta-plugin-notes-whiteboard");
		expect(pkg.version).toBe("0.1.0");
		expect(pkg.type).toBe("module");
		expect(pkg.zeta.version).toBe("0.1.0");
		expect(pkg.zeta.extensions).toEqual(["./index.ts"]);
		expect(pkg.zeta.locales).toEqual({ en: "locales/en.json", zh: "locales/zh.json" });
		for (const file of Object.values(pkg.zeta.locales)) {
			expect(fs.existsSync(path.join(ROOT, file))).toBe(true);
		}

		const catalogue = readJson<{
			id: string;
			official?: boolean;
			ui: { panels: Array<{ id: string; kind: string; entry?: string }> };
		}>("plugin.json");
		expect(catalogue.id).toBe(PLUGIN_ID);
		expect(catalogue.official).toBe(true);
		const htmlPanels = catalogue.ui.panels.filter(panel => panel.kind === "html");
		expect(htmlPanels.map(panel => panel.entry).sort()).toEqual(
			[PAGE_ENTRIES.notes, PAGE_ENTRIES.whiteboard].sort(),
		);
		for (const panel of htmlPanels) {
			expect(fs.existsSync(path.join(ROOT, panel.entry ?? ""))).toBe(true);
		}
	});

	test("en and zh locale catalogues have identical non-empty keys", () => {
		const en = readJson<Record<string, string>>("locales/en.json");
		const zh = readJson<Record<string, string>>("locales/zh.json");
		expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
		for (const [key, value] of Object.entries({ ...en, ...zh })) {
			expect(typeof value).toBe("string");
			expect(value.trim().length, `${key} is empty`).toBeGreaterThan(0);
		}
	});
});

describe("extension registration", () => {
	test("registers all tools with narrow approvals and both commands", () => {
		const { api, tools, commands } = fakeHost();
		notesWhiteboardPlugin(api);
		expect([...tools.keys()].sort()).toEqual(Object.values(TOOL_NAMES).sort());
		expect(tools.get(TOOL_NAMES.notesCreate)?.approval).toBe("write");
		expect(tools.get(TOOL_NAMES.whiteboardSave)?.approval).toBe("write");
		expect(tools.get(TOOL_NAMES.notesSearch)?.approval).toBe("read");
		expect(tools.get(TOOL_NAMES.notesList)?.approval).toBe("read");
		expect(tools.get(TOOL_NAMES.whiteboardValidate)?.approval).toBe("read");
		expect(tools.get(TOOL_NAMES.whiteboardLoad)?.approval).toBe("read");
		expect([...commands.keys()].sort()).toEqual(Object.values(COMMAND_NAMES).sort());
	});

	test("registers with a minimal TypeBox shim that only provides Object and String", () => {
		const tools = new Map<string, ToolLike>();
		const commands = new Map<string, CommandLike>();
		const api = {
			typebox: {
				Type: {
					Object: (shape: unknown) => shape,
					String: (options?: Record<string, unknown>) => ({ type: "string", ...options }),
				},
			},
			registerTool: (tool: ToolLike) => tools.set(tool.name, tool),
			registerCommand: (name: string, command: CommandLike) => commands.set(name, command),
		};
		expect(() =>
			notesWhiteboardPlugin(api as unknown as Parameters<typeof notesWhiteboardPlugin>[0]),
		).not.toThrow();
		expect(tools.size).toBe(6);
		expect(commands.size).toBe(2);
	});
});

describe("tool workflows", () => {
	test("note create/search/list persist under host storage with read-safe bounds", async () => {
		const temp = makeTempDir("notes");
		const hostRoot = path.join(temp, "host-data");
		const ctx = makeContext(hostRoot);
		const { api, tools } = fakeHost();
		notesWhiteboardPlugin(api);

		const createTool = tools.get(TOOL_NAMES.notesCreate)!;
		const first = await createTool.execute(
			"call-1",
			{ title: "Alpha Note", content: "# Alpha\n\nalpha beta gamma", tags: ["work"] },
			undefined,
			undefined,
			ctx,
		);
		const firstDetails = first.details as {
			created: boolean;
			note: { id: string; createdAt: string; updatedAt: string; schemaVersion: number };
		};
		expect(firstDetails.created).toBe(true);
		expect(firstDetails.note.schemaVersion).toBe(1);
		expect(firstDetails.note.id).toMatch(/^note-alpha-note-[0-9a-f]{8}$/);
		expect(JSON.parse(first.content[0]!.text)).toEqual(first.details);
		expect(fs.existsSync(path.join(hostRoot, "notes", `${firstDetails.note.id}.json`))).toBe(true);

		const second = await createTool.execute(
			"call-2",
			{
				id: firstDetails.note.id,
				title: "Alpha Note Updated",
				content: "# Alpha\n\nupdated alpha",
				tags: ["work", "notes"],
			},
			undefined,
			undefined,
			ctx,
		);
		const secondDetails = second.details as {
			created: boolean;
			note: { id: string; createdAt: string; updatedAt: string };
		};
		expect(secondDetails.created).toBe(false);
		expect(secondDetails.note.id).toBe(firstDetails.note.id);
		expect(secondDetails.note.createdAt).toBe(firstDetails.note.createdAt);

		const searchTool = tools.get(TOOL_NAMES.notesSearch)!;
		const found = await searchTool.execute(
			"call-3",
			{ query: "updated alpha" },
			undefined,
			undefined,
			ctx,
		);
		const foundDetails = found.details as {
			query: string;
			count: number;
			total: number;
			notes: Array<{ id: string; content: string }>;
		};
		expect(foundDetails.count).toBe(1);
		expect(foundDetails.notes[0].id).toBe(firstDetails.note.id);
		expect(foundDetails.notes[0].content).toContain("updated alpha");

		const listTool = tools.get(TOOL_NAMES.notesList)!;
		const listed = await listTool.execute("call-4", { tag: "notes" }, undefined, undefined, ctx);
		const listedDetails = listed.details as {
			count: number;
			notes: Array<{ id: string; title: string; content?: string }>;
		};
		expect(listedDetails.count).toBe(1);
		expect(listedDetails.notes[0].id).toBe(firstDetails.note.id);
		expect(listedDetails.notes[0].content).toBeUndefined();

		let queryError: unknown;
		try {
			await searchTool.execute("call-5", { query: 42 }, undefined, undefined, ctx);
		} catch (error) {
			queryError = error;
		}
		expect(queryError).toBeInstanceOf(NotesWhiteboardError);
		expect((queryError as NotesWhiteboardError).code).toBe("INVALID_QUERY");

		let traversalError: unknown;
		try {
			await createTool.execute(
				"call-6",
				{ id: "../escape", title: "Escape", content: "x" },
				undefined,
				undefined,
				ctx,
			);
		} catch (error) {
			traversalError = error;
		}
		expect(traversalError).toBeInstanceOf(NotesWhiteboardError);
		expect((traversalError as NotesWhiteboardError).code).toBe("INVALID_ID");
		expect(fs.existsSync(path.join(temp, "escape.json"))).toBe(false);
	});

	test("whiteboard validate/save/load work end to end and reject bad scenes", async () => {
		const temp = makeTempDir("boards");
		const hostRoot = path.join(temp, "host-data");
		const ctx = makeContext(hostRoot);
		const { api, tools } = fakeHost();
		notesWhiteboardPlugin(api);

		const validScene = {
			type: "excalidraw",
			version: 2,
			elements: [{ id: "r1", type: "rectangle", x: 0, y: 0, width: 80, height: 40 }],
		};
		const validateTool = tools.get(TOOL_NAMES.whiteboardValidate)!;
		const validResult = await validateTool.execute(
			"call-1",
			{ scene: validScene },
			undefined,
			undefined,
			ctx,
		);
		expect(validResult.details).toMatchObject({
			valid: true,
			type: "excalidraw",
			version: 2,
			elementCount: 1,
		});

		const invalidResult = await validateTool.execute(
			"call-2",
			{ scene: { type: "excalidraw", version: 9, elements: [] } },
			undefined,
			undefined,
			ctx,
		);
		expect(invalidResult.details).toMatchObject({ valid: false, code: "INVALID_SCENE" });

		const oversizedResult = await validateTool.execute(
			"call-3",
			{ scene: " ".repeat(MAX_SCENE_BYTES + 1) },
			undefined,
			undefined,
			ctx,
		);
		expect(oversizedResult.details).toMatchObject({ valid: false, code: "SCENE_TOO_LARGE" });

		const saveTool = tools.get(TOOL_NAMES.whiteboardSave)!;
		const saved = await saveTool.execute(
			"call-4",
			{ id: "board-tool", title: "Tool Board", scene: validScene },
			undefined,
			undefined,
			ctx,
		);
		expect(saved.details).toMatchObject({ saved: true, id: "board-tool", elementCount: 1 });
		expect(fs.existsSync(path.join(hostRoot, "whiteboards", "board-tool.json"))).toBe(true);

		const loadTool = tools.get(TOOL_NAMES.whiteboardLoad)!;
		const loaded = await loadTool.execute("call-5", { id: "board-tool" }, undefined, undefined, ctx);
		const loadedDetails = loaded.details as {
			id: string;
			title: string;
			scene: { type: string; version: number; elements: Array<{ id: string }> };
		};
		expect(loadedDetails.id).toBe("board-tool");
		expect(loadedDetails.title).toBe("Tool Board");
		expect(loadedDetails.scene.type).toBe("excalidraw");
		expect(loadedDetails.scene.version).toBe(2);
		expect(loadedDetails.scene.elements[0].id).toBe("r1");

		let missingError: unknown;
		try {
			await loadTool.execute("call-6", { id: "missing-board" }, undefined, undefined, ctx);
		} catch (error) {
			missingError = error;
		}
		expect(missingError).toBeInstanceOf(NotesWhiteboardError);
		expect((missingError as NotesWhiteboardError).code).toBe("WHITEBOARD_NOT_FOUND");
	});

	test("uses the project .zeta fallback and pi.storage dataDir when ctx.storage is absent", async () => {
		const fallbackTemp = makeTempDir("fallback");
		const { api, tools } = fakeHost();
		notesWhiteboardPlugin(api);
		const createTool = tools.get(TOOL_NAMES.notesCreate)!;
		const fallbackCtx = {
			cwd: fallbackTemp,
			t: (key: string, fallback?: string) => fallback ?? key,
			ui: { notify: () => {} },
		};
		const fallbackResult = await createTool.execute(
			"call-1",
			{ title: "Fallback Note", content: "computed fallback body" },
			undefined,
			undefined,
			fallbackCtx,
		);
		const fallbackId = (fallbackResult.details as { note: { id: string } }).note.id;
		expect(
			fs.existsSync(path.join(fallbackTemp, ".zeta", "notes-whiteboard", "notes", `${fallbackId}.json`)),
		).toBe(true);

		const piTemp = makeTempDir("pi-storage");
		const pluginDataDir = path.join(piTemp, "plugin-storage");
		const { api: piApi, tools: piTools } = fakeHost({
			storage: { dataDir: pluginDataDir },
		});
		notesWhiteboardPlugin(piApi);
		const piCreateTool = piTools.get(TOOL_NAMES.notesCreate)!;
		const piCtx = {
			cwd: path.join(piTemp, "other-cwd"),
			t: (key: string, fallback?: string) => fallback ?? key,
			ui: { notify: () => {} },
		};
		const piResult = await piCreateTool.execute(
			"call-2",
			{ title: "Plugin Storage Note", content: "plugin storage body" },
			undefined,
			undefined,
			piCtx,
		);
		const piId = (piResult.details as { note: { id: string } }).note.id;
		expect(fs.existsSync(path.join(pluginDataDir, "notes", `${piId}.json`))).toBe(true);
	});
});

describe("commands", () => {
	test("notes-whiteboard and notes-search report status, lists, searches, and pages", async () => {
		const temp = makeTempDir("commands");
		const hostRoot = path.join(temp, "host-data");
		const ctx = makeContext(hostRoot);
		const { api, tools, commands } = fakeHost();
		notesWhiteboardPlugin(api);
		await tools.get(TOOL_NAMES.notesCreate)!.execute(
			"call-1",
			{ id: "cmd-note", title: "Command Note", content: "searchable command content", tags: ["cli"] },
			undefined,
			undefined,
			ctx,
		);

		const notifications: string[] = [];
		const commandCtx = makeContext(hostRoot, notifications);
		const notesCommand = commands.get(COMMAND_NAMES.notes)!;
		await notesCommand.handler("", commandCtx);
		const help = notifications.join("\n");
		expect(help).toContain(hostRoot);
		expect(help).toContain("Notes: 1");
		expect(help).toContain(PAGE_URLS.notes);

		notifications.length = 0;
		await notesCommand.handler("list", commandCtx);
		expect(notifications.join("\n")).toContain("Command Note");

		notifications.length = 0;
		await notesCommand.handler("search searchable", commandCtx);
		expect(notifications.join("\n")).toContain("matched");

		notifications.length = 0;
		await notesCommand.handler("pages", commandCtx);
		expect(notifications.join("\n")).toContain(PAGE_URLS.notes);
		expect(notifications.join("\n")).toContain(PAGE_URLS.whiteboard);

		notifications.length = 0;
		const searchCommand = commands.get(COMMAND_NAMES.search)!;
		await searchCommand.handler("command", commandCtx);
		expect(notifications.join("\n")).toContain("Command Note");

		notifications.length = 0;
		await searchCommand.handler("", commandCtx);
		expect(notifications.join("\n")).toContain("Usage");

		notifications.length = 0;
		await searchCommand.handler("q".repeat(201), commandCtx);
		expect(notifications.join("\n")).toContain("INVALID_QUERY");
	});

	test("uses ctx.t for localized command output", async () => {
		const temp = makeTempDir("localized");
		const hostRoot = path.join(temp, "host-data");
		const zh = readJson<Record<string, string>>("locales/zh.json");
		const notifications: string[] = [];
		const ctx = {
			storage: { dataDir: hostRoot },
			cwd: hostRoot,
			t: (key: string, fallback?: string) => zh[key] ?? fallback ?? key,
			ui: { notify: (message: string) => notifications.push(message) },
		};
		const { api, commands } = fakeHost();
		notesWhiteboardPlugin(api);
		await commands.get(COMMAND_NAMES.notes)!.handler("pages", ctx);
		expect(notifications.join("\n")).toContain("笔记页面：");
	});
});
