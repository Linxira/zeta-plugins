# Official plugin repository decisions

- Repository: `Linxira-OS/zeta-plugins` (public). It is the official plugin monorepo; the Zeta core repository references it through the official marketplace catalog (`zeta-official`) rather than vendoring or submoduling plugin source.
- Marketplace catalog: `.zeta-plugin/marketplace.json` at repo root; `zetacode plugin marketplace add Linxira-OS/zeta-plugins` discovers the plugins.
- Distribution priority:
  1. GitHub Releases (`v*` / `plugin-<id>-v*` tags): per-plugin zip archives + `catalog.json` + `SHA256SUMS` + marketplace snapshot.
  2. npm publishing is intentionally deferred; manifests remain npm-compatible.
- Plugin ownership: one folder `plugins/<id>/` per plugin; one owner per folder. Root files (workspace manifest, workflows, packaging scripts, catalog) belong to the integration owner.
- Community plugins are not stored here; they will be served by the separate DB-backed marketplace catalog consumed by Zeta.
- License: MIT; reference repositories (N-T-AI, CMYKE, DSH Go, PiBot, Orca) are behavioral references only. N-T-AI is AGPL-3.0 and DSH Go assets/brand are restricted; do not copy code, prompts, model/animation assets, or brand surfaces into this repository.
