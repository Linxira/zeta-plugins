import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export function makeTempDir(prefix = "zeta-page-server-"): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

export function writeFixture(root: string, relative: string, content: string | Uint8Array): string {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
  return target;
}

export function removeDir(directory: string): void {
  rmSync(directory, { recursive: true, force: true });
}

export function baseUrl(port: number): string {
  return `http://127.0.0.1:${port}`;
}
