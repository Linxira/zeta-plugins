# stream-persona

Official Zeta plugin slice for a livestream persona/director: stream session planning and status, audience-interaction decisions, a pure deterministic director state machine, action cue whitelist, moderation/escalation gates, cooldowns/budgets, and stop/pause/safe-mode controls.

The implementation is an original clean-room semantic slice. It ships no model, animation, audio, or visual assets, makes no network calls, and embeds no credentials.

## What it registers

### Tools

| Tool | Approval | Purpose |
| --- | --- | --- |
| `stream_persona_status` | `read` | Director status (lifecycle, goal, persona, segment plan, safe mode, limits, budgets, counters, last recall), optional adapter availability/grants, cue whitelist, and read-only blocked capabilities. |
| `stream_persona_plan` | `write` | Actions: `plan` (`goal`, `segments`, `persona`), `start`, `pause`, `resume`, `stop`, `safe_mode`, `exit_safe_mode`, `next_segment`. Planning is refused while live or in safe mode. |
| `stream_persona_audience` | `write` | Decide how the persona reacts to one audience event (`danmaku`, `super_chat`, `gift`, `member`, `room_status`): validation, moderation/escalation, reaction rule, whitelisted avatar/voice cues, cooldowns/budgets, optional memory recall, optional gated adapter dispatch. |

### Command

```text
/stream-persona status
/stream-persona plan <goal>
/stream-persona start | pause | resume | stop
/stream-persona safe-mode [reason]
/stream-persona exit-safe-mode
/stream-persona next
/stream-persona audience <kind> <user> <content...>
/stream-persona help
```

## Stream director state machine

Pure and deterministic (`src/director.ts`, injectable clock, no I/O):

- **States**: `idle`, `live`, `paused`, `stopped`, `safe_mode`.
- **Plan**: goal (1–200 chars), persona (`name`, `tone`, `boundaries`), ordered segments (`id`, `title`, `goal`, `durationMinutes`, status `pending → active → done`).
- **Transitions**:
  - `plan` allowed in `idle`, `paused`, `stopped`; refused in `live` and `safe_mode`.
  - `start` from `idle`/`stopped` resets session runtime counters/budgets, marks segments pending, and activates the first segment.
  - `pause` and `resume` toggle only `live ↔ paused`; `stop` works from any state and clears safe mode.
  - `safe_mode` from any state suppresses all audience reactions and cues, preserves the plan, and records reason/since. `exit_safe_mode` returns to `paused` (never automatic resume).
  - `next_segment` (live or paused) marks the active segment `done` and activates the next pending segment.
- **Audience decisions**: `react`, `ignore`, `suppressed`, `duplicate`, `block`, `escalate`, `invalid`.
- **Cooldowns/budgets**: per-rule cooldown, per-viewer cooldown, sliding-window reactions/minute, voice cues/minute, and outbound replies/session. Defaults: 12 reactions/min, 6 voice cues/min, 10 outbound/session, 12 segments, 3s user cooldown.
- **Dedupe**: event ids are deduplicated within a 60s window (bounded map).

## Moderation and escalation gates

`src/moderation.ts` normalizes only whitelisted event fields (unknown and secret-shaped metadata keys are dropped) and rejects malformed events with structured codes (`not_an_object`, `unsupported_kind`, `invalid_user`, `invalid_content`, `missing_content`, `content_too_large`) instead of throwing.

Moderation blocks when:

- content exceeds `maxContentLength` (default 500),
- links appear and `allowLinks` is false (default),
- content matches a configured blocked keyword (default list covers stream-key/credential/dox/swat phrases and is Host-configurable),
- a Host `moderationHook` returns `block` (a throwing hook fails closed as `moderation_hook_error`).

Repeated violations by the same viewer within `escalationWindowMs` (default 3 blocks / 60s) produce action `escalate` with `requiresHostReview: true`; Host config can opt into `autoSafeModeOnEscalation`. Blocked/escalated decisions emit no cues and omit offending content from the echoed event summary.

## Action cue whitelist

Every cue is validated in `src/cues.ts` before leaving the director:

- **Kinds**: `avatar`, `voice`.
- **Avatar expressions**: `neutral`, `happy`, `sad`, `angry`, `surprised`, `thinking`, `confused`, `shy`, `excited`.
- **Avatar motions**: `idle`, `wave`, `nod`, `head_shake`, `bounce`, `look_left`, `look_right`, `look_at_user`, `think`.
- **Voice text**: single-line cleaned text, non-empty, max 280 chars.
- Unknown kinds/expressions/motions, unexpected fields, empty cues, and any forbidden capability field are rejected with a `CueRejection`; rejected cues never reach adapters.

Default reaction rules (`src/rules.ts`): `super_chat`, `gift`, `member`, `question`, `greeting`, `chat`. They are original templates, never mention money/price/revenue, and keep avatars/voice inside the whitelist.

## Optional sibling composition and degradation

Adapters are explicit interfaces in `src/adapters.ts`, supplied **only by the Host** via `configureStreamPersona({ adapters, grants, ... })` or `createStreamPersonaExtension(pi, options)`. Tool arguments, event content, and prompt text can never configure adapters or grant permissions.

| Adapter | Required method | Grant required | Sibling capability |
| --- | --- | --- | --- |
| `companion` | `applyAction({ action: "play_motion" \| "set_expression", expression?, motion? })` | `avatar-control` | companion avatar cues |
| `voice` | `speak({ text, tone? })`, optional `stop()` | `voice-output` (speak); `stop` is a grant-free safety action | voice-realtime speech |
| `memory` | `recall(query, { limit: 5 })` | none (read-only recall) | memory-layered persona/audience recall |
| `live` | `sendReply({ text, eventId?, user? })` | `external.send` | bilibili-live outbound reply |

`getAdapterStatus` reports each adapter as `ready`, `adapter_not_configured`, `invalid_adapter`, or `host_grant_required`. Dispatch never throws: missing adapters or grants become structured skips, adapter exceptions become `{ ok: false, error }` results, and the decision response still returns. Memory recall accepts a bare array, a `{ items }` summary, or a memory-layered `{ hits }` payload; hits read `hit.record.content`, `hit.content`, or plain strings, while the public `RecallSummary.items` stays a flat bounded list (5 items, 240 chars each). Recall catches hook/adapter errors and degrades to `adapter_not_configured`, `adapter_error`, or `no_results`.

`grants` accepts an array of grant names, a partial boolean map, or a host-supplied callback. Host config may also use aliases, normalized only when grants are read from Host wiring:

| Alias | Canonical grant |
| --- | --- |
| `external-send` | `external.send` |
| `audio-device` | `voice-output` |

Unknown aliases are ignored. Tool arguments, event content, command text, and prompt text cannot add grants; grant-shaped fields in tool params are rejected as Host control.

## Host-only boundaries (never model-controlled)

`stream_persona_status` exposes a read-only `blockedCapabilities` list with `modelControlled: false`:

- `monetization` — payments, pricing, subscriptions, payouts, revenue promises.
- `stream_keys` — RTMP/ingest keys and URLs.
- `account_credentials` — cookies, tokens, passwords, API keys, account ids, platform cookies.
- `platform_publishing` — publishing/starting/stopping/changing platform state.

Any tool parameter containing a credential/stream-key/payment/publishing/grant field (checked recursively by key name, case/separator-insensitive, never echoing the value) is rejected with `code: "permission_denied"`, the field path, and category. The plugin contains no payment, stream-key, credential, network, filesystem, or platform-publishing handling and makes no revenue promises.

## Host wiring

```ts
import plugin, { configureStreamPersona, createStreamPersonaExtension } from "./index.ts";

// Default export reads the host config installed before session load:
configureStreamPersona({
	adapters: { companion, voice, memory, live },
	grants: ["avatar-control", "voice-output", "external.send"], // explicit Host grants
	moderation: { blockedKeywords: ["custom-blocked-term"] },
	limits: { maxReactionsPerMinute: 10 },
	now: () => Date.now(),
});

export default plugin;
```

`createStreamPersonaExtension(pi, options)` accepts the same config per extension instance (used by tests and programmatic hosts) and returns `{ director }`. The default factory reads `configureStreamPersona` dynamically for adapters/grants/clock.

For the real voice sibling, use `packages/voice-stream-bridge` as the `voice` adapter. It calls `voice-realtime`'s `beginResponse()`, checks the stream `voice-output` grant, forwards the returned `SpeechTimeline` to the companion performance layer, and maps pause/safe-mode/stop to `cancel()`.

## Tests

```bash
bun test
```

Offline and deterministic with a stubbed host (`bun:test` only, no dependencies): manifest/locale parity, director planning/lifecycle, moderation/escalation, action whitelist, cooldowns/budgets, stop/pause/safe-mode, malformed events, adapter composition/degradation/grants/errors, credential/payment denial, and static safety checks (no node/network imports).

## Limitations

- State is in-memory per extension instance; persistence, real platform connection, stream keys, and publishing are Host responsibilities and intentionally absent.
- Voice/avatar/live dispatch is only as capable as the Host adapters; the plugin emits decisions and gated calls, it does not synthesize audio or render avatars.
- Memory recall is a read-only hook; this slice does not write memories.
- Reaction rules are deterministic templates, not an LLM prompt; no persona prompt or asset files are bundled.
- No UI panels or pages are declared in this first slice.
