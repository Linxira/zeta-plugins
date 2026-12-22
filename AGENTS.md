# AGENTS.md

Guide for agents working in the official Zeta plugin monorepo. Read [README.md](README.md) and [docs/decisions.md](docs/decisions.md) for repository history and distribution details.

## Repository purpose and layout

This repository contains official Zeta plugin implementations, their tests, and release packaging. The Zeta runtime, plugin loader, and marketplace client live in `Linxira/linxira-zeta`.

- `plugins/<id>/` — one independent plugin package per folder. Each has `package.json` (with the `zeta` manifest), `index.ts`, `plugin.json`, `locales/en.json` + `locales/zh.json`, `README.md`, and offline tests.
- `.zeta-plugin/marketplace.json` — official catalog snapshot.
- `packages/page-server/` — shared loopback page server and port broker for plugin HTML pages; not a plugin.
- `packages/voice-stream-bridge/` — Host glue connecting voice-realtime state/grants/speech to stream-persona; not a plugin.
- `scripts/` — manifest checks and release packaging.
- `.github/workflows/` — CI, rolling catalog, and release workflows.
- Root `package.json` — Bun workspace and integration commands.

**Ownership:** one owner per `plugins/<id>/`; never edit another plugin's folder. Root packaging, catalog, workflows, and workspace files are integration-owned. Do not change them from a plugin slice; request the change from the integration owner.

## Versioning policy

| Field | Meaning |
| --- | --- |
| `package.json` → `version` | Plugin release version. New plugins start at `0.0.1`. |
| `package.json` → `zeta.version` | Manifest schema version. Use `1.0.0`; it is **not** a plugin release version and is never derived from one. |

- Bump only the plugin(s) whose behavior changed. Unrelated plugins keep their current version.
- WIP or partial code may land without any version bump. Never publish or tag a partial version; a version exists only when the plugin slice is complete and release-approved.
- All default versions start at `0.0.1`. Never claim or label an unreleased/partial plugin as `0.1.0`; `0.1.0` is only allowed after a release is explicitly approved.
- The official plugins currently use the unified unreleased `0.0.1` baseline. Do not publish or tag now; alignment is integration-owned.
- Distribution is GitHub Releases only. npm publishing is intentionally disabled; keep manifests npm-compatible.
- Tagging and release creation are integration-owned and require explicit approval. Do not tag from a plugin slice.

### Release checklist (integration owner)

Run from the repo root:

1. `bun run check` — validates every plugin manifest and the marketplace catalog.
2. `bun test plugins` — runs the offline plugin suites.
3. `bun run test:pages` — runs the page-server suites.
4. `bun run test:bridge` — runs the voice-stream bridge suites.
5. `bun run package` — builds plugin archives plus `catalog.json`, `marketplace.json`, and `SHA256SUMS` under `dist/release/`.
6. Verify the generated catalog and marketplace entries, archives, and SHA-256 sums.
7. Tag only after explicit release approval. Do not invent release dates or describe anything as published before a release exists.

## New plugin checklist

- Create `plugins/<id>/`; the folder name must match `plugin.json.id`.
- `package.json`: package name `@linxiraos/zeta-plugin-<id>`, version `0.0.1`, `"type": "module"`, and a `zeta` manifest with `version: "1.0.0"`, a non-empty `extensions` list, and `locales` paths.
- `index.ts`: default-exported extension; import `ExtensionAPI` type-only from `@linxiraos/zeta`. No runtime dependencies; pure TypeScript.
- `plugin.json`: declarative metadata/panels with `id`, `name`, `description`, `category`, and `official: true`.
- `locales/en.json` and `locales/zh.json`: flat string maps with identical keys.
- `README.md`: tools/commands, permissions, Host wiring, tests, and limitations. Update it when user-facing behavior changes.
- `test/`: offline, deterministic tests with a stubbed Host (`bun:test` only).
- Marketplace entry: the integration owner adds `plugins/<id>` to `.zeta-plugin/marketplace.json`. Do not edit that file yourself.

## Security and clean-room rules

- Never commit secrets, API keys, cookies, stream keys, tokens, or user data. Tests use fixtures and mocks only.
- Plugins must not perform external sends, use credentials, widen approvals, or grant permissions without an explicit Host grant. Capabilities are Host-owned; tool input can never add grants.
- Reference projects such as CMYKE, N-T-AI, and MaiBot are behavioral references only. Do not copy code, prompts, model/animation assets, or brand surfaces. Implement original TypeScript and review licenses before reusing any behavior; N-T-AI is AGPL-3.0 and some third-party assets are restricted.
- Keep plugin actions permission-narrow and degrade honestly when a Host capability or grant is missing.

## Testing and checks

- During development, run the plugin's own suite from `plugins/<id>/`: `bun test`. Keep it offline and deterministic.
- Repo-wide checks are integration work: `bun run check` and `bun test plugins`. Do not run full-repo suites or packaging to validate a single plugin slice.
- `dist/` is generated and gitignored; never hand-edit release artifacts.
