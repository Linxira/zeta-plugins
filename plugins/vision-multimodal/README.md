# vision-multimodal

Zeta official plugin for vision fallback status/planning and bounded image-analysis requests on top of the Host model capability contract.

This plugin is a clean-room implementation of the behavioral ideas "active model image capability check, vision-agent fallback description, bounded image attachment validation" (referenced from N-T-AI Vision Agent/file-ingestion fallback and CMYKE runtime capability snapshots). It contains no copied external code, prompts, assets, brand names, or computer-use/simulated-desktop surfaces.

## What it ships

| Layer | Files |
| --- | --- |
| Behaviour | `index.ts` — registers `vision_fallback_status`, `vision_analysis_request`, and `/vision-status` |
| Pure router | `router.ts` — capability routing, attachment validation, budget checks, cancellation, result invariants |
| Declarative panel | `plugin.json` — one read-only `form` panel (`status`) fed by `vision_fallback_status` |
| Locales | `locales/en.json`, `locales/zh.json` (key-identical) |
| Tests | `test/vision-multimodal.test.ts` (offline, deterministic, stubbed Host) |

No HTTP/provider clients, credentials, environment reads, filesystem access, or computer-use/screen/desktop controls exist in the plugin code.

## Tools

Both tools declare `approval: "read"` and never write files or send external messages.

### `vision_fallback_status`

Returns capability status and a routing plan without analyzing anything. `details` also includes localized `fields` for the declarative form panel.

Key fields:

- `activeModel` — `{ provider?, id, supportsImages, contextWindow?, maxOutputTokens? }` or `null`
- `route.mode` — `"direct" | "fallback" | "unavailable"`
- `route.degradation` — `{ code, message }` when unavailable
- `limits` — active bounds (`maxImageBytes`, `maxPromptChars`, `maxDescriptionChars`, `maxOutputTokens`, `effectiveContextBudgetTokens`)
- `capabilities` — `{ imageAnalysis: true, visionFallback, computerUse: false, screenControl: false, networkAccess: false, credentialsRequired: false }`
- `visualFactsAvailable` — always `false` for status (no image was analyzed)

### `vision_analysis_request`

Parameters:

- `image` — required object:
  - `data` (base64 string or `data:` URL) or `dataUrl` (`data:image/<mime>;base64,...`)
  - optional `mimeType` (`image/png | image/jpeg | image/webp | image/gif`; `image/jpg` normalizes to `image/jpeg`)
  - optional `width`, `height`, `bytes`, `name` metadata; when supplied, metadata must be consistent with the decoded payload
- `prompt` — optional prompt (default `"Describe this image in detail."`)

Routing:

1. **Direct** — active model declares image input (`model.input` includes `"image"`, not overridden by `compat.stripImageInput`) and the Host can invoke it.
2. **Fallback** — active model is missing or text-only, the Host reports a fallback adapter and a vision-capable candidate (`@vision` role or image-capable model list); the Host vision adapter/model returns a bounded text description.
3. **Unavailable/degraded** — no active model, text-only model without fallback, candidate without adapter, or direct capability without invocation; the result contains metadata only and `visualFactsAvailable: false`, `analysis: null`, `description: null`.

Invariants:

- `visualFactsAvailable` is `true` only when the Host adapter returned non-empty text; `analysis`/`description` are then the bounded vision result.
- Non-completed outcomes (`invalid_attachment`, `degraded`, `cancelled`, `failed`) always assert no visual facts and never echo the prompt as an analysis result.
- Fallback descriptions are clamped to `maxDescriptionChars` and further bounded by the active text model's context window.

### Attachment bounds

Defaults (router options and tests may only tighten them; a Host `contextBudgetTokens` value or model `contextWindow` lowers the token budget):

- 20 MiB decoded image bytes (`maxImageBytes`)
- 16384 px max edge (`maxImageDimension`) and 50,000,000 max pixels (`maxImagePixels`)
- PNG, JPEG, WebP, GIF magic-header validation; declared MIME must match detected bytes
- Base64 syntax/padding validation, whitespace ignored; claimed `bytes` must match decoded length
- `width`/`height` metadata must be positive, bounded, paired, and match detected dimensions when the format exposes them

### Prompt/context budget

- Prompt default is `Describe this image in detail.`; prompts above `maxPromptChars` (2000) degrade with `prompt_budget_exceeded`.
- Context budget defaults to 8192 tokens, lowered by model `contextWindow` and optional Host `contextBudgetTokens`.
- Direct requests require prompt tokens + image tokens (~256–2048, default 1024) + overhead + output reserve to fit.
- Fallback requests require the vision request to fit the vision candidate's budget and the description to fit the active text model's budget (truncating the description cap for small windows).

### Cancellation

`AbortSignal` is checked before any work, passed to the Host adapter, and raced against adapter capability/analyze promises. A pre-aborted or mid-flight abort returns `status: "cancelled"`, `visualFactsAvailable: false`, and ignores late adapter results.

## Host capability/adapter contract

The plugin imports only `import type { ExtensionAPI } from "@linxiraos/zeta"` and reads Host state from the tool context:

- **Capabilities** come from `ctx.model` / `ctx.models` (`list()`, `current()`, `resolve("@vision")`) and/or an explicit adapter's `capabilities()`.
- **Invocation** prefers an explicit `ctx.visionAdapter`:

```ts
interface VisionHostAdapter {
  capabilities(): HostVisionCapabilities | Promise<HostVisionCapabilities>;
  analyze(request: VisionAnalysisRequest): Promise<VisionAnalysisResponse>;
}
```

  Hosts that do not attach `ctx.visionAdapter` still get direct vision through Zeta's documented `ctx.runEphemeralTurn({ promptText, promptImages, tools: false, maxTokens, dedupeReply: false, signal })` when the active model supports images. Fallback description requires a Host adapter (`ctx.visionAdapter.analyze`) because Zeta's side-turn API targets the active model only. Without one, routing degrades honestly.

`VisionHostCapabilities`:

```ts
{
  activeModel?: { provider?, id, supportsImages, contextWindow?, maxOutputTokens? } | null;
  visionCandidates?: Array<{ provider?, id, supportsImages: true, contextWindow?, maxOutputTokens? }>;
  directAvailable?: boolean;
  fallbackAvailable?: boolean;
  contextBudgetTokens?: number;
}
```

`VisionAnalysisRequest` carries the chosen `route` (`"direct" | "fallback"`), optional `model`, bounded `prompt`, normalized image (`mimeType`, `format`, base64 `data`, `bytes`, optional `width`/`height`/`name`), `maxOutputTokens`, `maxDescriptionChars`, and `signal`. `VisionAnalysisResponse` is `{ text, model?, route?, usage? }`.

The plugin never performs model requests itself: no `fetch`, sockets, provider SDKs, API keys, environment variables, or credential storage.

## Declarative panel

`plugin.json` declares a single `form` panel `status` whose source is `vision_fallback_status`. Calling the tool with `{}` returns `details.fields` entries (`key`, localized `label`, `value`) for: active model, image input, route, vision target, max image size, prompt budget, context budget, image formats, and computer use (`disabled`).

## Locales

`locales/en.json` and `locales/zh.json` are flat string maps with identical keys. `ctx.t(key, fallback)` localizes panel field labels, `/vision-status` output, status messages, and per-reason result messages.

## Development and tests

From this plugin folder:

```bash
bun test
```

The test suite stubs the Host (`ExtensionAPI`, model metadata, `ctx.visionAdapter`, `ctx.runEphemeralTurn`) and runs fully offline. It covers manifest/locales/panel consistency, direct and fallback routing, missing capability degradation, malformed/oversized attachment rejection, budget enforcement, pre-abort and mid-flight cancellation, non-empty-result invariants, and absence of network/credential/computer-use surfaces.

## Limitations and non-goals

- No direct provider/HTTP calls, no credential handling, no OCR/screenshot/computer-use/simulated-desktop actions.
- No image decoding beyond header/metadata sniffing; full decode/resize/downscale belongs to the Host.
- Fallback requires either a Host-provided `visionAdapter` or an image-capable fallback candidate exposed through the Host capability contract; otherwise the request degrades without assertions.
- Model capability is taken from Host metadata (`model.input` + `compat.stripImageInput`); provider-specific wire quirks remain the Host's responsibility.
