# memory-layered

Official Zeta plugin slice for a four-layer memory model with explicit scopes, explicit review/promotion, deterministic lexical search, bounded extraction, citation-bearing recall packing, pruning, and bounded export/import. It runs entirely in-process with an in-memory store by default; it imports no filesystem or network modules and never requests credentials or external sends.

## Installation

The package is `@linxiraos/zeta-plugin-memory-layered` with a `zeta` manifest (`extensions: ["./index.ts"]`, `locales: en/zh`). From this folder:

```bash
bun test
```

Tests are offline and dependency-free; they stub the host `ExtensionAPI` and session manager.

## Memory layers

| Layer | Name | Purpose | Default scope | Max content | Review window |
| --- | --- | --- | --- | --- | --- |
| `L1` | session summary | Temporary working memory for one session; replaceable summary | conversation / DM / namespace | 2000 chars | 1 day |
| `L2` | core | Stable facts and preferences; `coreKey` enables upsert | conversation / DM / Team / namespace; persona only via promotion | 1000 chars | 30 days |
| `L3` | diary | Timestamped events, decisions and changes (`occurredAt`) | conversation / DM / Team / namespace | 4000 chars | 14 days |
| `L4` | knowledge | External documents and imported knowledge | conversation / DM / Team / namespace | 16000 chars | 45 days |

Record IDs are generated sequentially (`mem_1`, `mem_2`, ...) unless preserved by import. The store defaults to 5000 records (`createMemoryStore({ maxRecords })` overrides it); `remember` rejects with `store-full` rather than auto-deleting anything. All stored text fields are passed through credential redaction (`src/redact.ts`).

## Scopes and privacy

Scope keys align with Zeta's IM memory contract:

| Kind | Key format |
| --- | --- |
| `persona` | `im-persona:<instance>:<profile>` |
| `conversation` | `im-conversation:<instance>:<profile>:<conversation>[:thread:<thread>]` |
| `dm` | `im-dm:<instance>:<profile>:<conversation>` |
| `team` | `team:<teamId>` (explicit Team-safe shared scope) |
| `namespace` | legacy single namespace, default `local` |

Every segment is encoded injectively (`scopeSegment` encodes bytes outside `[A-Za-z0-9._-]` as `~HH`), so distinct tuples never collide.

`resolveScopeContext` builds the read set for an entrance:

- `group`: `[persona, conversation]`, write = conversation, promotion = persona.
- `dm`: `[persona, dm]`, write = dm, promotion = persona. A DM cannot carry a thread.
- `team`: `[persona, team, conversation]`, write = conversation, promotion = persona. Requires `teamId`.
- Default entrance kind is `group`; an unclassified entrance is never guessed to be a DM.

`assertSafeReadSet` fails closed: group and Team read sets reject DM/namespace scopes, group rejects Team scope, group/Team allow at most one conversation (and one Team) scope, and a DM read set may include only persona plus one private DM scope. Tool inputs cannot widen scopes; the plugin resolves access exclusively from the host session via `sessionManager.getMemoryScopes()` (and `getMemoryNamespace()` / `getSessionId()`), falling back to the legacy namespace as audience `local`. Malformed host bindings produce `{ ok: false, reason: "invalid-request" }` or a command error.

## Explicit promotion and review

The persona scope is never written by ordinary remember operations, imports, or tool parameters:

- `store.remember` rejects persona scopes with `persona-scope-reserved`.
- `store.importData` structurally validates persona records, then skips them with `skippedPersona` and a warning.
- Only `store.promote` writes persona, and only when `reviewed === true` and a non-empty single-line `reviewer` are supplied. The fact comes from either an explicit `fact` string or a current-scope `L2` `recordId` (a provided `fact` may refine that record). Source scopes must be `conversation` or `dm`; the target must be a `persona` scope.
- The fact must be a single-line distilled claim (max 500 chars). Secrets (`password`, tokens, bearer/base64 data), control characters, multiline dumps, role-prefixed transcripts (`user:`, `assistant:`), attachment markup, message/chat/thread identifiers, and long base64 runs are rejected with a reason; nothing is silently redacted or truncated on promotion.
- A successful promotion upserts an `L2` persona record (deduplicated by normalized content or `coreKey`), records provenance (`promotedFrom`, `source: "memory-promotion"`), leaves the source conversation record untouched, and appends a `PromotionAudit` (timestamp, scopes, fact, reviewer, note, record/audit ids). Re-promoting the same fact returns `deduplicated: true` and still audits the explicit decision.
- `memory_layered_promote` requires `reviewed: true` and `reviewer` at runtime. The `/memory-layered promote <fact>` slash command is the explicit user-facing promotion surface and records reviewer `"user-command"` (localized).

`review` lists visible memories with age, `dueForReview` (age ≥ layer review window), and `promotable` (an `L2` record in the current non-persona write scope when a persona binding exists). L1 summaries only appear for the current `sessionId`; when the host has no `sessionManager.getSessionId()` (or returns blank), every L1 write/read/review/status/search/command operation consistently uses the effective id `local-session`.

## Search and deduplication

Search is deterministic lexical ranking (`scoreRecord`):

- exact normalized phrase in content: +8; in metadata (title/coreKey/source/tags): +5;
- each matching query token: +2 in content, +1.25 in metadata, plus a small token-length bonus;
- token coverage bonus (`matched / total * 1.5`) and a small importance factor (`importance * 0.5`);
- ties break by newer `createdAt`, then record id ascending. Empty query lists recent visible records with score 0; unmatched non-empty queries return `[]`. Limits default to 10 and clamp to 100.
- L1 records are filtered to the effective `sessionId` (`local-session` when the host has none); other layers ignore session id.

Deduplication uses NFKC + lowercase + collapsed whitespace:

- `L1`: one summary per `(scope, sessionId)`; a new content replaces the existing summary (`updated`), identical content and metadata is a `duplicate`.
- `L2`: matching `coreKey` in the same scope updates the existing record; matching normalized content in the same scope is a `duplicate`.
- `L3`/`L4`: matching normalized content in the same layer and scope is a `duplicate`.
- Tags (max 16, max 48 chars each) dedupe case-insensitively; title/source/content limits are enforced per layer.

## Extraction

`src/extract.ts` is a pure parser/validator/applier used by `memory_layered_extract`:

- Input may be an object or a JSON string. Leading/trailing Markdown json code fences are stripped and only the first balanced JSON object is parsed; trailing prose is ignored.
- Root shape: `{ core: [...], diary: [...] }`. Core actions are `upsert`, `delete`, `none`; diary actions are `add`, `none`. At most 5 core and 5 diary entries are considered; extras are reported as skipped with a limit warning.
- Core keys match `[a-z0-9_.-]+` and are at most 64 chars. Values and diary summaries are normalized to one line and must be 1–1000 chars. Tags are at most 16 × 48 chars.
- Confidence gates: core upsert ≥ 0.6, core delete ≥ 0.9, diary add ≥ 0.55. Lower-confidence entries are skipped, never stored. Malformed envelopes return structured `errors`, and item-level problems populate `skipped`; parsing never throws for bad input.
- Every stored text field is checked with the existing credential redaction. Entries carrying credentials are skipped with a warning rather than silently stored.
- `buildExtractionPrompt(text, options)` builds the bounded side-turn prompt (original wording; no prompts copied from other projects), with optional `now`, `context`, `maxCore`, `maxDiary` and `maxTextChars`.
- `applyExtraction(store, parsed, { scope, sessionId, now, source })` upserts L2 records by `coreKey`, appends L3 records (using `occurred_at`, else the supplied `now`, else the store clock), and deletes L2 records by key. Persona scope is rejected before any mutation.
- `store.deleteCore({ scope, coreKey })` validates the scope/key, refuses the persona scope, and returns `{ deleted, record? }`; indexes stay consistent so the key can be upserted again.
- The `memory_layered_extract` tool accepts `extraction`, or `text` (capped at 20,000 chars) plus `context`. When `extraction` is absent it calls `ctx.runEphemeralTurn` with the extraction prompt and parses the reply; without a side-turn it returns `extraction-unavailable`. Results include `applied`, `skipped` and `warnings`.

## Recall and context packing

`src/recall.ts` packs visible records into a bounded, citation-bearing context string:

- Token estimate: ASCII = 4 characters/token; CJK and other non-ASCII code points = 1 token each.
- `maxTokens` defaults to 1200 and is hard-capped at 4000. `limit` defaults to 20 and is capped at 100.
- Sections are emitted in layer order `L1`, `L2`, `L3`, `L4`; L1 is restricted to the current session (effective `local-session` when the host has none).
- Records are deduplicated by NFKC/collapsed-whitespace content. Ranking combines the store's lexical score with record importance and a recency factor.
- Each context line carries a `[mem_id]` citation; long records are clipped with `…` to stay inside the budget. The result is `{ context, sections, hits, usage }`, with usage reporting `maxTokens`, `usedTokens`, `remainingTokens`, counts and truncation.
- `memory_layered_recall` accepts `query`, optional `layers`, `limit` and `maxTokens`, and uses `store.search` plus `store.list` for L1. There is no embeddings or provider layer.

## Pruning, export/import and persistence

- `prune()` applies each layer's review window by default and removes non-persona records older than the window; persona records are protected unless `includePersona: true`. `maxAgeDays` overrides per layer (`null` disables expiry), `maxRecordsPerLayer` and `maxTotal` drop oldest removable records first (ties by id). Indexes stay consistent after removal.
- `exportData()` returns `{ format: "zeta-memory-layered", version: 1, exportedAt, records, promotions? }`, with optional scope/layer filters, `includeAudits` (audits default off), and a `maxRecords` bound (default 5000; throws `MemoryTransferError` code `too-many-records`).
- `importData(payload, { maxRecords = 1000, maxBytes = 1_000_000 })` accepts an object or JSON string. Root format/version/array shape, record count, UTF-8 byte size, every record field, timestamps, layer rules, tag/content limits, and scope key shapes are validated before any mutation (all-or-nothing). Malformed input throws `MemoryTransferError` with codes such as `malformed-json`, `malformed-payload`, `unsupported-format`, `unsupported-version`, `payload-too-large`, `too-many-records`, `malformed-record`, `invalid-options`, and `store-limit`. Duplicate records are skipped (`skippedDuplicates`); persona records are skipped (`skippedPersona`) with warnings. Imports never overwrite existing records, and exported `promotions` audit entries are ignored on import.
- Optional local persistence: construct the store with a callback adapter (`load()` returns a serialized snapshot or `undefined`/`null`; `save(text)` stores it; both may be sync or async). `await store.hydrate()` imports the saved snapshot; `await store.persist()` writes `JSON.stringify(store.exportData())`. No filesystem or network module is imported by the plugin. Because hydration uses the same import gate, persona records are not restored into persona from a snapshot; re-promote through the explicit surface if needed.
- `createMemoryLayeredPlugin(pi, { store?, adapter?, now?, maxRecords? })` is the extension factory; the default export delegates to it. With an adapter, hydration is lazy and happens once on the first operation (`handle.ready` exposes the same promise). Successful remember, extract, promote, import, prune and delete-core operations persist a fresh snapshot. A load or save failure is returned as a warning; in-memory data is never discarded by a persistence error.

```ts
import { createMemoryStore } from "./src/store.ts";
import { createMemoryLayeredPlugin } from "./index.ts";

const store = createMemoryStore({
  adapter: {
    load: async () => hostStorage.read("memory-layered.json"),
    save: async text => hostStorage.write("memory-layered.json", text),
  },
});

// The store adapter can also be supplied directly to the extension factory.
const handle = createMemoryLayeredPlugin(pi, {
  adapter: {
    load: async () => hostStorage.read("memory-layered.json"),
    save: async text => hostStorage.write("memory-layered.json", text),
  },
  now: () => new Date(),
  maxRecords: 5000,
});
await handle.ready;
```

## Tools and slash command

| Tool | Approval | Purpose |
| --- | --- | --- |
| `memory_layered_status` | `read` | Visible counts by layer/scope, due-for-review count, layer metadata, and the resolved host access binding |
| `memory_layered_search` | `read` | Search visible memories; optional `layers` and `limit` |
| `memory_layered_recall` | `read` | Pack query-relevant memory into a bounded, `[mem_id]`-cited context; optional `layers`, `limit`, `maxTokens` |
| `memory_layered_remember` | `write` | Store in the current host write scope (`L1`–`L4`); persona is refused |
| `memory_layered_extract` | `write` | Apply a bounded core/diary extraction object, or extract from `text` through `ctx.runEphemeralTurn`; persona is never written |
| `memory_layered_review` | `read` | Review-due items and promotable current-scope `L2` candidates; optional `layer`, filters, `limit` |
| `memory_layered_promote` | `write` | Explicit reviewed promotion to persona; requires `reviewed: true` and `reviewer` |

Command `/memory-layered` supports `status`, `search <query>`, `recall [query]`, `remember <L1-L4> <text>`, `review`, `promote <fact>`, `export`, `import <json>`, `prune`, and `help`. `import` and `prune` are restricted to local (legacy namespace) sessions; scoped sessions export only their validated read scopes.

Locales live in `locales/en.json` and `locales/zh.json` with identical flat keys. Tool descriptions and labels are static English; command/tool messages use `ctx.t` with English fallbacks.

## Limitations of this slice

- The default store is in-memory per extension factory invocation; persistence requires wiring the optional callback adapter.
- Search and recall are lexical ranking only; no embeddings/vector index or provider layer is used.
- Extraction is deterministic parsing/validation. A model side-turn is used only when the host supplies `ctx.runEphemeralTurn` and the caller provides `text`; otherwise extraction is unavailable.
- No declarative panels or HTML pages are declared.
- Persona promotion is local to the store; integration with Zeta's backend persona promotion storage (audit journal under the agent memory root) is represented by the in-store `PromotionAudit` trail and should be connected when a host storage adapter exists.
- Behavioral references were rewritten clean-room from CMYKE (four-level memory tiering, review windows, dedupe/import semantics) and N-T-AI (SQLite-style long-term memory scopes) without copying source, prompts, or assets.
