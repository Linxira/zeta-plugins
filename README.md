# Zeta Official Plugins

Public monorepo for official Zeta plugins. The Zeta runtime, plugin loader, plugin lockfile and marketplace live in [`Linxira/linxira-zeta`](https://github.com/Linxira/linxira-zeta); this repository owns only official plugin implementations, tests, packaging and release artifacts.

## Distribution

- **Primary:** GitHub Releases (per-plugin zip artifacts, `catalog.json`, `marketplace.json`, `SHA256SUMS`). The release workflow never publishes to npm.
- **Rolling catalog DB:** the scheduled `Refresh official plugin catalog DB` workflow validates/tests `main` and republishes `catalog.json`, `marketplace.json`, `SHA256SUMS` and plugin archives to the `plugin-db-latest` pre-release. `marketplace.json` uses `git-subdir` sources pointing at this repository so it can be added as a direct catalog URL or via `zetacode plugin marketplace add Linxira/zeta-plugins`.
- **Deferred:** npm publishing (disabled for now to avoid per-package registry approval). The manifests stay npm-compatible so it can be enabled later without restructuring.
- The Zeta repository references this repository through a pinned official-plugin catalog/pointer; it does not import plugin source at build time. Local development uses `zetacode plugin link <path>/plugins/<id>`.

## Plugins

| Folder | Scope |
|---|---|
| `plugins/voice-realtime` | Realtime/voice-first TTS/STT/audio conversation with deterministic speech timelines for lip-sync, built on Zeta speech/model roles. |
| `plugins/memory-layered` | Layered memory (L1 session summary, L2 core, L3 diary, L4 knowledge) with deterministic lexical recall, context packing, and extraction, aligned with Zeta memory scopes. |
| `plugins/research-roundtable` | Multi-model research/debate/synthesis flows and search/tool orchestration. |
| `plugins/companion` | Unified companion plugin with LEVEL 2D (Live2D) and LEVEL 3D (VRM) modes, pet mode, a deterministic performance core (breath, blink, gaze, visemes, gestures) with renderer adapters, and main-model-controlled action APIs. Rendering/assets stay outside Zeta core. |
| `plugins/vision-multimodal` | Vision fallback and multimodal input/image handling via Zeta SDK/tool contracts. |
| `plugins/notes-whiteboard` | Notes and Excalidraw-compatible whiteboard page/plugin. |
| `plugins/bilibili-live` | Bilibili live danmaku/member/gift event connector with windowed digest, priority highlights and explicit Host grants; no model-owned credentials. |
| `plugins/stream-persona` | Livestream persona/director combining voice, companion, memory and live-chat plugins; user/Host controls stream keys, monetization and platform compliance. |
| `plugins/persona-roleplay` | Human-like roleplay policy for group chat and autonomous streams: speak/silence timing, debounce, quotes, attention drift, mood and multi-message cadence. |

Each plugin is an independent package under `plugins/<id>/` with its own `package.json` (`zeta` manifest), extension entry, tests and README. Do not copy external project code or assets here; reference projects are behavioral references only unless their license and attribution are explicitly reviewed.

## Repository rules

- One owner per `plugins/<id>/` folder; do not edit another plugin's folder or root packaging files from a plugin slice.
- No secrets, API keys, cookies, stream keys or user data in the repository or tests.
- Keep plugin actions permission-narrow: plugins may not grant credentials, widen approvals, or perform external sends without an explicit Host grant.
- All tests must run without network access and use fixtures/mocks.

## Page server

Plugin HTML pages can be served from one loopback port instead of one hardcoded
port per plugin:

```bash
bun run pages -- --port 43110 --token --print-urls
```

The server binds `127.0.0.1` by default, falls back through `43110-43199` if the
preferred port is busy, and serves only each page's own directory (not the whole
plugin package). Token mounts accept `?token=`, `x-zeta-page-token`, or the
`zeta_page_token` cookie. `bun run test:pages` runs the page-server suite.

## Voice-stream bridge

`packages/voice-stream-bridge` is the Host-side glue between `voice-realtime`
and `stream-persona`: it starts a Host-directed voice response turn, checks the
stream `voice-output` grant, forwards the returned speech timeline to the
companion performance layer, and cancels voice on pause/safe-mode/stop.

```bash
bun run test:bridge
```

## License

MIT (same license family as Zeta packages). Third-party reference projects are not vendored into this repository.
