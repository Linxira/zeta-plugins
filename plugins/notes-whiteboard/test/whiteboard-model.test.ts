import { describe, expect, test } from "bun:test";
import { NotesWhiteboardError } from "../src/errors.ts";
import {
	MAX_SCENE_BYTES,
	MAX_SCENE_COORDINATE,
	MAX_SCENE_ELEMENTS,
	WHITEBOARD_SCHEMA_VERSION,
	computeSceneBounds,
	exportScene,
	importScene,
	validateScene,
	validateWhiteboardDocument,
	type WhiteboardScene,
} from "../src/whiteboard.ts";

function baseScene(): WhiteboardScene {
	return {
		type: "excalidraw",
		version: 2,
		source: "zeta-notes-whiteboard",
		elements: [
			{
				id: "rect-1",
				type: "rectangle",
				x: 10,
				y: 20,
				width: 100,
				height: 50,
				strokeColor: "#8ab4f8",
				version: 1,
			},
			{
				id: "arrow-1",
				type: "arrow",
				x: 200,
				y: 100,
				width: 50,
				height: 50,
				points: [
					[0, 0],
					[50, 50],
				],
				version: 1,
			},
		],
		appState: {},
		files: {},
	};
}

describe("whiteboard scene validation", () => {
	test("accepts a valid v2 scene, normalizes defaults, and computes bounds", () => {
		const raw = {
			type: "excalidraw",
			version: 2,
			elements: baseScene().elements,
		};
		const result = validateScene(raw);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.scene.type).toBe("excalidraw");
		expect(result.scene.version).toBe(2);
		expect(result.scene.source).toBe("zeta-notes-whiteboard");
		expect(result.scene.appState).toEqual({});
		expect(result.scene.files).toEqual({});
		expect(result.elementCount).toBe(2);
		expect(result.bytes).toBeGreaterThan(0);
		expect(result.bounds).toEqual({
			minX: 10,
			minY: 20,
			maxX: 250,
			maxY: 150,
			width: 240,
			height: 130,
		});
	});

	test("imports JSON strings and exports canonical JSON that round-trips", () => {
		const scene = baseScene();
		const text = exportScene(scene, { pretty: true });
		expect(text).toContain('"type": "excalidraw"');
		const imported = importScene(text);
		expect(imported.elements).toHaveLength(2);
		expect(imported.elements[0].id).toBe("rect-1");
		const compact = exportScene(imported);
		expect(JSON.parse(compact)).toEqual(imported);
	});

	test("rejects wrong type/version and malformed structures", () => {
		const base = baseScene();
		const invalidInputs: unknown[] = [
			null,
			"not json",
			{ ...base, type: "other" },
			{ ...base, version: 3 },
			{ ...base, version: 1 },
			{ ...base, elements: "not-array" },
			{ ...base, elements: [null] },
			{ ...base, elements: [{ ...base.elements[0], id: "" }] },
			{ ...base, elements: [{ ...base.elements[0], type: "unknown-shape" }] },
			{ ...base, elements: [base.elements[0], { ...base.elements[0] }] },
			{ ...base, elements: [{ ...base.elements[0], x: Number.NaN }] },
			{ ...base, elements: [{ ...base.elements[0], width: -1 }] },
			{ ...base, elements: [{ ...base.elements[0], x: MAX_SCENE_COORDINATE, width: 10 }] },
			{ ...base, elements: [{ id: "t", type: "text", x: 0, y: 0, width: 10, height: 10 }] },
			{ ...base, elements: [{ id: "l", type: "line", x: 0, y: 0, width: 10, height: 10 }] },
			{
				...base,
				elements: [{ id: "l", type: "line", x: 0, y: 0, width: 10, height: 10, points: [[0, 0], "bad"] }],
			},
		];
		for (const input of invalidInputs) {
			const result = validateScene(input);
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.errors.length).toBeGreaterThan(0);
		}
	});

	test("rejects oversized scenes and element/point counts", () => {
		const rawTooLarge = `{${" ".repeat(MAX_SCENE_BYTES)}}`;
		const tooLargeString = validateScene(rawTooLarge);
		expect(tooLargeString.ok).toBe(false);
		if (!tooLargeString.ok) expect(tooLargeString.code).toBe("SCENE_TOO_LARGE");

		const objectTooLarge = validateScene({
			...baseScene(),
			appState: { padding: "x".repeat(MAX_SCENE_BYTES) },
		});
		expect(objectTooLarge.ok).toBe(false);
		if (!objectTooLarge.ok) expect(objectTooLarge.code).toBe("SCENE_TOO_LARGE");

		const tooManyElements = validateScene({
			...baseScene(),
			elements: Array.from({ length: MAX_SCENE_ELEMENTS + 1 }, (_, index) => ({
				id: `el-${index}`,
				type: "rectangle",
				x: 0,
				y: 0,
				width: 10,
				height: 10,
			})),
		});
		expect(tooManyElements.ok).toBe(false);
		if (!tooManyElements.ok) expect(tooManyElements.code).toBe("SCENE_TOO_LARGE");

		const tooManyPoints = validateScene({
			...baseScene(),
			elements: [
				{
					id: "line-1",
					type: "line",
					x: 0,
					y: 0,
					width: 10,
					height: 10,
					points: Array.from({ length: 4097 }, () => [0, 0]),
				},
			],
		});
		expect(tooManyPoints.ok).toBe(false);
	});

	test("rejects external file URLs, unsafe links, and prototype keys", () => {
		const externalFile = validateScene({
			...baseScene(),
			files: { f1: { id: "f1", mimeType: "image/png", dataURL: "https://evil.example/x.png" } },
		});
		expect(externalFile.ok).toBe(false);

		const validFile = validateScene({
			...baseScene(),
			files: { f1: { id: "f1", mimeType: "image/png", dataURL: "data:image/png;base64,AAAA" } },
		});
		expect(validFile.ok).toBe(true);

		const unsafeLink = validateScene({
			...baseScene(),
			elements: [{ ...baseScene().elements[0], link: "javascript:alert(1)" }],
		});
		expect(unsafeLink.ok).toBe(false);
		const safeLink = validateScene({
			...baseScene(),
			elements: [{ ...baseScene().elements[0], link: "https://example.com/doc" }],
		});
		expect(safeLink.ok).toBe(true);

		const polluted = JSON.parse(
			'{"type":"excalidraw","version":2,"elements":[{"id":"r","type":"rectangle","x":0,"y":0,"width":10,"height":10,"__proto__":{"polluted":true}}]}',
		);
		const prototypeResult = validateScene(polluted);
		expect(prototypeResult.ok).toBe(false);
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	});

	test("computes bounds for empty scenes and point extensions", () => {
		expect(computeSceneBounds([])).toEqual({ minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 });
		const bounds = computeSceneBounds([
			{ id: "l", type: "line", x: 100, y: 100, width: 0, height: 0, points: [[-20, 10], [40, -5]] },
		]);
		expect(bounds).toEqual({ minX: 80, minY: 95, maxX: 140, maxY: 110, width: 60, height: 15 });
	});

	test("importScene and exportScene throw typed errors on invalid data", () => {
		expect(() => importScene("{bad")).toThrow(NotesWhiteboardError);
		expect(() => exportScene({ type: "excalidraw", version: 3, elements: [] })).toThrow(NotesWhiteboardError);
		try {
			importScene({ type: "excalidraw", version: 99, elements: [] });
		} catch (error) {
			expect(error).toBeInstanceOf(NotesWhiteboardError);
			expect((error as NotesWhiteboardError).code).toBe("INVALID_SCENE");
		}
	});

	test("validates whiteboard document wrappers", () => {
		const document = {
			schemaVersion: WHITEBOARD_SCHEMA_VERSION,
			id: "board-1",
			title: "Board",
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
			scene: baseScene(),
		};
		const valid = validateWhiteboardDocument(document);
		expect(valid.ok).toBe(true);
		if (valid.ok) {
			expect(valid.document.id).toBe("board-1");
			expect(valid.elementCount).toBe(2);
			expect(valid.bounds.width).toBe(240);
		}
		expect(validateWhiteboardDocument({ ...document, schemaVersion: 2 }).ok).toBe(false);
		expect(validateWhiteboardDocument({ ...document, id: "../escape" }).ok).toBe(false);
		expect(validateWhiteboardDocument({ ...document, title: "" }).ok).toBe(false);
		expect(validateWhiteboardDocument({ ...document, scene: { type: "excalidraw", version: 3, elements: [] } }).ok).toBe(false);
	});
});
