#!/usr/bin/env bun
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { discoverPageMounts } from "./discover";
import {
  DEFAULT_PAGE_SERVER_HOST,
  DEFAULT_PAGE_SERVER_PORT,
  formatPageServerBaseUrl,
  startPageServer,
} from "./server";
import { createPageToken } from "./token";
import type { PageServerHandle } from "./types";

export interface CliOptions {
  readonly host: string;
  readonly port: number;
  /** Undefined means "discover the repository's plugins directory". */
  readonly pluginsRoot?: string;
  /** Empty string is the sentinel for "generate a token". */
  readonly token?: string;
  readonly printUrls: boolean;
  readonly help: boolean;
}

const HELP = `Usage: bun src/cli.ts [options]

Serve plugin HTML pages from one loopback port.

Options:
  --host <host>        Interface to bind (default ${DEFAULT_PAGE_SERVER_HOST})
  --port <port>        Preferred port, 0 for ephemeral (default ${DEFAULT_PAGE_SERVER_PORT})
  --plugins <root>     Plugins directory (default: repository plugins/)
  --token [token]      Protect pages with a bearer token; omit the value to generate one
  --print-urls         Print one URL per mounted plugin page
  -h, --help           Show this help
`;

function readOption(
  name: string,
  inline: string | undefined,
  argv: readonly string[],
  index: number,
): { readonly value: string; readonly index: number } {
  if (inline !== undefined) return { value: inline, index };
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${name} requires a value`);
  }
  return { value, index: index + 1 };
}

function parsePort(value: string): number {
  if (!/^\d+$/.test(value)) throw new Error(`Invalid port: ${value}`);
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${value}`);
  }
  return port;
}

export function parseArgs(argv: readonly string[]): CliOptions {
  let host = DEFAULT_PAGE_SERVER_HOST;
  let port = DEFAULT_PAGE_SERVER_PORT;
  let pluginsRoot: string | undefined;
  let token: string | undefined;
  let printUrls = false;
  let help = false;

  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (typeof argument !== "string" || !argument.startsWith("-")) {
      throw new Error(`Unexpected argument: ${String(argument)}`);
    }

    const equals = argument.indexOf("=");
    const name = equals < 0 ? argument : argument.slice(0, equals);
    const inline = equals < 0 ? undefined : argument.slice(equals + 1);

    switch (name) {
      case "--host": {
        const parsed = readOption(name, inline, argv, index);
        if (parsed.value.trim().length === 0) throw new Error("--host cannot be empty");
        host = parsed.value;
        index = parsed.index;
        break;
      }
      case "--port": {
        const parsed = readOption(name, inline, argv, index);
        port = parsePort(parsed.value);
        index = parsed.index;
        break;
      }
      case "--plugins": {
        const parsed = readOption(name, inline, argv, index);
        if (parsed.value.length === 0) throw new Error("--plugins cannot be empty");
        pluginsRoot = parsed.value;
        index = parsed.index;
        break;
      }
      case "--token": {
        if (inline !== undefined) {
          token = inline;
          break;
        }
        const next = argv[index + 1];
        if (next === undefined || next.startsWith("-")) {
          token = "";
        } else {
          token = next;
          index++;
        }
        break;
      }
      case "--print-urls":
        if (inline !== undefined) throw new Error("--print-urls does not take a value");
        printUrls = true;
        break;
      case "-h":
      case "--help":
        if (inline !== undefined) throw new Error("--help does not take a value");
        help = true;
        break;
      default:
        throw new Error(`Unknown option: ${name}`);
    }
  }

  return {
    host,
    port,
    ...(pluginsRoot !== undefined ? { pluginsRoot } : {}),
    ...(token !== undefined ? { token } : {}),
    printUrls,
    help,
  };
}

/** Resolve the plugins directory without assuming the current working directory. */
export function resolvePluginsRoot(explicit?: string, cwd = process.cwd()): string {
  if (explicit !== undefined && explicit.length > 0) return path.resolve(cwd, explicit);

  const fromCwd = path.resolve(cwd, "plugins");
  if (existsSync(fromCwd) && statSync(fromCwd).isDirectory()) return fromCwd;

  const fromPackage = path.resolve(import.meta.dir, "../../../plugins");
  if (existsSync(fromPackage) && statSync(fromPackage).isDirectory()) return fromPackage;

  return fromCwd;
}

/**
 * Start the CLI server. Exported for embedding; signal handling lives in the
 * executable entry point below.
 */
export async function runCli(
  argv: readonly string[] = process.argv.slice(2),
): Promise<PageServerHandle | undefined> {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(HELP);
    return undefined;
  }

  const pluginsRoot = resolvePluginsRoot(options.pluginsRoot);
  if (!existsSync(pluginsRoot) || !statSync(pluginsRoot).isDirectory()) {
    throw new Error(`Plugins root does not exist: ${pluginsRoot}`);
  }

  const generated = options.token === "";
  const token = generated ? createPageToken() : options.token;
  const mounts = discoverPageMounts(pluginsRoot, {
    auth: token !== undefined ? "token" : "none",
    requireFiles: true,
  });

  const handle = startPageServer({
    host: options.host,
    port: options.port,
    ...(token !== undefined ? { token } : {}),
    mounts,
  });

  const base = formatPageServerBaseUrl(handle.host, handle.port);
  console.log(`[zeta-page-server] plugins root: ${pluginsRoot}`);
  console.log(`[zeta-page-server] listening on ${base} (host=${handle.host} port=${handle.port})`);
  if (generated) console.log(`[zeta-page-server] generated token: ${token}`);
  if (mounts.length === 0) {
    console.warn("[zeta-page-server] no HTML panels found");
  } else {
    console.log(`[zeta-page-server] mounted ${mounts.length} plugin page(s)`);
  }
  if (options.printUrls) {
    for (const mount of mounts) console.log(`${mount.pluginId}\t${handle.urlFor(mount.pluginId)}`);
  }

  return handle;
}

if (import.meta.main) {
  runCli()
    .then((handle) => {
      if (!handle) return;
      let stopping = false;
      const shutdown = (): void => {
        if (stopping) return;
        stopping = true;
        handle
          .stop()
          .then(() => process.exit(0))
          .catch((error: unknown) => {
            console.error(error);
            process.exit(1);
          });
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    })
    .catch((error: unknown) => {
      console.error(`[zeta-page-server] ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    });
}
