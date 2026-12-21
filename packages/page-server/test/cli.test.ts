import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { parseArgs, resolvePluginsRoot } from "../src/cli";
import { makeTempDir, removeDir } from "./helpers";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) removeDir(directory);
});

describe("parseArgs", () => {
  test("uses loopback and the default port", () => {
    expect(parseArgs([])).toEqual({
      host: "127.0.0.1",
      port: 43110,
      printUrls: false,
      help: false,
    });
  });

  test("parses every option", () => {
    expect(
      parseArgs([
        "--host",
        "localhost",
        "--port",
        "0",
        "--plugins",
        "./plugins",
        "--token",
        "secret",
        "--print-urls",
      ]),
    ).toEqual({
      host: "localhost",
      port: 0,
      pluginsRoot: "./plugins",
      token: "secret",
      printUrls: true,
      help: false,
    });
  });

  test("supports inline values and generated tokens", () => {
    expect(parseArgs(["--port=43111", "--host=::1", "--token="])).toEqual({
      host: "::1",
      port: 43111,
      token: "",
      printUrls: false,
      help: false,
    });
    expect(parseArgs(["--token"]).token).toBe("");
    expect(parseArgs(["--token", "--print-urls"]).token).toBe("");
  });

  test("parses help", () => {
    expect(parseArgs(["--help"]).help).toBe(true);
    expect(parseArgs(["-h"]).help).toBe(true);
  });

  test("rejects bad input", () => {
    expect(() => parseArgs(["--wat"])).toThrow();
    expect(() => parseArgs(["positional"])).toThrow();
    expect(() => parseArgs(["--port"])).toThrow();
    expect(() => parseArgs(["--port", "abc"])).toThrow();
    expect(() => parseArgs(["--port", "70000"])).toThrow();
    expect(() => parseArgs(["--host", ""])).toThrow();
    expect(() => parseArgs(["--plugins"])).toThrow();
    expect(() => parseArgs(["--print-urls=yes"])).toThrow();
  });
});

describe("resolvePluginsRoot", () => {
  test("resolves explicit roots relative to the working directory", () => {
    const directory = makeTempDir();
    directories.push(directory);
    expect(resolvePluginsRoot("./plugins", directory)).toBe(path.join(directory, "plugins"));
  });

  test("finds a plugins directory under the working directory", () => {
    const directory = makeTempDir();
    directories.push(directory);
    const plugins = path.join(directory, "plugins");
    mkdirSync(plugins);
    expect(resolvePluginsRoot(undefined, directory)).toBe(plugins);
  });
});
