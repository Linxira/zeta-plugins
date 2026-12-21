import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { isValidPluginId, normalizeRelativePath, resolveStaticPath } from "./paths";
import type { PageAuth, PageMount } from "./types";

/** One `kind: "html"` panel declared by a plugin manifest. */
export interface DiscoveredPage {
  readonly pluginId: string;
  readonly panelId: string;
  readonly title?: string;
  readonly entry: string;
  readonly root: string;
}

export interface DiscoverPanelsOptions {
  /**
   * Skip entries that are not existing regular files inside the plugin root.
   * Defaults to false (manifest declarations only).
   */
  readonly requireFiles?: boolean;
}

export interface DiscoverPageMountOptions {
  /** Auth mode applied to mounts discovered from manifests. Defaults to none. */
  readonly auth?: PageAuth;
  /**
   * Explicit mounts. A matching plugin id replaces the discovered mount;
   * extra ids are appended in the order given.
   */
  readonly explicit?: readonly PageMount[];
  /** Passed to discovery; see `DiscoverPanelsOptions`. */
  readonly requireFiles?: boolean;
}

interface HtmlPanel {
  readonly id: string;
  readonly entry: string;
  readonly title?: string;
}

function readHtmlPanels(manifest: Record<string, unknown>): HtmlPanel[] {
  const rawUi = manifest.ui;
  if (typeof rawUi !== "object" || rawUi === null || Array.isArray(rawUi)) return [];
  const ui = rawUi as Record<string, unknown>;
  if (!Array.isArray(ui.panels)) return [];

  const panels: HtmlPanel[] = [];
  const seen = new Set<string>();

  for (const rawCandidate of ui.panels) {
    if (typeof rawCandidate !== "object" || rawCandidate === null || Array.isArray(rawCandidate)) {
      continue;
    }
    const candidate = rawCandidate as Record<string, unknown>;
    if (candidate.kind !== "html") continue;
    if (typeof candidate.id !== "string" || candidate.id.length === 0) continue;
    if (typeof candidate.entry !== "string" || candidate.entry.length === 0) continue;
    if (seen.has(candidate.id)) continue;

    const entry = normalizeRelativePath(candidate.entry, { decode: false });
    if (!entry.ok) continue;

    seen.add(candidate.id);
    panels.push({
      id: candidate.id,
      entry: entry.path,
      ...(typeof candidate.title === "string" ? { title: candidate.title } : {}),
    });
  }

  return panels;
}

/**
 * Scan `<pluginsRoot>/*\/plugin.json` and collect declared HTML panels.
 *
 * A strict static scanner: no plugin code is imported or executed. Missing or
 * malformed manifests are skipped so one broken plugin cannot take down the
 * host, while an unreadable plugins root still throws.
 */
export function discoverPanels(
  pluginsRoot: string,
  options: DiscoverPanelsOptions = {},
): DiscoveredPage[] {
  if (typeof pluginsRoot !== "string" || pluginsRoot.length === 0) {
    throw new TypeError("pluginsRoot must be a non-empty path");
  }

  const root = path.resolve(pluginsRoot);
  const directories = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => entry.name)
    .sort();

  const pages: DiscoveredPage[] = [];

  for (const directory of directories) {
    const pluginRoot = path.join(root, directory);
    const manifestPath = path.join(pluginRoot, "plugin.json");
    if (!existsSync(manifestPath)) continue;

    let rawManifest: unknown;
    try {
      rawManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    } catch {
      continue;
    }
    if (typeof rawManifest !== "object" || rawManifest === null || Array.isArray(rawManifest)) {
      continue;
    }
    const manifest = rawManifest as Record<string, unknown>;

    const pluginId = typeof manifest.id === "string" ? manifest.id : directory;
    if (!isValidPluginId(pluginId)) continue;

    for (const panel of readHtmlPanels(manifest)) {
      if (options.requireFiles) {
        const resolved = resolveStaticPath(pluginRoot, panel.entry, { decode: false });
        if (!resolved.ok) continue;
      }
      pages.push({
        pluginId,
        panelId: panel.id,
        entry: panel.entry,
        root: pluginRoot,
        ...(panel.title !== undefined ? { title: panel.title } : {}),
      });
    }
  }

  return pages;
}

/**
 * Build page mounts from HTML panels. Each plugin gets one mount (its first
 * declared HTML panel is the entry); the remaining panels stay reachable by
 * relative path. Explicit mounts are merged last and win on plugin id.
 */
export function discoverPageMounts(
  pluginsRoot: string,
  explicit?: readonly PageMount[],
): PageMount[];
export function discoverPageMounts(
  pluginsRoot: string,
  options?: DiscoverPageMountOptions,
): PageMount[];
export function discoverPageMounts(
  pluginsRoot: string,
  optionsOrExplicit: DiscoverPageMountOptions | readonly PageMount[] = {},
): PageMount[] {
  const options: DiscoverPageMountOptions = Array.isArray(optionsOrExplicit)
    ? { explicit: optionsOrExplicit }
    : (optionsOrExplicit as DiscoverPageMountOptions);

  const auth = options.auth ?? "none";
  if (auth !== "none" && auth !== "token") {
    throw new TypeError(`Unsupported page auth mode: ${String(auth)}`);
  }

  const pages = discoverPanels(pluginsRoot, { requireFiles: options.requireFiles ?? false });
  const mounts = new Map<string, PageMount>();

  for (const page of pages) {
    if (mounts.has(page.pluginId)) continue;
    // Expose only the entry's own directory, not the whole plugin package
    // (package.json, source, tests and docs must not become static assets).
    const directory = path.posix.dirname(page.entry);
    const root =
      directory === "." ? page.root : path.join(page.root, ...directory.split("/"));
    mounts.set(page.pluginId, {
      pluginId: page.pluginId,
      root,
      entry: path.posix.basename(page.entry),
      auth,
    });
  }

  for (const explicit of options.explicit ?? []) {
    mounts.set(explicit.pluginId, {
      ...explicit,
      root: path.resolve(explicit.root),
    });
  }

  return [...mounts.values()];
}
