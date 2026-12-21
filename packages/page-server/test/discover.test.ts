import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { discoverPageMounts, discoverPanels } from "../src/discover";
import { startPageServer } from "../src/server";
import type { PageServerHandle } from "../src/types";
import { baseUrl, makeTempDir, removeDir, writeFixture } from "./helpers";

const directories: string[] = [];
const handles: PageServerHandle[] = [];

function fixture(): string {
  const directory = makeTempDir();
  directories.push(directory);
  const plugins = path.join(directory, "plugins");

  writeFixture(
    plugins,
    "alpha/plugin.json",
    JSON.stringify({
      id: "alpha",
      ui: {
        panels: [
          { id: "status", title: "Status", kind: "list", source: { tool: "alpha_status" } },
          { id: "stage", title: "Stage", kind: "html", entry: "pages/stage.html" },
        ],
      },
    }),
  );
  writeFixture(plugins, "alpha/pages/stage.html", "<h1>alpha</h1>");
  writeFixture(plugins, "alpha/pages/extra.html", "<h1>extra</h1>");

  writeFixture(
    plugins,
    "beta/plugin.json",
    JSON.stringify({
      id: "beta",
      ui: {
        panels: [
          { id: "one", kind: "html", entry: "pages/one.html" },
          { id: "two", kind: "html", entry: "pages/two.html" },
        ],
      },
    }),
  );
  writeFixture(plugins, "beta/pages/one.html", "<h1>one</h1>");
  writeFixture(plugins, "beta/pages/two.html", "<h1>two</h1>");

  writeFixture(plugins, "broken/plugin.json", "{ not json");
  writeFixture(plugins, "empty/plugin.json", JSON.stringify({ id: "empty" }));

  writeFixture(
    plugins,
    "delta/plugin.json",
    JSON.stringify({
      id: "delta",
      ui: { panels: [{ id: "missing", kind: "html", entry: "pages/missing.html" }] },
    }),
  );

  writeFixture(
    plugins,
    "escape/plugin.json",
    JSON.stringify({
      id: "escape",
      ui: { panels: [{ id: "bad", kind: "html", entry: "../secret.html" }] },
    }),
  );

  writeFixture(
    plugins,
    "custom/plugin.json",
    JSON.stringify({
      id: "custom",
      ui: { panels: [{ id: "main", kind: "html", entry: "pages/custom.html" }] },
    }),
  );
  writeFixture(plugins, "custom/pages/custom.html", "<h1>custom</h1>");

  return plugins;
}

afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.stop();
  for (const directory of directories.splice(0)) removeDir(directory);
});

describe("discoverPanels", () => {
  test("maps HTML panel ids to entries and ignores other panels", () => {
    const plugins = fixture();
    const pages = discoverPanels(plugins);

    expect(pages.map((page) => page.pluginId)).toEqual([
      "alpha",
      "beta",
      "beta",
      "custom",
      "delta",
    ]);
    expect(pages[0]).toMatchObject({
      pluginId: "alpha",
      panelId: "stage",
      title: "Stage",
      entry: "pages/stage.html",
    });
    expect(pages[0]!.root).toBe(path.join(plugins, "alpha"));
    expect(pages.slice(1, 3).map((page) => [page.panelId, page.entry])).toEqual([
      ["one", "pages/one.html"],
      ["two", "pages/two.html"],
    ]);
  });

  test("skips malformed manifests and unsafe entries", () => {
    const pages = discoverPanels(fixture());
    expect(pages.some((page) => page.pluginId === "escape")).toBe(false);
    expect(pages.some((page) => page.pluginId === "broken")).toBe(false);
  });

  test("can require entries to exist on disk", () => {
    const plugins = fixture();
    expect(discoverPanels(plugins).some((page) => page.pluginId === "delta")).toBe(true);
    const existing = discoverPanels(plugins, { requireFiles: true });
    expect(existing.some((page) => page.pluginId === "delta")).toBe(false);
    expect(existing.some((page) => page.pluginId === "custom")).toBe(true);
  });

  test("throws when the plugins root is missing", () => {
    expect(() => discoverPanels(path.join(makeTempDir(), "absent"))).toThrow();
  });
});

describe("discoverPageMounts", () => {
  test("creates one mount per plugin using its first HTML panel", () => {
    const plugins = fixture();
    const mounts = discoverPageMounts(plugins);

    expect(mounts.map((mount) => mount.pluginId)).toEqual([
      "alpha",
      "beta",
      "custom",
      "delta",
    ]);
    expect(mounts[0]).toEqual({
      pluginId: "alpha",
      root: path.join(plugins, "alpha", "pages"),
      entry: "stage.html",
      auth: "none",
    });
  });

  test("applies token auth to discovered mounts", () => {
    const mounts = discoverPageMounts(fixture(), { auth: "token" });
    expect(mounts.every((mount) => mount.auth === "token")).toBe(true);
  });

  test("merges explicit mounts and lets them override discovered ids", () => {
    const plugins = fixture();
    const overrideRoot = path.join(plugins, "custom");
    const mounts = discoverPageMounts(plugins, {
      explicit: [
        { pluginId: "alpha", root: overrideRoot, entry: "pages/custom.html" },
        { pluginId: "gamma", root: overrideRoot, entry: "pages/custom.html", auth: "none" },
      ],
    });

    expect(mounts.map((mount) => mount.pluginId)).toEqual([
      "alpha",
      "beta",
      "custom",
      "delta",
      "gamma",
    ]);
    const alpha = mounts.find((mount) => mount.pluginId === "alpha");
    expect(alpha?.root).toBe(overrideRoot);
    expect(alpha?.entry).toBe("pages/custom.html");
  });

  test("accepts an explicit mount array as the second argument", () => {
    const plugins = fixture();
    const root = path.join(plugins, "custom");
    const mounts = discoverPageMounts(plugins, [
      { pluginId: "gamma", root, entry: "pages/custom.html" },
    ]);
    expect(mounts.some((mount) => mount.pluginId === "gamma")).toBe(true);
  });

  test("serves a discovered page end to end", async () => {
    const plugins = fixture();
    const mounts = discoverPageMounts(plugins, { requireFiles: true });
    const handle = startPageServer({ port: 0, mounts });
    handles.push(handle);

    const response = await fetch(handle.urlFor("alpha"));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("alpha");

    const extra = await fetch(handle.urlFor("alpha", "extra.html"));
    expect(extra.status).toBe(200);
    expect(await extra.text()).toContain("extra");
    expect(handle.urlFor("alpha")).toContain(`${baseUrl(handle.port)}/plugins/alpha/`);
  });
});
