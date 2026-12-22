# companion

Official Zeta companion plugin: one unified state model for **LEVEL 2D** (Live2D-style expression/motion parameters), **LEVEL 3D** (VRM-style expression presets, motion clips, and head pose), and the **desktop-pet interface** (`document/pet-interface.md`).

Rendering and model assets stay outside Zeta core. This plugin never downloads, fetches, resolves, or reads model/animation files; it normalizes state, enforces a declared action whitelist, and exposes a user-provided asset-slot contract.

## What it registers

### Tools

| Tool | Approval | Purpose |
| --- | --- | --- |
| `companion_state` | `read` | Snapshot of mode, unified state, 2D/3D/pet projections, `pet-interface` `state.json` shape, whitelists, action list, and asset slots. `view: "status"` returns declarative list rows. `level: "2d" \| "3d" \| "pet"` previews another projection without changing the stored mode. |
| `companion_mode` | `write` | Select `2d`, `3d`, or `pet`. Rejects unknown modes and forbidden fields. |
| `companion_action` | `write` | Apply one declared action from the whitelist (see below). Rejects unknown or forbidden actions/fields with structured details (`ok: false`, `code`, `message`). |
| `companion_performance` | `write` | Drive the deterministic `PerformanceDirector`: `frame`, `speak`, `stop`, `emotion`, `gaze`, `gesture`, or `reset`. Returns `{ ok, action, frame, live2d, vrm, state }`; `profile` selects one adapter or applies a `RendererProfile` to both. |
| `companion_assets` | `read` | Returns the user-provided asset-slot contract for Live2D (2D), VRM (3D), and pet packs. |

### Command

`/companion [subcommand]`

```text
/companion status
/companion mode <2d|3d|pet>
/companion pet <idle|thinking|working|done|error|dragging|clicked> [text]
/companion expr <expression>
/companion motion <motion>
/companion look <none|camera|user|left|right>
/companion greet | agree | disagree | think | cheer | reset
/companion action <declared action>
/companion assets
```

### Panels and pages

`plugin.json` declares four optional panels. Panel order is not a contract; hosts may show any subset.

- `status` — native `list` panel sourced from `companion_state` with `{ "view": "status" }` (`field`, `value` columns).
- `stage` — `html` panel served from `pages/stage.html` (the first HTML panel, so it is the page-server mount entry).
- `control` — `html` panel served from `pages/control.html`.
- `preview` — `html` panel served from `pages/companion.html` (the original 2D/3D/pet state preview).

The pages are fully self-contained (inline CSS/JS, canvas rendering, no external scripts, fonts, images, or network calls). With `@linxiraos/zeta-page-server`, the companion mount looks like:

```bash
bun packages/page-server/src/cli.ts --plugins plugins --print-urls
# http://127.0.0.1:43110/plugins/companion              → stage.html
# http://127.0.0.1:43110/plugins/companion/control.html → control panel
# http://127.0.0.1:43110/plugins/companion/companion.html → preview panel
```

`pages/stage.html` is a transparent, fullscreen, DPR-aware canvas stand-in for a hosted Live2D/VRM stage. It has no visible UI chrome, scales to 16:9, 9:16, and arbitrary window shapes, and is intended for an OBS browser source. The `?transport=` query parameter selects how frames arrive:

| `?transport=` | Behavior |
| --- | --- |
| `poll` (default) | Calls `companion_performance` with `action: "frame"` through the host bridge on a throttled 20–30 fps loop (one request in flight); draws a deterministic demo frame when the bridge is unavailable or rejects the call. |
| `push` | Never calls the tool; draws the deterministic demo until a host pushes a frame. |
| `demo` | Never calls the bridge; deterministic demo only. |

Hosts push renderer-neutral frames directly (accepted in `poll` and `push`, ignored in `demo`):

```js
window.__zetaStage.update(frame); // alias: window.__zetaStage.push(frame)
window.__zetaStage.transport; // "poll" | "push" | "demo"
```

The resolved mode is also mirrored to `<html data-transport="…">` so a host/renderer can inspect it. The transparent, UI-free layout and the one-request-in-flight guard are preserved in every mode.

`pages/control.html` provides four emotion sliders, gaze and gesture selects, speech text/duration, an optional `SpeechTimeline` JSON textarea, Speak/Tick/Stop/Reset buttons, an adapter profile select, and a small schematic preview. It sends the same tool call through `window.__zetaPage.callTool` and shows the returned frame, Live2D, and VRM JSON. Both pages fall back to deterministic demo data when the bridge is unavailable.

Voice timeline paste workflow: paste a renderer-neutral `SpeechTimeline` object into the timeline textarea and press **Speak**. A non-empty textarea is parsed locally and sent as `{ action: "speak", speech }`, so its `durationMs`, visemes, word timings, and envelope take precedence over the text/duration fields. For example:

```json
{ "startMs": 0, "durationMs": 1800, "text": "Hello", "visemes": [{ "atMs": 80, "viseme": "ih" }] }
```

Invalid JSON or a non-object value shows a parse error in the status line and never calls the tool. Leaving the textarea empty keeps the text/duration fallback: `{ action: "speak", text, durationMs? }`, with the duration estimated when blank. The demo fallback reads `text` and `durationMs` from either payload shape.

These pages are preview shells, not Live2D/VRM renderers: they draw a renderer-neutral schematic avatar from the frame so the performance data is visible without loading a model.

`pages/companion.html` renders 2D/3D/pet previews from `companion_state` through the host bridge, with an embedded sample snapshot fallback.

## Unified state model

`CompanionState` holds `mode`, `expression`, `motion`, `motionSeq`, `pose` (`yaw`/`pitch`/`roll` normalized to `-1..1`, plus look `target`), `intensity`, `durationMs`, `pet`, `revision`, `lastAction`, and `updatedAt`.

### LEVEL 2D (Live2D-style)

`project2D(state)` produces:

- `expressionSlot` — `expression.<id>`
- `motionSlot` — `{ name, group, index, loop }`
- `parameters` — canonical slots: `angleX`, `angleY`, `angleZ`, `bodyAngleX`, `eyeOpen`, `mouthOpen`, `mouthForm`, `browY`. Expression base values are blended toward neutral by `intensity`; angles derive from `pose`.
- `pet` — the pet-interface state file copy.

### LEVEL 3D (VRM-style)

`project3D(state)` produces:

- `preset` / `expressionClip` — VRM 1.0-style preset (`neutral`, `happy`, `angry`, `sad`, `relaxed`, `surprised`) mapped from canonical expressions; `expressionWeight` from `intensity`.
- `motionClip` / `motionLoop` — clip id per canonical motion (`clip.idle`, `clip.wave`, …), remappable through the asset slot.
- `pose.headRotation` — degrees derived from normalized pose and intensity; `pose.target` look target.
- `visemes` — reserved `aa/ih/ou/ee/oh` slots (zero until a speech driver fills them).
- `pet` — the pet-interface state file copy.

Both projections plus the pet view are always present in `companion_state` under `projections`, and `view` is the selected level.

## Pet interface mapping

`document/pet-interface.md` defines `<pet dir>/state.json` as:

```json
{ "state": "idle | thinking | working | done | error | dragging | clicked", "text": "optional single-line bubble", "since": 1700000000000 }
```

- Unknown or malformed pet states degrade to `idle`; malformed files never throw (`parsePetStateFile`).
- `text` is collapsed to one line, control characters are stripped, and it is truncated to 120 characters.
- Writes with an older `since` are ignored as out-of-order (`isPetStateStale` / `mergePetStateFile` / `store.setPetStateFile`).
- The plugin produces this shape in state snapshots and previews; it does not write files itself. A host or the desktop pet sidecar owns the actual file.

Default pet-state presentation (`PET_PRESENTATION`):

| Pet state | Expression | Motion |
| --- | --- | --- |
| `idle` | `neutral` | `idle` |
| `thinking` | `thinking` | `think` |
| `working` | `neutral` | `idle` |
| `done` | `happy` | `nod` |
| `error` | `sad` | `head_shake` |
| `dragging` | `surprised` | `idle` |
| `clicked` | `happy` | `bounce` |

## Whitelists

Expressions: `neutral`, `happy`, `sad`, `angry`, `surprised`, `thinking`, `confused`, `shy`, `excited`, `sleepy`, `curious`.

Motions: `idle`, `wave`, `nod`, `head_shake`, `bounce`, `look_left`, `look_right`, `look_at_user`, `think`.

Look targets: `none`, `camera`, `user`, `left`, `right`.

Declared actions (`ACTIONS`):

| Action | Accepted parameters | Effect |
| --- | --- | --- |
| `greet` | — | `happy` + `wave` |
| `agree` | — | `happy` + `nod` |
| `disagree` | — | `neutral` + `head_shake` |
| `think` | — | `thinking` + `think`, pet `thinking` |
| `cheer` | — | `excited` + `bounce`, pet `done` |
| `set_expression` | `expression` (required) | set expression |
| `play_motion` | `motion` (required), `expression` (optional) | play motion, optionally set expression |
| `look_at` | `target` (required) | update look target and pose |
| `set_pet_state` | `petState` (required), `text` (optional) | update pet state + presentation |
| `reset` | — | neutral/idle, pose reset, pet `idle` |

All actions also accept optional `intensity` (`0..1`) and `durationMs` (`0..30000`). Inputs are normalized case-insensitively and accept camelCase aliases (for example `headShake` → `head_shake`).

## Permissions and security

- `companion_action` is restricted to declared actions and per-action accepted fields. Unknown actions return `unknown_action`.
- `companion_performance` validates its action, per-action fields, nested `SpeechTimeline`/`RendererProfile` shapes, and every numeric value. Unknown fields and path-like profile ids are rejected; the tool never reads a model path, opens a file, or uses the network, and its arguments cannot grant a permission.
- Any action name, field, or value that implies filesystem, screen, URL, input-device, shell, network, credential, or host-grant capability is rejected with `permission_denied`. This includes fields such as `path`, `file`, `url`, `screen`, `x`/`y`, `command`, `mouse`, `camera`, `token`, `force`, `grant`, `permission`, and `prompt`.
- Prompt or argument text never grants a capability: passing `grant`, `force`, `approved`, or similar fields is rejected, even alongside a valid action.
- Path-like or URL-like values (`../`, `/`, `C:\`, `scheme://`) are rejected before whitelist lookup.
- The plugin has no filesystem, network, process, or UI-surface APIs: it imports only the type-only `ExtensionAPI` from `@linxiraos/zeta`. No external sends, screen capture, microphone, camera, or credentials exist in this slice.

## User-provided asset slot contract

`companion_assets` and `companion_state.assetSlots` describe where users plug in their own assets. Nothing is fetched or read by the plugin:

- Live2D (2D): `<user-asset-dir>/live2d/<model>/<model>.model3.json`, with `expression.<id>` and `motion.<id>` slots and suggested parameter slot names (`ParamAngleX`, `ParamEyeLOpen`, …) that a renderer can remap.
- VRM (3D): `<user-asset-dir>/vrm/<model>.vrm`, expression presets, motion clips, viseme slots, and look-at targets.
- Pet: `<pet-dir>/state.json`, `<pet-dir>/commands/`, and a user-provided pet pack directory per `document/pet-interface.md`.

No external model, animation, or image assets are included in this package.

## Performance core and renderer adapters

`src/performance/` is a renderer-neutral, deterministic performance layer. It does not use per-frame randomness or treat long motion clips as idle. A host renderer creates one `PerformanceDirector` and ticks it at its render rate:

```ts
import { createPerformanceDirector } from "./src/performance/index.ts";
import { mapFrameToLive2D } from "./src/adapters/live2d.ts";
import { mapFrameToVRM } from "./src/adapters/vrm.ts";

const director = createPerformanceDirector({ seed: 7 });
director.speak({
  text: "Hello!",
  startMs: 0,
  durationMs: 1800,
  visemes: [{ atMs: 80, viseme: "ih" }, { atMs: 240, viseme: "ou" }],
});

const frame = director.tick(16.7);
const live2d = mapFrameToLive2D(frame, profile); // { parameters }
const vrm = mapFrameToVRM(frame, profile); // { expressions, visemes, bones, lookAt }
```

- The director composes breathing, hazard-based blink, semantic gaze, continuous expression blending, speech/viseme playback with coarticulation, and authored gesture atoms.
- `SpeechTimeline` may carry phoneme-level visemes, word timing/emphasis, pauses, sentence ends, an audio envelope, or only text; the fallback is deterministic.
- `RendererProfile` supplies per-model parameter/bone aliases, ranges, rest pose, expression/viseme maps, and mirroring. Changing models should be a profile change, not a code change.
- Live2D output is standard Cubism parameter values; VRM output is expression/viseme weights plus Euler-degree bone rotations and a look-at target. The plugin still never loads models or renders them.
- A renderer should use the audio playback clock as the master clock for speech and call `director.tick(deltaMs)` from its animation loop.

## Tool-driven performance

`companion_performance` (approval `write`) wraps one lazily-created `PerformanceDirector` per extension instance. The director is seeded with a fixed seed, so identical call sequences produce identical frames.

| `action` | Required input | Effect |
| --- | --- | --- |
| `frame` | — | Tick the director (`deltaMs`, default `16.7`) and return the current frame. |
| `speak` | `speech` or non-empty `text` | Play the supplied `SpeechTimeline`; otherwise build one from `text` with `estimateVisemes` and a deterministic duration estimate. `durationMs` overrides the estimate. |
| `stop` | — | Stop speech only; the rest of the performance state is preserved. |
| `emotion` | `emotion` | Blend toward `{ valence, arousal, affinity, dominance }` components (clamped `-1..1`). |
| `gaze` | `gaze` | Set `camera`, `user`, `speaker`, `thought`, `screen`, `left`, `right`, or `none`. |
| `gesture` | `gesture` | Request `{ id, intensity?, params? }` from the authored gesture set. |
| `reset` | — | Replace the director with a fresh seeded instance (neutral emotion, `user` gaze, no speech, no gestures). |

Every action accepts optional `deltaMs` (`0..1000`; the director substeps at 10 ms and caps one tick at 100 ms) and `profile`:

- omitted — both default adapter mappings (`live2d` and `vrm`).
- `"live2d"` or `"vrm"` — only that adapter is returned.
- a `RendererProfile` object — the same sanitized profile is passed to both adapters. Profile maps, ranges, rest pose, expression/viseme maps, bone maps, and mirroring are metadata only; no model file is opened.

Success returns `{ ok: true, action, frame, live2d?, vrm?, state }`. `frame` is the renderer-neutral `PerformanceFrame`; `state` is `{ speaking, emotion, gaze, frame }`. Malformed actions, unknown fields, non-finite numbers, invalid visemes/gestures, and path-like profile ids return a structured `{ ok: false, code, message, field? }` with `isError: true`; the tool never throws and never grants a capability from its arguments.

## Tests

```bash
bun test
```

The suite is offline and deterministic: it stubs the host API, exercises 2D/3D/pet normalization, pet state mapping, whitelist validation and permission denial, malformed inputs, tool/command behavior, locales, performance-core determinism/lip-sync/gestures, both renderer adapters, and static checks that the pages and module stay self-contained. `test/companion-stage.test.ts` covers `companion_performance` registration, every action, adapter selection, malformed inputs, the panel contract, and the stage/control page bridge contracts.

## Limitations

- The plugin maintains in-memory companion state and one in-memory performance director per extension instance. Persisting `state.json` / `commands/*.json` to the pet directory, and rendering Live2D/VRM assets, are host/sidecar responsibilities outside this slice.
- The performance core and adapters are libraries. `pages/stage.html`, `pages/control.html`, and `pages/companion.html` are schematic canvas preview shells, not Live2D/VRM renderers; a host renderer must apply the returned channel values to a real model.
- The stage page draws a simplified neutral avatar (head, eyes, brows, mouth, torso, one gesturing arm). It is not a model viewer and does not reproduce model-specific expression artwork, physics, hair, or full-body IK.
- Page delivery is host-dependent: the page calls `window.__zetaPage.callTool` only when the host injects that bridge. A plain page-server URL has no bridge, so the stage/control pages deliberately run on deterministic demo frames. The OBS workflow needs a host webview/browser source that injects the bridge; a bare browser tab will show the demo.
- The stage animation loop is throttled to roughly 20–30 fps and keeps at most one tool call in flight. This applies to `?transport=poll`; `push` and `demo` never call the tool. Background tabs, `prefers-reduced-motion`, and browser throttling can reduce or stop animation; reduced-motion mode draws one static frame.
- Speech timing is only as precise as the supplied `SpeechTimeline`; the text-only fallback uses `estimateVisemes` plus a deterministic character-count duration and is not a substitute for forced alignment or real audio.
- Gesture atoms are intentionally small (upper body/head/hands); full-body IK, locomotion, and arbitrary clip playback are out of scope.
- Speech, microphone, camera, screen, URL, and filesystem features are intentionally absent and rejected. The performance tool never accesses the network, filesystem, model files, or host grants.
