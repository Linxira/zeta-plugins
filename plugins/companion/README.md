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

### Panels and page

`plugin.json` declares two optional panels:

- `status` — native `list` panel sourced from `companion_state` with `{ "view": "status" }` (`field`, `value` columns).
- `stage` — `html` panel served at `/plugins/view/companion/pages/companion.html`.

`pages/companion.html` is fully self-contained (inline CSS/JS, canvas rendering, no external scripts, fonts, images, or network calls). It renders 2D/3D/pet previews from `companion_state` through the host `window.__zetaPage.callTool` bridge when available, and falls back to an embedded sample snapshot otherwise.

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

## Tests

```bash
bun test
```

The suite is offline and deterministic: it stubs the host API, exercises 2D/3D/pet normalization, pet state mapping, whitelist validation and permission denial, malformed inputs, tool/command behavior, locales, and static checks that the page and module stay self-contained.

## Limitations

- The plugin maintains in-memory companion state per extension instance. Persisting `state.json` / `commands/*.json` to the pet directory, and rendering Live2D/VRM assets, are host/sidecar responsibilities outside this slice.
- Motion duration is recorded for renderers to consume; automatic expiry back to idle is not scheduled.
- `visemes` are reserved zeroed slots; audio-driven lip sync is not part of this slice.
- Speech, microphone, camera, screen, URL, and filesystem features are intentionally absent and rejected.
