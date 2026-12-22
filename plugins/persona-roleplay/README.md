# persona-roleplay

Official Zeta plugin slice for a human-like roleplay timing policy in group chat, private chat, and autonomous livestreams. It decides **speak**, **wait**, or **silent** — nothing else. It does not generate text, does not call models, and imports no network, filesystem, or model modules.

The core (`src/roleplay.ts`) is pure and deterministic: the clock and RNG are injectable, all state transitions are in-process, and malformed input returns a structured invalid decision instead of throwing.

## Installation and tests

The package is `@linxiraos/zeta-plugin-persona-roleplay` (`0.0.1`) with a `zeta` manifest for `1.0.0` (`extensions: ["./index.ts"]`, `locales: en/zh`). From this folder:

```bash
bun test
```

Tests are offline and dependency-free. They stub the host `ExtensionAPI` and cover the policy math, timing, caps, manifest/locale parity, tools, command, host-only config rejection, and the no-I/O boundary.

## What it registers

| Surface | Kind | Purpose |
| --- | --- | --- |
| `persona_roleplay_status` | Tool, `read` | Current mode/config, pending batch, predicted next arrival, debt, rounds/allowance, mood, last decision, capabilities, and blocked Host-only capabilities. |
| `persona_roleplay_decide` | Tool, `write` | Submit one message (`text`) and/or a batch (`messages`, up to 64 entries of `id`/`text`) and receive a timing decision. Host-only config fields in arguments are rejected. |
| `/persona-roleplay` | Command | `status`, `decide <text>`, `reset`, or `help`. |

Host wiring:

```ts
import { configurePersonaRoleplay, createPersonaRoleplayExtension } from "./index.ts";

configurePersonaRoleplay({ config: { cadence: "fast", frequency: 0.55 } });
const engine = createPersonaRoleplayExtension(pi);
```

`createPersonaRoleplayExtension(pi, options)` returns the engine directly. Pass explicit `options` to bypass the module-level host config. The Host drives `silent_check` and `timed_wait` triggers from its own scheduler:

```ts
const engine = createPersonaRoleplayExtension(pi, {
	config: { mode: "stream", cadence: "natural", frequency: 0.6 },
	now: () => Date.now(),
	rng: Math.random,
});

engine.ingest({ id: "m1", text: "hello", userName: "Alice" });
const decision = engine.decide({ trigger: "messages" });
if (decision.action === "wait") {
	setTimeout(() => engine.decide({ trigger: "timed_wait" }), decision.delayMs);
}
```

## Decision semantics

### Actions and triggers

- `action`: `speak`, `wait`, or `silent`.
- `trigger`: `messages`, `silent_check`, `timed_wait`, or `mention`.
- `delayMs`: how long the Host should wait before re-checking a `wait` decision (0 for speak/silent).
- `reason`: a stable machine code such as `mention`, `debounce`, `probability_gate`, `debt_repayment`, `allowance_exhausted`, `silent_check_wait`, `silent_check_no_speech`, `silent_check_initiative`, or `invalid_input`.
- `priority`: `100` mention, `60` normal speak, `45–50` silent-check speak, `20–22` wait, `6–10` silent, `0` invalid/none.

A malformed decide input (`null`, a primitive, an unknown trigger, a non-list `messages` field, an all-invalid message list, or a non-string `text`) returns `{ valid: false, action: "silent", reason: "invalid_input" }` with zeroed batch data. It never throws, even if the injected clock or RNG throws. When `messages` and `text` are both supplied, `messages` is ingested first and `text` is appended as one more message.

### Tool batch input

`persona_roleplay_decide` accepts `text`, `messages`, or both:

- `messages` is an array of `{ id, text, at?, userName?, mentionsBot?, replyToBot? }` entries. `id` and `text` are required non-empty strings; `id` feeds the engine dedupe set, so replayed entries are ignored.
- The combined call accepts at most **64** messages (batch entries plus a trailing `text`). More is rejected at the tool boundary instead of being silently dropped.
- Each entry's `mentionsBot`/`replyToBot` keeps the mention bypass for that entry. The top-level `mention`/`replyToBot` flags apply to `text`; when `text` is omitted they mark the last batch entry.
- Requests that carry neither input, an empty batch without text, a non-array `messages`, a non-string `text`, or a malformed entry fail before engine state changes (a whitespace-only `text` counts as absent):
  - `invalid_input` — neither `text` nor a usable `messages` entry was supplied.
  - `invalid_messages` — `messages` is not an array or an entry lacks a non-empty `id`/`text`; `invalid` lists `{ index, field }`.
  - `batch_too_large` — more than 64 messages were submitted; `limit` and `count` are included.
- Successful responses include `ingested: { accepted, duplicates, invalid, dropped }`, so replayed IDs and caps are observable.

### Batch ingestion and caps

- Message IDs are deduplicated in a bounded insertion-order map (256 entries).
- A pending batch accepts at most **64 messages**, **2,000 chars per message**, and **20,000 chars total**. Extra messages are dropped and flagged `pending.truncated`; overlong text is sliced. The decide tool rejects batches beyond 64 up front, so this cap applies to direct engine/Host ingestion and to accumulated pending state.
- Arrival timestamps are clamped to the engine clock (never future-dated) and the last 16 positive inter-arrival gaps feed silent-check prediction.
- Recognised message aliases: `id`/`messageId`, `text`/`content`, `at`/`timestamp`, `userName`/`user`/`user.name`.
- A batch is consumed by `speak` and `silent`; `wait` keeps it for the next check.

### Debounce

Non-mention messages wait out a cadence window measured from the latest arrival:

| Cadence | Window |
| --- | --- |
| `fast` | 450 ms |
| `natural` | 1,200 ms |
| `steady` | 2,400 ms |

A `timed_wait` trigger before expiry waits again with the remaining delay.

### Probability gate

For non-mention batches, `p = clamp(frequency, 0, 1)^2`. The gate draws once from the injected RNG; a failed draw produces `silent` with reason `probability_gate`. `frequency` is Host-only.

`mode: "private"` is a direct conversation: it keeps the cadence debounce but bypasses the probability gate, debt, and planner allowance, speaking with reason `private` once the batch is quiet. Mentions remain immediate.

### Mentions

`mentionsBot`, `replyToBot`, `mention`, `replyTo` matching `botName`, or text containing `@botName` bypass **debounce**, the **probability gate**, **debt**, and the planner allowance. Trigger `mention` forces the same path. Mention decisions report `probability: 1`, `delayMs: 0`, and do not consume a planner round.

### Planner allowance, rounds, and debt

- `allowance = min(ceil(16 * frequency), frequency < 0.5 ? 8 : 16)`.
- The allowance refills on a sliding host-configurable window (`roundWindowMs`, default 10 minutes, clamped 1s–1h).
- Speaking consumes one round. An accepted non-mention batch beyond the allowance becomes `silent` with reason `allowance_exhausted` and adds one debt (max 16).
- While debt is positive, the next accepted non-mention batch becomes `silent` with reason `debt_repayment` and repays exactly one debt.
- Debt never blocks mentions. Failed probability draws do not create debt.

### Silent check

`silent_check` predicts the next arrival as the latest arrival plus the mean of recent positive inter-arrival gaps (fallback: twice the cadence window, clamped 250 ms–120 s). It waits until the predicted time, then samples the RNG **once**. A passing sample responds to the pending batch (`silent_check`) or initiates with an empty batch (`silent_check_initiative`); a failing sample returns `silent_check_no_speech` and schedules the next check one mean interval later. New messages reset the prediction. The pending batch also respects its cadence window before sampling.

### Quote likelihood

`quoteProbability` is exported for tests and Host diagnostics:

- `never` → 0; `occasionally` → base 0.15; `often` → base 0.35.
- Distance factor: `1 / (1 + 0.15 * distance)`.
- Burst factor: `1 + min(0.30, 0.05 * (burst - 1))`.
- Length factor: `1 + min(0.30, length / 10,000)`.
- Final value clamped to 0–1 and rounded to four decimals.

A speaking decision samples quote likelihood, reports it in `quote.probability`, and includes `quote.targetMessageId` only when `quote.quote` is true. The engine targets the latest non-empty message in the batch. Quote frequency is Host-only.

### Attention drift

Drift affects `style.toneHints` only; no prompt text is produced.

| Drift level | Tone hints |
| --- | --- |
| `off` | none |
| `subtle` | grounded, warm |
| `active` | curious, playful |
| `scattered` | tangential, restless, impulsive |
| `wild` | theatrical, unpredictable, chaotic |

`style.anchorPolicy` (`strict`/`balanced`/`loose`) and `style.reactionStyle` (`reserved`/`natural`/`lively`) are passed through for the Host's own rendering.

### Multi-message segmentation and mood

- A speaking decision chooses 1–`maxSegments` segments (default 3, clamped 1–8). Multi-message probability is `clamp(0.2 + 0.55 * frequency, 0, 0.85)`; when it passes, a second draw picks 2..max.
- Mood has `valence`, `energy`, and `affinity`, each clamped to −1..1. `updateMood({ valence, energy, affinity })` adds deltas; values decay toward zero with a 30-minute half-life based on the injected clock. Decisions include an immutable snapshot.

RNG draw order on a speaking path is: probability gate (non-mentions only), quote, multi-message gate, segment count. Mentions skip the gate; silent checks reuse their single sample as the gate draw.

## Returned decision shape

```ts
interface RoleplayDecision {
	valid: boolean;
	action: "speak" | "wait" | "silent";
	reason: string;
	priority: number;
	delayMs: number;
	probability: number;
	debtBefore: number;
	debtAfter: number;
	roundsUsed: number;
	allowance: number;
	quote: { quote: boolean; probability: number; targetMessageId?: string };
	style: {
		driftLevel: DriftLevel;
		anchorPolicy: AnchorPolicy;
		reactionStyle: ReactionStyle;
		segments: number;
		toneHints: string[];
	};
	memoryQuery?: string;
	batch: { count: number; firstAt: number; lastAt: number; textPreview: string };
	mood: { valence: number; energy: number; affinity: number; updatedAt: number };
	trigger: "messages" | "silent_check" | "timed_wait" | "mention";
	mode: "group" | "private" | "stream";
	at: number;
}
```

`memoryQuery` is present only on speaking decisions with usable text; it is a short `userName: text` hint for an optional Host memory lookup. This plugin never performs that lookup itself.

## Security and limitations

- Configuration is Host-only. `persona_roleplay_decide` and `persona_roleplay_status` reject `config`, `frequency`, `mode`, `cadence`, drift/quote/anchor/reaction settings, `maxSegments`, `botName`, `roundWindowMs`, allowance/debt/rounds, `rng`, `now`, and grant fields anywhere in their arguments — including inside `messages` entries — with `permission_denied`.
- No network, filesystem, or model access. No credentials are accepted, stored, or transmitted.
- The plugin emits decisions and style tags only. It does not render text, synthesize voice, or mutate any platform state.
- State is in-memory per engine instance; persistence, scheduling, and model generation belong to the Host.
- The implementation is an original clean-room TypeScript slice. Behavioral references were rewritten without copying source, prompts, or assets from MaiBot, N-T-AI, CMYKE, or other projects.
