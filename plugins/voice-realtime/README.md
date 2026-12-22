# voice-realtime

Official Zeta plugin slice for realtime/voice-first conversation: a voice session
state model, transcript/audio chunk normalization, deterministic speech
timelines for lip-sync, TTS/STT request planning on Zeta's `speech` and
`dictation` model roles, explicit Host-grant checks and barge-in/cancellation
semantics.

The plugin is pure TypeScript with **no device, network, credential or file
access**. All side effects live behind a Host-implemented `VoiceHostAdapter`
(see `src/types.ts`), so tests run fully offline with a mock adapter.

## Files

| Path | Purpose |
| --- | --- |
| `index.ts` | Extension factory: `voice_realtime_status`, `voice_realtime_timeline`, `voice_realtime_control`, `/voice-realtime`; Host wiring (`configureVoiceRealtime`, `createVoiceRealtimeExtension`). |
| `src/types.ts` | Shared types and the `VoiceHostAdapter` contract. |
| `src/session.ts` | Pure `idle / listening / thinking / speaking` reducer with barge-in and cancel effects. |
| `src/normalize.ts` | Audio chunk and transcript normalization (base64/data URI/binary, format aliases, malformed-input errors). |
| `src/timeline.ts` | Deterministic text → speech timeline builder (duration estimate, visemes, words, pauses, sentence ends, audio envelope). |
| `src/planning.ts` | Speech/dictation role resolution (`@speech`, `@dictation` or callback resolver) and TTS/STT request plans. |
| `src/permissions.ts` | Fail-closed `HostGrantGate` for `microphone`, `audio-device`, `external-send` grants (including expiry). |
| `src/runtime.ts` | Orchestrator: permission checks, adapter calls, cancellation/abort races, speak timelines, status. |

## Usage

Link or load the plugin like any Zeta extension plugin:

```bash
zetacode plugin link plugins/voice-realtime
```

### Tools

- **`voice_realtime_status`** (`approval: "read"`) — returns the session state,
  Host grant snapshot, resolved `speech`/`dictation` roles, adapter capability
  flags and derived capabilities. It never touches devices or the network.
- **`voice_realtime_timeline`** (`approval: "read"`) — builds a deterministic
  speech timeline from `text` (optional `startMs`, `durationMs`, `speed`,
  `language`, `visemes`, `words`, `pauses`, `sentenceEnds`, `audioEnvelope`,
  `envelopeStepMs`). Returns `{ ok, timeline, estimated, warnings }` or a
  structured `{ ok: false, reason, errors }`. Needs no Host grants and never
  calls models, devices or the network.
- **`voice_realtime_control`** (`approval: "write"`) — actions:
  - `start_listening` → requires the `microphone` grant and adapter `startCapture`
  - `begin_response` → starts a Host-directed response turn from `idle`/`listening` (moves to `thinking`); idempotent while thinking. Used by stream-persona through the voice-stream bridge; no transcript or microphone grant is required.
  - `ingest_transcript` (`text`, optional `final`, `language`) → partial/final transcript events
  - `transcribe_audio` (`audio`, optional format/sample rate/channels/language/prompt) → requires the `dictation` role; the `microphone` grant when the session is `listening`; `external-send` when the role is external
  - `speak` (`text`, optional voice/format/sample rate/speed/language) → requires the `speech` role; `audio-device`; `external-send` when the role is external. Successful results include the `timeline` used for lip-sync
  - `barge_in` → interrupts `speaking`/`thinking`, stops playback/aborts in-flight work, starts a fresh listening turn when `microphone` is granted (otherwise returns to `idle` with a permission warning)
  - `cancel` → aborts in-flight work and returns to `idle`; always permitted
  - `send_external` (`text` or `audio`, optional `kind`/`destination`/`metadata`) → requires `external-send` and adapter `sendExternal`

### Speech timelines

`buildSpeechTimeline(input)` (see `src/timeline.ts`) never throws. Missing
`durationMs` is estimated deterministically: CJK characters ≈170 ms, other
non-space characters ≈55 ms, punctuation adds a 120 ms pause, the result is
floored at 300 ms, capped at 600 000 ms and divided by `speed` (0.5–2.0). The
returned `estimated` flag is true when `durationMs` came from that estimate.
Missing visemes are generated from vowels, consonant groups, CJK code points
and punctuation (`sil`); supplied visemes, words, pauses, sentence ends and
audio envelope are normalized (sorted, deduped, clamped) and kept instead of
being re-derived. Limits: 4000 text characters, 4096 visemes, 2048 words, 64
pauses, 2048 envelope samples, `envelopeStepMs` 10–2000.

`runtime.speak(...)` returns the timeline on success, estimated from the spoken
text. Host code can pass `RuntimeEnv.timeline` (same shape as timeline tool
input) to supply exact timing; malformed input falls back to the text estimate.

For a stream persona, use `packages/voice-stream-bridge`: it calls
`beginResponse()`, checks the stream `voice-output` grant, forwards the
resulting timeline to the companion performance layer, and syncs pause/
safe-mode/stop to `cancel()`.

### Slash command

```text
/voice-realtime [status|timeline <text>|cancel|barge-in]
```

`status` prints state, adapter readiness, granted/missing permissions and
resolved roles (`en` / `zh` catalogues). `timeline <text>` prints the estimated
duration, viseme/word/pause counts and any normalization warnings. `cancel` and
`barge-in` are safe controls; none of these commands can grant permissions.

## Host adapter contract

The Host implements `VoiceHostAdapter` and wires it either through the factory
options or the Host-only `configureVoiceRealtime`:

```ts
import { configureVoiceRealtime } from "./plugins/voice-realtime/index.ts";
import type { VoiceHostAdapter } from "./plugins/voice-realtime/src/types.ts";

const adapter: VoiceHostAdapter = {
  name: "my-host-voice",
  // Optional: resolve Zeta roles yourself; otherwise the plugin calls
  // ctx.models.resolve("@speech") / ctx.models.resolve("@dictation").
  resolveRole(role) { /* return { role, selector, provider, model, external } */ },
  async startCapture({ signal, turnId }) { /* return { stop() {} } or void */ },
  async stopCapture() {},
  synthesize(plan, { signal, turnId }) { /* return async iterable / array / chunk of audio */ },
  async play(chunk, { signal, turnId }) {},
  async stopPlayback() {},
  transcribe(plan, { signal, turnId }) { /* return transcript string or { text, final?, confidence?, language? } */ },
  async sendExternal(request, { signal, turnId }) {},
};

configureVoiceRealtime({
  adapter,
  grants: ["microphone", "audio-device"], // explicit Host grants; default is none
});
```

Programmatic wiring/tests can call
`createVoiceRealtimeExtension(pi, { adapter, grants, now, resolveRole })`.
Role resolution defaults to `ctx.models.resolve("@speech")` and
`ctx.models.resolve("@dictation")`; non-`local` providers are treated as
external (and require the `external-send` grant). A role binding without an
explicit `external: false` also fails closed as external.

Normalized audio chunks are `{ data (canonical base64), byteLength, format,
sampleRate, channels, sequence, final, timestampMs? }`. Formats: `pcm16`,
`wav`, `mp3`, `opus`, `webm`. Raw TTS chunks from the adapter are normalized
before `play`; malformed chunks abort the speaking turn and record `lastError`.

## Permissions

Grants are owned by the Host and are **denied by default**:

| Grant | Required for |
| --- | --- |
| `microphone` | `start_listening`, `barge_in` capture, microphone-sourced STT |
| `audio-device` | TTS playback (`speak`, adapter `play` / `stopPlayback`) |
| `external-send` | External speech roles (`speech`/`dictation`), `send_external` |

Grant input is fail-closed: unknown permissions, non-boolean map values and
malformed expiry values are ignored. Supported forms:
`["microphone", { permission: "audio-device", expiresAt: epochMs }]` or
`{ microphone: true, "external-send": { expiresAt: epochMs } }`. Expired grants
report `reason: "expired"`. Tool arguments, transcript text, prompt fields and
slash commands never modify grants.

## Session and cancellation semantics

```text
idle --start_listening--> listening --utterance_end / transcript_final--> thinking
  ^                          |                                                |
  |                          | cancel                                         | speak / response_ready
  |                          v                                                v
  +------------------------ idle <----------------------------- speaking
                                   barge_in (speaking/thinking) -> listening (new turnId)
```

- Each turn gets a monotonically increasing `turnId`; cancels, barge-ins and
  errors also bump it so stale adapter results are ignored.
- `barge_in` aborts in-flight synthesis/transcription, calls `stopPlayback`
  and moves to a fresh `listening` turn (or `idle` with a warning if capture
  cannot be started).
- `cancel` and external AbortSignals abort in-flight work and race adapter
  promises/`play`/`next()` so a stuck adapter cannot delay cancellation.
- Late adapter results after cancel/barge-in are discarded and never update
  transcript or playback state.

## Limitations

- No audio device, network, credential, provider HTTP, or model call happens
  in this plugin. The Host adapter owns capture/playback, provider transport,
  auth and external delivery.
- This slice does not call an LLM or orchestrate agent turns; the Host/agent
  feeds transcripts and responses through the adapter and tools/runtime APIs.
- State is in-memory per extension instance; there is no persistence, VAD,
  audio mixing, echo cancellation or transcription streaming beyond normalized
  partial/final transcript events.
- Normalized audio is transported as base64 (simple and deterministic, not
  zero-copy), so very large utterances should be chunked by the Host.
- The Host must supply adapter/grants via `configureVoiceRealtime` or
  `createVoiceRealtimeExtension`; the standard extension loader alone provides
  no device/network capability.
- Speech timelines are deterministic text estimates, not phoneme alignment or
  audio analysis. Hosts that need exact timing should supply `visemes`,
  `words`, `pauses`, or an `audioEnvelope`; the timeline tool and runtime
  normalize those values but never infer real audio timing.

## Tests

```bash
cd plugins/voice-realtime
bun test
```

Tests are offline and deterministic, covering state transitions, barge-in and
cancellation (including stuck adapters), permission denial/expiry, malformed
audio/transcript chunks, plan construction, speech timeline estimation and
normalization, manifest/locales and prompt-text grant-injection attempts.
