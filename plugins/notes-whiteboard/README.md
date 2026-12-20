# Notes & Whiteboard (`@linxiraos/zeta-plugin-notes-whiteboard`)

Offline Markdown notes and Excalidraw-compatible whiteboards for Zeta. The
plugin stores data only under the Host-managed plugin storage root, validates
every path lexically inside that root, and caps note/scene sizes. Nothing loads
from an external CDN, script, stylesheet, font, or image URL.

## Contents

| File | Purpose |
| --- | --- |
| `index.ts` | Extension factory: six tools and two slash commands. |
| `src/notes.ts` | Pure note model (`schemaVersion: 1`), search, summary, safe Markdown HTML renderer, Markdown export/import. |
| `src/whiteboard.ts` | Pure Excalidraw-compatible scene validator (`type: "excalidraw"`, `version: 2`), element/scene bounds, document schema (`schemaVersion: 1`), JSON import/export. |
| `src/storage.ts` | Host storage root resolution, contained read/write, size caps, note/whiteboard persistence. |
| `src/common.ts`, `src/errors.ts` | Shared validation helpers and typed error codes. |
| `pages/notes.html` | Self-contained local Markdown workspace/editor/preview. |
| `pages/whiteboard.html` | Self-contained local canvas preview/editor for scene JSON. |
| `plugin.json` | Catalogue manifest declaring both pages as `html` panels. |
| `locales/en.json`, `locales/zh.json` | Key-identical command message catalogues. |

## Tools

| Tool | Approval | Input | Result |
| --- | --- | --- | --- |
| `notes_create` | `write` | `{ id?, title, content, tags? }` | Creates or updates `notes/<id>.json`; returns `{ created, note, bytes, path }`. Updating preserves `createdAt`. |
| `notes_search` | `read` | `{ query, limit? }` | All whitespace terms must match title, tags, or content; returns matching full note records (`query`, `count`, `total`, `notes`). Empty query lists recent notes. |
| `notes_list` | `read` | `{ limit?, tag? }` | Metadata only (`id`, `title`, `summary`, `tags`, timestamps, `sizeBytes`), newest first. |
| `whiteboard_validate` | `read` | `{ scene }` (object or JSON string) | `{ valid: true, type, version, elementCount, bytes, bounds }` or `{ valid: false, code, errors }`. Never writes. |
| `whiteboard_save` | `write` | `{ id?, title?, scene }` | Validates and writes `whiteboards/<id>.json`; returns document metadata and bounds. |
| `whiteboard_load` | `read` | `{ id }` | Returns the validated document and `scene`; throws `WHITEBOARD_NOT_FOUND` when absent. |

All tools return machine-readable JSON in both `content[0].text` and `details`.
Failure codes are prefixed in the thrown message (`INVALID_ID`, `PATH_ESCAPE`,
`INVALID_NOTE`, `NOTE_TOO_LARGE`, `INVALID_SCENE`, `SCENE_TOO_LARGE`,
`WHITEBOARD_NOT_FOUND`, …).

## Commands

- `/notes-whiteboard [list [limit] | search <terms> | pages]` — status/help
  with storage root and note count, note listing, note search, or the two page
  URLs.
- `/notes-search <terms>` — quick note search.

## Storage, containment, and limits

The storage root is resolved in this order:

1. `ctx.storage.dataDir` (Host-managed plugin data root, provided to tool and
   panel calls);
2. `pi.storage.dataDir` (plugin storage exposed at extension load);
3. `<cwd>/.zeta/notes-whiteboard` (project-local `.zeta/` fallback).

Layout:

```text
<root>/
  notes/<id>.json
  whiteboards/<id>.json
```

- **Ids**: `[A-Za-z0-9][A-Za-z0-9._-]*`, max 64 chars, no `..`, no trailing
  dot, no Windows reserved device names. Ids become filenames only after this
  check; slash/backslash/percent traversal is rejected.
- **Paths**: `resolveContainedPath` rejects empty paths, NUL/control bytes,
  absolute paths, drive letters, `.`/`..`/empty segments, and any normalized
  result outside the root. Existing reads additionally reject symlinks and
  verify `realpath` containment; writes verify the parent directory and refuse
  to overwrite non-regular files. Writes use a same-directory temp file and
  rename.
- **Caps**:
  - Note content: 128 KiB UTF-8 (`MAX_NOTE_CONTENT_BYTES`); serialized note
    file: 512 KiB (`MAX_NOTE_FILE_BYTES`); title 200 chars; 32 tags × 48 chars.
  - Scene JSON: 512 KiB serialized (`MAX_SCENE_BYTES`), 2000 elements, 4096
    points per line/arrow/freedraw, coordinates within ±1,000,000 with
    non-negative width/height and in-bounds right/bottom edges, text 10,000
    chars, 64 embedded files per scene, inline `data:` file URLs only.
  - Whiteboard document file: 1 MiB (`MAX_WHITEBOARD_FILE_BYTES`).
  - List limit clamps to 1–200 (default 50); search limit defaults to 20.

## Data model

### Markdown note (`schemaVersion: 1`)

```json
{
  "schemaVersion": 1,
  "id": "note-welcome-1a2b3c4d",
  "title": "Welcome",
  "content": "# Hello\n\nMarkdown body",
  "tags": ["guide"],
  "summary": "Hello Markdown body",
  "createdAt": "2026-01-01T00:00:00.000Z",
  "updatedAt": "2026-01-01T00:00:00.000Z"
}
```

Pure helpers in `src/notes.ts`: `validateNoteInput`, `validateNoteRecord`,
`searchNotes`, `summarizeMarkdown`, `stripMarkdown`, `renderMarkdownSafe`,
`exportNoteMarkdown`, `importNoteMarkdown`, `toNoteSummary`.

`renderMarkdownSafe` escapes all text, never passes raw HTML through, reduces
images to alt text, and restricts links to `http(s)`/`mailto`. The notes page
uses the same rules with DOM APIs (`createElement`/`textContent`) rather than
HTML string sinks.

### Whiteboard scene (Excalidraw-compatible)

Stored as a document wrapper:

```json
{
  "schemaVersion": 1,
  "id": "sample-board",
  "title": "Sample Board",
  "createdAt": "2026-01-01T00:00:00.000Z",
  "updatedAt": "2026-01-01T00:00:00.000Z",
  "scene": {
    "type": "excalidraw",
    "version": 2,
    "source": "zeta-notes-whiteboard",
    "elements": [
      { "id": "r1", "type": "rectangle", "x": 0, "y": 0, "width": 120, "height": 80 }
    ],
    "appState": {},
    "files": {}
  }
}
```

Supported element types: `rectangle`, `ellipse`, `diamond`, `line`, `arrow`,
`text`, `freedraw`, `image`, `frame`. Validation rejects wrong/unknown
versions, duplicate or unsafe ids, non-finite or out-of-bounds geometry,
malformed points, non-string text, unsafe links, non-`data:` file URLs,
prototype-pollution keys (`__proto__`, `constructor`, `prototype`), and
oversized payloads. `computeSceneBounds` returns the axis-aligned union of
element rectangles and points.

Pure helpers in `src/whiteboard.ts`: `validateScene`, `importScene`,
`exportScene`, `computeSceneBounds`, `validateWhiteboardDocument`.

## Pages

`plugin.json` declares two `html` panels:

- `pages/notes.html` — local workspace: search, note list, title/tags/content
  editor, and a live read-safe Markdown preview.
- `pages/whiteboard.html` — local editor: scene JSON textarea, canvas preview
  (Canvas 2D, no external images), add/select/drag/delete elements, validate,
  save/load.

Both pages are single self-contained HTML files with inline CSS and inline
script, no external requests, and a restrictive CSP meta tag
(`default-src 'none'; connect-src 'none'; …`). When the Host injects
`window.__zetaPage` (protocol v1), the pages call the plugin's own tools via
`callTool` (`notes_search`, `notes_create`, `whiteboard_validate`,
`whiteboard_save`, `whiteboard_load`) and ignore bridge absence otherwise,
falling back to local sample data/`localStorage` in a guarded try/catch. No
page uses `innerHTML`, `eval`, `fetch`, `XMLHttpRequest`, or event-handler
attributes.

## Tests

Run from this folder with no installed dependencies:

```bash
bun test
```

Coverage includes path traversal/containment, size limits, note search and
Markdown export/import, malformed/oversized/incompatible whiteboard scenes,
end-to-end tool execution against a temporary host storage root, manifest and
locale parity, and static page safety checks.

## Notes and limitations

- This is a clean-room implementation; it uses Excalidraw-compatible JSON
  shapes but ships no Excalidraw bundle, assets, or external code.
- Scenes render a read-only-safe subset in the local canvas preview
  (rectangle/ellipse/diamond/line/arrow/freedraw/text plus placeholders for
  frames/images); full Excalidraw editing is out of scope.
- The pages talk to tools through the Host page bridge when available; the
  host may truncate very large tool details/text blocks, so the local preview
  is best for typical note/board sizes.
- Size/search limits are intentional; there is no cloud sync, network call,
  telemetry, or credential handling.
