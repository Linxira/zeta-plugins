import * as fs from "node:fs";
import * as path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const pluginsDir = path.join(root, "plugins");
const errors: string[] = [];

function readJson(file: string): Record<string, unknown> {
	try {
		const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("expected an object");
		return parsed as Record<string, unknown>;
	} catch (error) {
		errors.push(`${path.relative(root, file)}: invalid JSON (${error instanceof Error ? error.message : String(error)})`);
		return {};
	}
}

if (!fs.existsSync(pluginsDir)) {
	console.error("Missing plugins/ directory");
	process.exit(1);
}

const folders = fs
	.readdirSync(pluginsDir, { withFileTypes: true })
	.filter(entry => entry.isDirectory())
	.map(entry => entry.name)
	.sort();

for (const folder of folders) {
	const pluginDir = path.join(pluginsDir, folder);
	const packageFile = path.join(pluginDir, "package.json");
	if (!fs.existsSync(packageFile)) {
		errors.push(`plugins/${folder}: missing package.json`);
		continue;
	}
	const pkg = readJson(packageFile);
	if (typeof pkg.name !== "string" || !pkg.name.trim()) errors.push(`plugins/${folder}: package.json name is required`);
	if (typeof pkg.version !== "string" || !pkg.version.trim()) errors.push(`plugins/${folder}: package.json version is required`);
	const zeta = pkg.zeta;
	if (!zeta || typeof zeta !== "object" || Array.isArray(zeta)) {
		errors.push(`plugins/${folder}: package.json requires a zeta manifest`);
		continue;
	}
	const manifest = zeta as Record<string, unknown>;
	const extensions = manifest.extensions;
	if (!Array.isArray(extensions) || extensions.length === 0 || extensions.some(entry => typeof entry !== "string")) {
		errors.push(`plugins/${folder}: zeta.extensions must be a non-empty string array`);
	} else {
		for (const entry of extensions) {
			const resolved = path.resolve(pluginDir, entry);
			if (!resolved.startsWith(pluginDir + path.sep) || !fs.existsSync(resolved)) {
				errors.push(`plugins/${folder}: extension entry missing or escapes plugin root: ${entry}`);
			}
		}
	}
	if (manifest.locales !== undefined) {
		if (!manifest.locales || typeof manifest.locales !== "object" || Array.isArray(manifest.locales)) {
			errors.push(`plugins/${folder}: zeta.locales must be a record`);
		} else {
			for (const [locale, rel] of Object.entries(manifest.locales as Record<string, unknown>)) {
				if (typeof rel !== "string") {
					errors.push(`plugins/${folder}: locale ${locale} path must be a string`);
					continue;
				}
				const resolved = path.resolve(pluginDir, rel);
				if (!resolved.startsWith(pluginDir + path.sep) || !fs.existsSync(resolved)) {
					errors.push(`plugins/${folder}: locale ${locale} file missing or escapes plugin root: ${rel}`);
				}
			}
		}
	}
	const pluginJsonFile = path.join(pluginDir, "plugin.json");
	if (fs.existsSync(pluginJsonFile)) {
		const pluginJson = readJson(pluginJsonFile);
		if (typeof pluginJson.id !== "string" || pluginJson.id !== folder) {
			errors.push(`plugins/${folder}: plugin.json id must match folder name`);
		}
	}
}

const marketplaceFile = path.join(root, ".zeta-plugin", "marketplace.json");
const marketplace = readJson(marketplaceFile);
if (marketplace.name !== "zeta-official") errors.push(".zeta-plugin/marketplace.json: name must be zeta-official");
if (!marketplace.owner || typeof marketplace.owner !== "object") {
	errors.push(".zeta-plugin/marketplace.json: owner is required");
}
const entries = Array.isArray(marketplace.plugins) ? marketplace.plugins : [];
if (!Array.isArray(marketplace.plugins)) errors.push(".zeta-plugin/marketplace.json: plugins must be an array");
const entryNames = new Set<string>();
for (const entry of entries) {
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
		errors.push(".zeta-plugin/marketplace.json: plugin entry must be an object");
		continue;
	}
	const record = entry as Record<string, unknown>;
	const name = typeof record.name === "string" ? record.name : "";
	const source = typeof record.source === "string" ? record.source : "";
	if (!folders.includes(name)) errors.push(`.zeta-plugin/marketplace.json: unknown plugin ${name || "(missing name)"}`);
	if (entryNames.has(name)) errors.push(`.zeta-plugin/marketplace.json: duplicate plugin ${name}`);
	entryNames.add(name);
	if (!source.startsWith("./plugins/") || !fs.existsSync(path.resolve(root, source))) {
		errors.push(`.zeta-plugin/marketplace.json: ${name || "(missing name)"} source must point at an existing plugin folder`);
	}
}
for (const folder of folders) {
	if (!entryNames.has(folder)) errors.push(`.zeta-plugin/marketplace.json: missing plugin ${folder}`);
}
if (errors.length > 0) {
	for (const error of errors) console.error(`✗ ${error}`);
	process.exit(1);
}
console.log(`✓ ${folders.length} plugin package(s) valid: ${folders.join(", ")}`);
console.log(`✓ marketplace catalog valid: ${entryNames.size} plugin(s)`);
