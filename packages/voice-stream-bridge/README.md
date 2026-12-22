# voice-stream bridge

Host glue between `voice-realtime` and `stream-persona`. This is an integration
package, not a Zeta plugin: it has no manifest, no marketplace entry, and no
network/filesystem access.

It solves three things the two plugins cannot solve independently:

- **State handshake** — `voice-realtime` normally reaches `thinking` through a
  transcript. The bridge calls `runtime.beginResponse()` so a Host-directed
  stream cue can enter the same `thinking → speaking → idle` path.
- **Authorization** — the stream side must have `voice-output`; the voice side
  still enforces `audio-device` / `external-send` on every `speak`. The bridge
  fails closed if the stream grant callback is missing/false, and can preflight
  an explicit `audio-device: false`.
- **Speech chain** — successful speech returns the deterministic
  `SpeechTimeline`; `onTimeline` forwards it to the companion performance layer
  for lip-sync.

## Wiring

```ts
import { VoiceRealtimeRuntime } from "../../plugins/voice-realtime/src/runtime.ts";
import { createStreamPersonaExtension } from "../../plugins/stream-persona/index.ts";
import { createVoiceStreamBridge } from "@linxiraos/zeta-voice-stream-bridge";

const runtime = new VoiceRealtimeRuntime({
  getAdapter: () => voiceHostAdapter,
  getGrants: () => voiceHostGrants, // Host-owned, includes audio-device
});

const bridge = createVoiceStreamBridge({
  runtime,
  getStreamStatus: () => ({ status: director.getStatus().status }),
  hasStreamGrant: grant => streamHostGrants[grant] === true,
  getVoicePermissions: () => voicePermissionSnapshot,
  onTimeline: timeline => companionPerformance.speak({ speech: timeline }),
});

const { director } = createStreamPersonaExtension(pi, {
  adapters: { voice: bridge, companion, memory, live },
  grants: ["voice-output", "avatar-control", "external.send"],
});
```

`stream_persona_status` / `stream_persona_plan` should call
`bridge.syncStream(director.getStatus().status)` after pausing, stopping, or
entering safe mode so in-flight voice speech is cancelled. `live` is a no-op.
`bridge.bargeIn()` is available for Host push-to-talk interruption.

## Behavior

| Situation | Result |
| --- | --- |
| stream not `live` | `skipped: "stream_not_live"`, voice untouched |
| stream `voice-output` missing/false | `skipped: "host_grant_required"` |
| explicit `audio-device: false` | `skipped: "host_grant_required"`, `missing: ["audio-device"]` |
| `beginResponse` fails | structured `error`, no `speak` |
| speech fails/cancelled | structured `error` with voice state |
| concurrent cue | `skipped: "voice_busy"`; stream dispatch is awaited normally |
| pause/safe-mode/stopped/idle | `runtime.cancel()`; idle is a no-op |
| success | `{ ok, state, timeline?, chunks?, bytes? }`; timeline callback fires |

The bridge never grants permission, never reads stream keys/credentials, and
does not import either plugin at runtime; its types are structural so the Host
can wire any compatible runtime.

## Tests

```bash
cd packages/voice-stream-bridge && bun test
```

Offline tests cover state handshake, grant failures, audio preflight, begin/
speak errors, busy guard, stop/sync semantics, barge-in, callback failures, and
timeline forwarding.
