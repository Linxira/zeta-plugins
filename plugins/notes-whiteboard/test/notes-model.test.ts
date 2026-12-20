import { describe, expect, test } from "bun:test";
import {
	MAX_NOTE_CONTENT_BYTES,
	MAX_NOTE_TAGS,
	NOTE_SCHEMA_VERSION,
	exportNoteMarkdown,
	importNoteMarkdown,
	normalizeNoteQuery,
	renderMarkdownSafe,
	searchNotes,
	stripMarkdown,
	summarizeMarkdown,
	validateNoteInput,
	validateNoteRecord,
	type NoteRecord,
} from "../src/notes.ts";
import { NotesWhiteboardError } from "../src/errors.ts";

const NOW = "2026-01-02T03:04:05.000Z";
const LATER = "2026-01-03T00:00:00.000Z";

function makeNote(overrides: Partial<NoteRecord> = {}, now = NOW): NoteRecord {
	const result = validateNoteInput(
		{
			id: "note-alpha",
			title: "Alpha Project",
			content: "alpha beta body",
			tags: ["guide"],
		},
		{ now },
	);
	if (!result.ok) throw new Error(result.errors.join("; "));
	return { ...result.note, ...overrides };
}

describe("note model validation", () => {
	test("builds a canonical schemaVersion 1 note with normalized tags and summary", () => {
		const result = validateNoteInput(
			{
				id: "my-note",
				title: "  My Note  ",
				content: "# Heading\n\n**bold** and [label](https://example.com)",
				tags: [" Work ", "work", "ideas"],
			},
			{ now: NOW },
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.note.schemaVersion).toBe(NOTE_SCHEMA_VERSION);
		expect(result.note.id).toBe("my-note");
		expect(result.note.title).toBe("My Note");
		expect(result.note.tags).toEqual(["Work", "ideas"]);
		expect(result.note.summary).toBe("Heading bold and label");
		expect(result.note.createdAt).toBe(NOW);
		expect(result.note.updatedAt).toBe(NOW);
	});

	test("updating an existing note preserves createdAt and advances updatedAt", () => {
		const existing = makeNote();
		const result = validateNoteInput(
			{ id: existing.id, title: "Updated", content: "new body", tags: [] },
			{ now: LATER, existing },
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.note.createdAt).toBe(NOW);
		expect(result.note.updatedAt).toBe(LATER);
		expect(result.note.title).toBe("Updated");
	});

	test("rejects missing or malformed fields", () => {
		const cases: unknown[] = [
			null,
			{ id: "n1", title: "", content: "x" },
			{ id: "n1", title: "x".repeat(201), content: "x" },
			{ id: "n1", title: "bad\nline", content: "x" },
			{ id: "n1", title: "ok", content: "a".repeat(MAX_NOTE_CONTENT_BYTES + 1) },
			{ id: "n1", title: "ok", content: "bad\u0000" },
			{ id: "../escape", title: "ok", content: "x" },
			{ id: "n1", title: "ok", content: "x", tags: "not-array" },
			{ id: "n1", title: "ok", content: "x", tags: Array.from({ length: MAX_NOTE_TAGS + 1 }, (_, i) => `tag${i}`) },
			{ id: "n1", title: "ok", content: "x", tags: ["x".repeat(49)] },
			{ id: "n1", title: "ok", content: "x", tags: ["ok", 3] },
		];
		for (const input of cases) {
			const result = validateNoteInput(input, { now: NOW });
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.errors.length).toBeGreaterThan(0);
		}
	});

	test("validateNoteRecord enforces schemaVersion and timestamp integrity", () => {
		const note = makeNote();
		expect(validateNoteRecord(note).ok).toBe(true);
		const wrongVersion = validateNoteRecord({ ...note, schemaVersion: 2 });
		expect(wrongVersion.ok).toBe(false);
		const badTimestamp = validateNoteRecord({ ...note, updatedAt: "not-a-date" });
		expect(badTimestamp.ok).toBe(false);
		const badTags = validateNoteRecord({ ...note, tags: "guide" });
		expect(badTags.ok).toBe(false);
	});
});

describe("Markdown helpers", () => {
	test("stripMarkdown and summarizeMarkdown remove syntax and truncate", () => {
		const markdown = "# Title\n\n> quote\n\n- item **bold** `code`\n\n```js\nconst x = 1;\n```";
		const plain = stripMarkdown(markdown);
		expect(plain).not.toContain("#");
		expect(plain).not.toContain("**");
		expect(plain).toContain("Title");
		expect(plain).toContain("item bold code");
		expect(plain).toContain("const x = 1;");
		const long = summarizeMarkdown("a".repeat(500), 20);
		expect(Array.from(long).length).toBeLessThanOrEqual(20);
		expect(long.endsWith("…")).toBe(true);
	});

	test("renderMarkdownSafe escapes raw HTML and blocks unsafe URLs/images", () => {
		const html = renderMarkdownSafe(
			"# Hi\n\n<script>alert(1)</script>\n\n[bad](javascript:alert(1)) [good](https://example.com/a?b=1&c=2)\n\n![alt](https://evil.example/x.png)\n\n- **bold** and `code`",
		);
		expect(html).not.toContain("<script>");
		expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
		expect(html).not.toContain("<img");
		expect(html).not.toContain("javascript:");
		expect(html).not.toContain('href="javascript');
		expect(html).toContain('href="https://example.com/a?b=1&amp;c=2"');
		expect(html).toContain("rel=\"noopener noreferrer\"");
		expect(html).toContain("<h1>Hi</h1>");
		expect(html).toContain("<strong>bold</strong>");
		expect(html).toContain("<code>code</code>");
		expect(html).toContain("alt");
	});

	test("renderMarkdownSafe rejects quoted/whitespace link URLs", () => {
		const html = renderMarkdownSafe('[x](https://example.com/"onmouseover=alert(1))');
		expect(html).not.toContain("<a ");
		expect(html).toContain("x");
	});

	test("exportNoteMarkdown and importNoteMarkdown round-trip", () => {
		const note = makeNote({
			title: "Round Trip",
			content: "# Round Trip\n\nBody text\n",
			tags: ["a", "b"],
		});
		const markdown = exportNoteMarkdown(note);
		expect(markdown.startsWith("---\n")).toBe(true);
		const imported = importNoteMarkdown(markdown, { now: LATER });
		expect(imported.id).toBe(note.id);
		expect(imported.title).toBe(note.title);
		expect(imported.content).toBe(note.content);
		expect(imported.tags).toEqual(note.tags);
		expect(imported.createdAt).toBe(note.createdAt);
		expect(imported.updatedAt).toBe(note.updatedAt);
	});

	test("importNoteMarkdown handles plain Markdown with a heading title", () => {
		const imported = importNoteMarkdown("# Plain Heading\n\nSome text", {
			now: NOW,
			id: "plain-note",
		});
		expect(imported.id).toBe("plain-note");
		expect(imported.title).toBe("Plain Heading");
		expect(imported.content).toContain("Some text");
	});
});

describe("note search", () => {
	const older = makeNote(
		{ id: "a", title: "Alpha Project", content: "beta content", tags: ["gamma"], updatedAt: "2026-01-01T00:00:00.000Z" },
	);
	const newer = makeNote(
		{ id: "b", title: "Beta Notes", content: "mentions alpha", tags: ["project"], updatedAt: "2026-01-05T00:00:00.000Z" },
	);
	const other = makeNote(
		{ id: "c", title: "Other", content: "nothing here", tags: [], updatedAt: "2026-01-04T00:00:00.000Z" },
	);
	const notes = [older, newer, other];

	test("ranks title matches ahead of content matches and requires all terms", () => {
		const single = searchNotes(notes, "ALPHA");
		expect(single.notes.map(note => note.id)).toEqual(["a", "b"]);
		const allTerms = searchNotes(notes, "alpha project");
		expect(allTerms.notes.map(note => note.id)).toEqual(["a", "b"]);
		expect(searchNotes(notes, "gamma").notes.map(note => note.id)).toEqual(["a"]);
		expect(searchNotes(notes, "unknown").total).toBe(0);
	});

	test("empty query returns newest first and limit clamps output while preserving total", () => {
		const empty = searchNotes(notes, "");
		expect(empty.notes.map(note => note.id)).toEqual(["b", "c", "a"]);
		const limited = searchNotes(notes, "", { limit: 1 });
		expect(limited.notes).toHaveLength(1);
		expect(limited.total).toBe(3);
		const zeroClamped = searchNotes(notes, "", { limit: 0 });
		expect(zeroClamped.notes).toHaveLength(1);
	});

	test("rejects invalid or overly long queries", () => {
		expect(() => normalizeNoteQuery(42)).toThrow(NotesWhiteboardError);
		expect(() => normalizeNoteQuery("a".repeat(201))).toThrow(NotesWhiteboardError);
		try {
			normalizeNoteQuery("a".repeat(201));
		} catch (error) {
			expect(error).toBeInstanceOf(NotesWhiteboardError);
			expect((error as NotesWhiteboardError).code).toBe("INVALID_QUERY");
		}
	});
});
