import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";

const root = path.resolve(import.meta.dir, "..");
const pluginsDir = path.join(root, "plugins");
const args = process.argv.slice(2);
let outDir = path.join(root, "dist", "release");
let tag: string | undefined;
let ref: string | undefined;
let only: string | undefined;
for (let i = 0; i < args.length; i++) {
	const arg = args[i];
	if (arg === "--out") outDir = path.resolve(args[++i] ?? outDir);
	else if (arg === "--tag") tag = args[++i];
	else if (arg === "--ref") ref = args[++i];
	else if (arg === "--only") only = args[++i];
	else {
		console.error(`Unknown argument: ${arg}`);
		process.exit(2);
	}
}

interface PluginRecord {
	readonly id: string;
	readonly name: string;
	readonly packageName: string;
	readonly version: string;
	readonly description: string;
	readonly category?: string;
	readonly path: string;
	readonly archive: string;
	readonly sha256: string;
}

function pluginFolders(): string[] {
	const folders = fs
		.readdirSync(pluginsDir, { withFileTypes: true })
		.filter(entry => entry.isDirectory())
		.map(entry => entry.name)
		.sort();
	if (!only) return folders;
	if (!folders.includes(only)) {
		console.error(`Plugin folder not found: ${only}`);
		process.exit(1);
	}
	return [only];
}

function zipPlugin(pluginDir: string, archivePath: string): void {
	const attempts: { cmd: string; args: string[]; cwd?: string }[] =
		process.platform === "win32"
			? [{ cmd: "tar", args: ["-a", "-c", "-f", archivePath, "-C", pluginDir, "."] }]
			: [
					{ cmd: "zip", args: ["-qr", archivePath, "."], cwd: pluginDir },
					{ cmd: "tar", args: ["-a", "-c", "-f", archivePath, "-C", pluginDir, "."] },
				];
	let lastError: unknown;
	for (const attempt of attempts) {
		try {
			const result = Bun.spawnSync([attempt.cmd, ...attempt.args], {
				cwd: attempt.cwd ?? root,
				stdout: "pipe",
				stderr: "pipe",
			});
			if (result.exitCode === 0) return;
			lastError = new Error(`${attempt.cmd} exited ${result.exitCode}: ${result.stderr.toString()}`);
		} catch (error) {
			lastError = error;
		}
	}
	throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

fs.mkdirSync(outDir, { recursive: true });
const records: PluginRecord[] = [];
for (const folder of pluginFolders()) {
	const pluginDir = path.join(pluginsDir, folder);
	const pkg = JSON.parse(fs.readFileSync(path.join(pluginDir, "package.json"), "utf8")) as {
		name?: string;
		version?: string;
		description?: string;
		zeta?: { version?: string };
	};
	if (!pkg.name || !pkg.version || !pkg.zeta) throw new Error(`plugins/${folder}: invalid package.json/zeta manifest`);
	let pluginMeta: { name?: string; description?: string; category?: string } = {};
	const pluginJson = path.join(pluginDir, "plugin.json");
	if (fs.existsSync(pluginJson)) {
		pluginMeta = JSON.parse(fs.readFileSync(pluginJson, "utf8")) as typeof pluginMeta;
	}
	const archive = `zeta-plugin-${folder}-${pkg.version}.zip`;
	const archivePath = path.join(outDir, archive);
	fs.rmSync(archivePath, { force: true });
	zipPlugin(pluginDir, archivePath);
	const hash = createHash("sha256").update(fs.readFileSync(archivePath)).digest("hex");
	records.push({
		id: folder,
		name: pluginMeta.name ?? folder,
		packageName: pkg.name,
		version: pkg.version,
		description: pluginMeta.description ?? pkg.description ?? "",
		...(pluginMeta.category ? { category: pluginMeta.category } : {}),
		path: `plugins/${folder}`,
		archive,
		sha256: hash,
	});
	console.log(`packaged ${archive}`);
}

const catalog = {
	schemaVersion: 1,
	repository: "https://github.com/Linxira-OS/zeta-plugins",
	distribution: { githubReleases: true, npm: false },
	...(tag ? { tag } : {}),
	plugins: records,
};
fs.writeFileSync(path.join(outDir, "catalog.json"), `${JSON.stringify(catalog, null, 2)}\n`);
const sourceRef = ref ?? tag ?? "main";
const rootPackage = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { version?: string };
const marketplace = {
	$schema: "https://anthropic.com/claude-code/marketplace.schema.json",
	name: "zeta-official",
	owner: { name: "Linxira-OS" },
	metadata: {
		description:
			"Official Zeta plugins: voice, memory, research, companion 2D/3D, vision, notes, live connectors and livestream persona",
		version: rootPackage.version ?? "0.0.1",
		pluginRoot: "./plugins",
	},
	plugins: records.map(record => ({
		name: record.id,
		description: record.description,
		version: record.version,
		...(record.category ? { category: record.category } : {}),
		license: "MIT",
		repository: "https://github.com/Linxira-OS/zeta-plugins",
		source: {
			source: "git-subdir",
			url: "https://github.com/Linxira-OS/zeta-plugins.git",
			path: record.path,
			ref: sourceRef,
		},
	})),
};
fs.writeFileSync(path.join(outDir, "marketplace.json"), `${JSON.stringify(marketplace, null, 2)}\n`);
const sums = records.map(record => `${record.sha256}  ${record.archive}`).join("\n");
fs.writeFileSync(path.join(outDir, "SHA256SUMS"), `${sums}\n`);
console.log(`wrote catalog.json, marketplace.json and SHA256SUMS to ${path.relative(root, outDir)}`);
