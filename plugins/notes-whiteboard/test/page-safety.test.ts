import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");

const PAGES = [
	{
		file: "pages/notes.html",
		title: "Notes",
		expectedTools: ["notes_search", "notes_create"],
	},
	{
		file: "pages/whiteboard.html",
		title: "Whiteboard",
		expectedTools: ["whiteboard_validate", "whiteboard_save", "whiteboard_load"],
	},
] as const;

function readPage(relative: string): string {
	return fs.readFileSync(path.join(ROOT, relative), "utf8");
}

function stripScripts(html: string): string {
	return html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "<script></script>");
}

function extractScripts(html: string): Array<{ attributes: string; code: string }> {
	const scripts: Array<{ attributes: string; code: string }> = [];
	const pattern = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
	let match: RegExpExecArray | null;
	while ((match = pattern.exec(html)) !== null) {
		scripts.push({ attributes: match[1] ?? "", code: match[2] ?? "" });
	}
	return scripts;
}

describe("plugin pages are self-contained and read-safe", () => {
	for (const page of PAGES) {
		describe(page.file, () => {
			const html = readPage(page.file);
			const markup = stripScripts(html);
			const scripts = extractScripts(html);

			test("has a restrictive CSP and local inline script only", () => {
				expect(html.toLowerCase().startsWith("<!doctype html>")).toBe(true);
				expect(html).toMatch(/http-equiv="Content-Security-Policy"/i);
				expect(html).toContain("default-src 'none'");
				expect(html).toContain("connect-src 'none'");
				expect(html).toContain("script-src 'unsafe-inline'");
				expect(html).toContain("style-src 'unsafe-inline'");
				expect(html).toContain("base-uri 'none'");
				expect(html).toContain("form-action 'none'");
				expect(scripts).toHaveLength(1);
				expect(scripts[0]!.attributes).not.toMatch(/\bsrc\s*=/i);
				expect(scripts[0]!.code.trim().length).toBeGreaterThan(0);
				expect(() => new Function(scripts[0]!.code)).not.toThrow();
			});

			test("references no external scripts, styles, images, or URLs", () => {
				expect(html).not.toMatch(/https?:\/\//i);
				expect(html).not.toMatch(/@import\b/i);
				expect(html).not.toContain("url(");
				expect(html).not.toMatch(/\bsrc\s*=/i);
				expect(html).not.toMatch(/\bhref\s*=/i);
				expect(html).not.toMatch(/<link\b/i);
				expect(html).not.toMatch(/<img\b/i);
				expect(html).not.toMatch(/<iframe\b/i);
				expect(html).not.toMatch(/<object\b/i);
				expect(html).not.toMatch(/<embed\b/i);
				expect(html).not.toMatch(/<form\b/i);
			});

			test("avoids dynamic code/HTML/network sinks and inline handlers", () => {
				expect(html).not.toMatch(/\binnerHTML\b/);
				expect(html).not.toMatch(/\bouterHTML\b/);
				expect(html).not.toMatch(/\binsertAdjacentHTML\b/);
				expect(html).not.toMatch(/\bdocument\.write\b/);
				expect(html).not.toMatch(/\beval\s*\(/);
				expect(html).not.toMatch(/\bnew\s+Function\b/);
				expect(html).not.toMatch(/javascript\s*:/i);
				expect(html).not.toMatch(/\bfetch\s*\(/);
				expect(html).not.toMatch(/\bXMLHttpRequest\b/);
				expect(html).not.toMatch(/\bWebSocket\b/);
				expect(html).not.toMatch(/\bEventSource\b/);
				expect(html).not.toMatch(/\bsendBeacon\b/);
				expect(html).not.toMatch(/\bwindow\.open\s*\(/);
				expect(html).not.toMatch(/\bdocument\.cookie\b/);
				expect(html).not.toMatch(/\bpostMessage\s*\(/);
				expect(markup).not.toMatch(/<[a-z][^>]*\s+on[a-z]+\s*=/i);
			});

			test("renders with safe DOM APIs and declares its host tools", () => {
				expect(html).toContain("textContent");
				expect(html).toContain("addEventListener");
				expect(html).toContain("window.__zetaPage");
				expect(html).toContain("callTool");
				expect(html).toMatch(/createElement|getContext\("2d"\)/);
				for (const tool of page.expectedTools) {
					expect(html).toContain(`"${tool}"`);
				}
			});
		});
	}

	test("whiteboard page uses a local canvas preview and includes editor controls", () => {
		const html = readPage("pages/whiteboard.html");
		expect(html).toContain("<canvas");
		expect(html).toContain('id="board-canvas"');
		expect(html).toContain("getContext(\"2d\")");
		expect(html).toContain("Validate");
		expect(html).toContain("Save");
		expect(html).toContain("Load");
	});

	test("notes page includes a searchable workspace, editor, and preview", () => {
		const html = readPage("pages/notes.html");
		expect(html).toContain('id="note-search"');
		expect(html).toContain('id="note-list"');
		expect(html).toContain('id="note-title"');
		expect(html).toContain('id="note-content"');
		expect(html).toContain('id="preview"');
		expect(html).toContain("Markdown");
		expect(html).toContain("createElement");
		expect(html).toContain("replaceChildren");
	});
});
