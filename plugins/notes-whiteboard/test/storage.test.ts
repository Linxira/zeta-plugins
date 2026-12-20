import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { NotesWhiteboardError } from "../src/errors.ts";
import { MAX_NOTE_CONTENT_BYTES, MAX_NOTE_FILE_BYTES } from "../src/notes.ts";
import {
	MAX_SCENE_BYTES,
	MAX_WHITEBOARD_FILE_BYTES,
	getNote,
	getWhiteboard,
	isWithinRoot,
	listNotes,
	resolveContainedPath,
	resolveNotePath,
	resolveStorageRoot,
	resolveWhiteboardPath,
	saveNote,
	saveWhiteboard,
	searchStoredNotes,
} from "../src/storage.ts";

const NOW = "2026-01-02T03:04:05.000Z";
const LATER = "2026-01-03T00:00:00.000Z";
const LATER_STILL = "2026-01-04T00:00:00.000Z";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), `zeta-notes-whiteboard-${prefix}-`));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe("storage root resolution", () => {
	test("prefers ctx.storage.dataDir, then plugin dataDir, then project .zeta fallback", () => {
		const base = makeTempDir("root");
		const hostDir = path.join(base, "host-data");
		const pluginDir = path.join(base, "plugin-data");
		expect(resolveStorageRoot({ storage: { dataDir: hostDir }, cwd: base }, pluginDir)).toBe(
			path.resolve(hostDir),
		);
		expect(resolveStorageRoot({ storage: {}, cwd: base }, pluginDir)).toBe(path.resolve(pluginDir));
		expect(resolveStorageRoot({ cwd: base }, undefined)).toBe(
			path.resolve(base, ".zeta", "notes-whiteboard"),
		);
	});

	test("reads do not create a missing storage root", () => {
		const base = makeTempDir("missing");
		const root = path.join(base, "not-created");
		expect(listNotes(root).total).toBe(0);
		expect(getNote(root, "missing")).toBeUndefined();
		expect(getWhiteboard(root, "missing")).toBeUndefined();
		expect(fs.existsSync(root)).toBe(false);
	});
});

describe("path containment", () => {
	test("accepts relative paths that stay inside the root", () => {
		const root = makeTempDir("path");
		const resolved = resolveContainedPath(root, "notes/abc.json");
		expect(resolved).toBe(path.join(root, "notes", "abc.json"));
		expect(isWithinRoot(root, resolved)).toBe(true);
	});

	test("rejects traversal, absolute paths, drive letters, control bytes, and empty segments", () => {
		const root = makeTempDir("traversal");
		const badPaths = [
			"",
			".",
			"..",
			"../escape.json",
			"notes/../../escape.json",
			"notes/../escape.json",
			"..\\escape.json",
			"notes\\..\\..\\escape.json",
			"/etc/passwd",
			"C:\\Windows\\win.ini",
			"notes//abc.json",
			"notes/./abc.json",
			"notes/abc.json/",
			"notes/\u0000abc.json",
			"notes/\u0001abc.json",
		];
		for (const bad of badPaths) {
			let thrown: unknown;
			try {
				resolveContainedPath(root, bad);
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toBeInstanceOf(NotesWhiteboardError);
			const code = (thrown as NotesWhiteboardError).code;
			expect(["INVALID_PATH", "PATH_ESCAPE"]).toContain(code);
		}
	});

	test("entity id paths reject separators and traversal", () => {
		const root = makeTempDir("ids");
		expect(() => resolveNotePath(root, "../escape")).toThrow(NotesWhiteboardError);
		expect(() => resolveWhiteboardPath(root, "a/b")).toThrow(NotesWhiteboardError);
		expect(() => resolveNotePath(root, "CON")).toThrow(NotesWhiteboardError);
		try {
			resolveNotePath(root, "../../etc/passwd");
		} catch (error) {
			expect((error as NotesWhiteboardError).code).toBe("INVALID_ID");
		}
		expect(resolveNotePath(root, "note-1")).toBe(path.join(root, "notes", "note-1.json"));
	});
});

describe("note storage", () => {
	test("creates, updates, lists, filters, and searches notes inside the root", () => {
		const root = makeTempDir("notes");
		const created = saveNote(
			root,
			{ id: "note-1", title: "First Note", content: "# First\n\nhello world", tags: ["one"] },
			{ now: NOW },
		);
		expect(created.created).toBe(true);
		expect(created.note.schemaVersion).toBe(1);
		expect(fs.existsSync(path.join(root, "notes", "note-1.json"))).toBe(true);

		const loaded = getNote(root, "note-1");
		expect(loaded).toEqual(created.note);

		const updated = saveNote(
			root,
			{ id: "note-1", title: "Updated Note", content: "updated body", tags: ["two", "Two"] },
			{ now: LATER },
		);
		expect(updated.created).toBe(false);
		expect(updated.note.createdAt).toBe(NOW);
		expect(updated.note.updatedAt).toBe(LATER);
		expect(updated.note.tags).toEqual(["two"]);

		const generated = saveNote(
			root,
			{ title: "Generated Note", content: "alpha generated" },
			{ now: LATER_STILL },
		);
		expect(generated.created).toBe(true);
		expect(generated.note.id).toMatch(/^note-generated-note-[0-9a-f]{8}$/);
		expect(generated.note.id.length).toBeLessThanOrEqual(64);

		const listed = listNotes(root);
		expect(listed.total).toBe(2);
		expect(listed.notes.map(note => note.id)).toEqual([generated.note.id, "note-1"]);
		expect(listed.notes[0]).not.toHaveProperty("content");

		const byTag = listNotes(root, { tag: "TWO" });
		expect(byTag.total).toBe(1);
		expect(byTag.notes[0].id).toBe("note-1");

		const found = searchStoredNotes(root, "updated");
		expect(found.total).toBe(1);
		expect(found.notes[0].id).toBe("note-1");
		expect(found.notes[0].content).toBe("updated body");

		const empty = searchStoredNotes(root, "", { limit: 1 });
		expect(empty.total).toBe(2);
		expect(empty.notes).toHaveLength(1);
	});

	test("rejects oversized note content and traversal ids without writing", () => {
		const parent = makeTempDir("reject-note");
		const root = path.join(parent, "store");
		expect(() =>
			saveNote(root, {
				id: "too-big",
				title: "Big",
				content: "a".repeat(MAX_NOTE_CONTENT_BYTES + 1),
			}),
		).toThrow(NotesWhiteboardError);
		expect(fs.existsSync(path.join(root, "notes", "too-big.json"))).toBe(false);

		expect(() => saveNote(root, { id: "../escape", title: "Escape", content: "x" })).toThrow(
			NotesWhiteboardError,
		);
		try {
			saveNote(root, { id: "../escape", title: "Escape", content: "x" });
		} catch (error) {
			expect((error as NotesWhiteboardError).code).toBe("INVALID_ID");
		}
		expect(fs.existsSync(path.join(parent, "escape.json"))).toBe(false);
		expect(fs.existsSync(path.join(parent, "notes", "escape.json"))).toBe(false);
	});

	test("skips corrupt/oversized files in listings but rejects them on strict reads", () => {
		const root = makeTempDir("corrupt");
		saveNote(root, { id: "good", title: "Good", content: "alpha", tags: [] }, { now: NOW });
		fs.writeFileSync(path.join(root, "notes", "bad.json"), "{not json", "utf8");
		fs.writeFileSync(path.join(root, "notes", "huge.json"), "x".repeat(MAX_NOTE_FILE_BYTES + 10), "utf8");

		expect(() => getNote(root, "bad")).toThrow(NotesWhiteboardError);
		try {
			getNote(root, "bad");
		} catch (error) {
			expect((error as NotesWhiteboardError).code).toBe("INVALID_NOTE");
		}
		expect(() => getNote(root, "huge")).toThrow(NotesWhiteboardError);
		try {
			getNote(root, "huge");
		} catch (error) {
			expect((error as NotesWhiteboardError).code).toBe("NOTE_TOO_LARGE");
		}
		expect(listNotes(root).notes.map(note => note.id)).toEqual(["good"]);
		expect(searchStoredNotes(root, "alpha").notes.map(note => note.id)).toEqual(["good"]);
	});
});

describe("whiteboard storage", () => {
	const baseScene = {
		type: "excalidraw",
		version: 2,
		elements: [
			{ id: "r1", type: "rectangle", x: 0, y: 0, width: 100, height: 50 },
			{ id: "t1", type: "text", x: 10, y: 60, width: 120, height: 20, text: "Hello" },
		],
		appState: {},
		files: {},
	};

	test("saves, updates, and loads a validated whiteboard document", () => {
		const root = makeTempDir("boards");
		const saved = saveWhiteboard(root, { id: "board-1", title: "Board One", scene: baseScene }, { now: NOW });
		expect(saved.created).toBe(true);
		expect(saved.elementCount).toBe(2);
		expect(saved.bounds).toEqual({ minX: 0, minY: 0, maxX: 130, maxY: 80, width: 130, height: 80 });
		expect(fs.existsSync(path.join(root, "whiteboards", "board-1.json"))).toBe(true);

		const loaded = getWhiteboard(root, "board-1");
		expect(loaded?.id).toBe("board-1");
		expect(loaded?.title).toBe("Board One");
		expect(loaded?.scene.elements).toHaveLength(2);

		const updated = saveWhiteboard(
			root,
			{ id: "board-1", scene: JSON.stringify({ ...baseScene, elements: [] }) },
			{ now: LATER },
		);
		expect(updated.created).toBe(false);
		expect(updated.document.title).toBe("Board One");
		expect(updated.document.createdAt).toBe(NOW);
		expect(updated.document.updatedAt).toBe(LATER);
		expect(updated.elementCount).toBe(0);
		expect(getWhiteboard(root, "missing-board")).toBeUndefined();
	});

	test("rejects invalid or oversized scenes, traversal ids, and corrupt files", () => {
		const root = makeTempDir("bad-boards");
		expect(() =>
			saveWhiteboard(root, {
				id: "bad-scene",
				title: "Bad",
				scene: { type: "excalidraw", version: 3, elements: [] },
			}),
		).toThrow(NotesWhiteboardError);
		expect(fs.existsSync(path.join(root, "whiteboards", "bad-scene.json"))).toBe(false);

		const oversized = JSON.stringify({
			type: "excalidraw",
			version: 2,
			elements: [],
			appState: { pad: "x".repeat(MAX_SCENE_BYTES) },
		});
		expect(() => saveWhiteboard(root, { id: "huge", title: "Huge", scene: oversized })).toThrow(
			NotesWhiteboardError,
		);
		try {
			saveWhiteboard(root, { id: "huge", title: "Huge", scene: oversized });
		} catch (error) {
			expect((error as NotesWhiteboardError).code).toBe("SCENE_TOO_LARGE");
		}
		expect(fs.existsSync(path.join(root, "whiteboards", "huge.json"))).toBe(false);

		expect(() => saveWhiteboard(root, { id: "../escape", scene: baseScene })).toThrow(NotesWhiteboardError);
		expect(() => getWhiteboard(root, "../../etc")).toThrow(NotesWhiteboardError);

		fs.mkdirSync(path.join(root, "whiteboards"), { recursive: true });
		fs.writeFileSync(path.join(root, "whiteboards", "corrupt.json"), "{oops", "utf8");
		fs.writeFileSync(
			path.join(root, "whiteboards", "oversize.json"),
			"x".repeat(MAX_WHITEBOARD_FILE_BYTES + 10),
			"utf8",
		);
		expect(() => getWhiteboard(root, "corrupt")).toThrow(NotesWhiteboardError);
		try {
			getWhiteboard(root, "corrupt");
		} catch (error) {
			expect((error as NotesWhiteboardError).code).toBe("INVALID_WHITEBOARD");
		}
		try {
			getWhiteboard(root, "oversize");
		} catch (error) {
			expect((error as NotesWhiteboardError).code).toBe("WHITEBOARD_TOO_LARGE");
		}
	});
});
