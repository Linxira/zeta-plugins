# research-roundtable

Bounded multi-participant research roundtables for Zeta. The first slice ships a
pure roundtable engine plus one extension factory registering:

| Surface | Name | Purpose |
| --- | --- | --- |
| Tool | `research_roundtable` | Run a **discussion → critique → synthesis** roundtable through an injected model-call adapter, with evidence citations, budgets, cancellation, and an optional note/memory handoff. |
| Command | `/roundtable` | Run the same workflow from the prompt bar with inline flags. |

The plugin contains no network client, credentials, timers beyond the run
timeout, or background scheduler. On the host it delegates every model call to
the session's existing `ctx.runEphemeralTurn` side-turn API (`tools: false`);
tests inject a mock adapter instead.

## Layout

```
package.json          zeta manifest (extension + en/zh locales)
plugin.json           catalogue metadata
index.ts              extension factory, host adapter, tool + command, args parser
src/roundtable.ts     pure state machine (no imports, no I/O)
locales/en.json       English messages
locales/zh.json       Chinese messages (key-identical to en)
test/roundtable.test.ts  engine tests
test/plugin.test.ts      host wiring, manifest, locales, command tests
```

## Roundtable semantics

Roles and participants:

- Default roster: `researcher` (discussion), `critic` (critique),
  `synthesizer` (synthesis). Supplying `participants` replaces the roster;
  roles are `researcher`, `critic`, `synthesizer`, or `generalist`.
- `discussion` turns are spoken by every non-`synthesizer` participant in roster
  order (all participants if only synthesizers exist).
- `critique` turns are spoken by `critic` participants, else by all
  non-`synthesizer` participants, else by everyone.
- Each cycle runs discussion then critique in round `r` (`1..rounds`); one final
  `synthesis` turn runs in round `rounds + 1`, spoken by the first
  `synthesizer` (or the first participant when none exist).
- Every turn receives the normalized notes, evidence list, and prior transcript
  (including failed turns, clearly marked).

Degradation when only one participant or model is available:

- A default roster with a single model in `models` collapses to one `solo`
  participant (`generalist`) that speaks in all three phases.
- An explicit single-participant roster runs all phases with that participant
  (self-critique is allowed) and sets `degradation.degraded = true` with reason
  `single-participant`.
- If all effective participants resolve to the same model, `single-model` is
  added. The roundtable still completes and produces a report.

## Budgets, cancellation, and timeout

Defaults and hard caps (`src/roundtable.ts`):

| Limit | Default | Hard cap |
| --- | --- | --- |
| `rounds` (discussion/critique cycles) | `1` | `5` |
| `maxTurns` (adapter calls) | `24` | `100` |
| `maxTokens` (input + output, pre-call + reported/estimated) | `60000` | `2_000_000` |
| `maxCostUsd` (adapter-reported) | `2` | `100` |
| `timeoutMs` (whole run) | `180000` | `1_800_000` |

- Limits are clamped with deterministic `warnings`; `limits` in the result
  records the effective values.
- Before each turn the engine checks turns, tokens, and cost. If a cap is
  reached, it stops scheduling further turns and returns
  `status: "budget_exhausted"` with the stop reason (`max-turns`, `max-tokens`,
  `max-cost`).
- Token usage comes from adapter-reported `usage`; missing or invalid values
  fall back to a deterministic estimate (`ceil(chars / 4)`). Failed turns charge
  the estimated input tokens so a failing adapter cannot loop unboundedly.
- `signal` (host cancellation) and `timeoutMs` abort the in-flight adapter call
  through the `AbortSignal` passed in the request. The engine also races the
  adapter promise so a non-cooperative adapter cannot hang the run. Results then
  have `status: "cancelled"` or `"timeout"` with `stopReason: "signal" |
  "timeout"` and a deterministic fallback report from completed turns.
- If synthesis succeeded, `report.generatedBy` is `"adapter"`; otherwise the
  engine assembles a deterministic transcript/evidence report
  (`generatedBy: "fallback"`).

## Evidence and citations

- `evidence` accepts `{ id?, title?, url?, snippet? }` items (or plain strings).
  Items get stable ids `S1..Sn` unless a valid custom id (letters/digits/`_`/`-`,
  starting with a letter) is supplied; duplicates by URL or identical title +
  snippet are dropped, and ids stay unique.
- Prompts list evidence as `[S1] Title — url` and instruct participants to cite
  bracket ids. Citations are extracted from output text and an optional
  `citations` array, filtered to known evidence ids, deduplicated in order.
- `result.evidence` lists all normalized evidence; `result.report.citations`
  lists the evidence actually cited across successful turns.

## Model-call adapter contract

`runRoundtable(request, adapter, options)` is pure and test-friendly:

```ts
type ModelCallAdapter = (request: ModelCallRequest) =>
  | Promise<{ text: string; usage?: { inputTokens?: number; outputTokens?: number; costUsd?: number }; citations?: string[] } | string>
  | { text: string; usage?: { inputTokens?: number; outputTokens?: number; costUsd?: number }; citations?: string[] }
  | string;
```

- The request carries `phase`, `round`, `turnIndex`, `participant`, `topic`,
  `objective`, `notes`, `evidence`, a snapshot of `transcript`, the assembled
  `prompt`, remaining `budget`, and the run's `AbortSignal`.
- Malformed adapter output (`null`, missing/non-string/empty `text`, wrong
  shape) never throws: the turn is recorded with `status: "error"` and
  `error: "malformed adapter output: ..."`, a warning is added, and later turns
  continue. Adapter throws are recorded the same way (`adapter error: ...`).
- The host adapter wraps `ctx.runEphemeralTurn({ promptText, purpose:
  "research-roundtable", tools: false, signal })` and maps the returned
  assistant usage to `inputTokens` / `outputTokens` / `costUsd` when present.
  It deliberately does not pass an output-token cap (some host transports reject
  that option); token/cost budgets are enforced between turns and exposed to
  adapters in `request.budget`. If the session has no `runEphemeralTurn`, the
  tool and command return a clear "adapter unavailable" error without making
  model calls.
- `createResearchRoundtablePlugin(pi, { createAdapter })` allows embedders/tests
  to inject another adapter; the default export calls it with the host adapter.

## Note / memory handoff

- `notes` (tool) / `--note TEXT` (command) inject explicit caller notes into
  every prompt.
- `memoryQuery` (tool) / `--memory-query TEXT` (command) performs a read-only
  `ctx.memory.search(query, { limit: 5, signal })` when the host has a memory
  runtime and adds up to five snippets as notes. A missing or failing memory
  runtime does not fail the run; `details.handoff.memory` records
  `{ requested, available, query?, notesAdded, error? }`.
- Every successful tool result includes `details.handoff` with the notes/memory
  metadata, a deterministic `summary` (report + sources), and a report snapshot,
  so a memory plugin or the caller can persist it.
- `/roundtable ... --save-memory` is an explicit user action: if the host has
  `ctx.memory.save`, it writes the same handoff summary
  (`context: "research-roundtable"`, `source: "roundtable"`). The tool itself is
  read-only (`approval: "read"`).

## Usage

Tool parameters (all except `topic` optional):

```json
{
  "topic": "Compare local-first sync architectures",
  "objective": "Recommend one for a small team",
  "notes": ["Prior decision: stay offline-capable"],
  "evidence": [{ "title": "Docs", "url": "https://example.invalid/docs", "snippet": "..." }],
  "participants": [
    { "id": "a", "name": "Analyst", "role": "researcher", "model": "model-a" },
    { "id": "b", "name": "Reviewer", "role": "critic", "model": "model-b" },
    { "id": "c", "name": "Editor", "role": "synthesizer", "model": "model-a" }
  ],
  "models": ["model-a", "model-b"],
  "rounds": 2,
  "maxTurns": 12,
  "maxTokens": 40000,
  "maxCostUsd": 0.5,
  "timeoutMs": 90000,
  "memoryQuery": "sync architecture decisions"
}
```

Slash command:

```
/roundtable local-first sync architectures --rounds 2 --note "stay offline-capable" --max-tokens 40000
/roundtable "compare CRDT vs OT" --model model-a,model-b --memory-query "previous findings" --save-memory
```

Flags: `--rounds`, `--max-turns`, `--max-tokens`, `--max-cost`/`--max-cost-usd`,
`--timeout-ms`, `--note` (repeatable), `--objective`, `--model`/`--models`
(comma-separated, repeatable), `--memory-query`, `--save-memory`, `--help`.
Quoted values and `--flag=value` forms are supported; unknown flags are rejected
with the usage line.

## Testing

```bash
bun test
```

from this folder. Tests are offline, deterministic, and cover round ordering,
round/turn/token/cost caps, cancellation and timeout, malformed/throwing
adapters, citation extraction and evidence normalization, single-participant /
single-model degradation, memory handoff, manifest/locale parity, and the
extension tool/command wiring with a fake host.

## Safety and limitations

- No network calls, credentials, or secrets in the plugin; model access is only
  through the injected adapter. Evidence and notes are treated as data in
  prompts, but the plugin does not sandbox model output.
- The tool declares `approval: "read"` because it writes nothing locally; model
  side-turns still consume provider tokens/cost under the host's policy and
  budgets.
- The default host adapter uses the session's current model; per-participant
  `model` labels are passed to the adapter for hosts/adapters that can route
  them, but the default side-turn path does not switch provider models.
- `/roundtable ... --save-memory` persistence depends on the host `ctx.memory`
  runtime; the plugin never writes files or memory implicitly.
- Final reports are plain text/Markdown from the synthesis turn (or a
  deterministic fallback); artifact conversion/export is intentionally out of
  scope for this slice.
