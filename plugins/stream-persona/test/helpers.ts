import type { ExtensionAPI } from "@linxiraos/zeta";
import * as fs from "node:fs";
import * as path from "node:path";

export const ROOT = path.resolve(import.meta.dir, "..");

export function readJson<T>(relative: string): T {
	return JSON.parse(fs.readFileSync(path.join(ROOT, relative), "utf8")) as T;
}

export function makeTranslator(en: Record<string, string>, zh: Record<string, string>, lang: "en" | "zh" = "en") {
	const primary = lang === "en" ? en : zh;
	return (key: string, fallback?: string): string => primary[key] ?? en[key] ?? fallback ?? key;
}

export interface ToolResultLike {
	content: Array<{ type: string; text: string }>;
	details: Record<string, unknown>;
	isError?: boolean;
}

export interface ToolDefLike {
	name: string;
	label?: string;
	description?: string;
	approval?: string;
	parameters?: unknown;
	execute: (
		callId: string,
		params: unknown,
		signal: unknown,
		onUpdate: unknown,
		ctx: unknown,
	) => Promise<ToolResultLike>;
}

export interface CommandDefLike {
	description?: string;
	handler: (args: string, ctx: unknown) => Promise<void>;
}

export interface Notification {
	message: string;
	level?: string;
}

export interface FakeHost {
	api: ExtensionAPI;
	tools: Map<string, ToolDefLike>;
	commands: Map<string, CommandDefLike>;
	notifications: Notification[];
	ctx: unknown;
}

export function fakeHost(lang: "en" | "zh" = "en"): FakeHost {
	const en = readJson<Record<string, string>>("locales/en.json");
	const zh = readJson<Record<string, string>>("locales/zh.json");
	const tools = new Map<string, ToolDefLike>();
	const commands = new Map<string, CommandDefLike>();
	const notifications: Notification[] = [];
	const string = (options?: unknown) => ({ type: "string", ...(options as Record<string, unknown> | undefined) });
	const any = (options?: unknown) => ({ type: "any", ...(options as Record<string, unknown> | undefined) });
	const optional = (schema: unknown) => ({ optional: true, schema });
	const number = (options?: unknown) => ({ type: "number", ...(options as Record<string, unknown> | undefined) });
	const boolean = (options?: unknown) => ({ type: "boolean", ...(options as Record<string, unknown> | undefined) });
	const array = (item: unknown, options?: unknown) => ({
		type: "array",
		item,
		...(options as Record<string, unknown> | undefined),
	});
	const api = {
		typebox: {
			Type: {
				Object: (shape: unknown) => shape,
				String: string,
				Any: any,
				Optional: optional,
				Number: number,
				Boolean: boolean,
				Array: array,
			},
		},
		registerTool: (tool: ToolDefLike) => {
			tools.set(tool.name, tool);
		},
		registerCommand: (name: string, command: CommandDefLike) => {
			commands.set(name, command);
		},
	};
	const ctx = {
		t: makeTranslator(en, zh, lang),
		ui: {
			notify: (message: string, level?: string) => {
				notifications.push({ message, level });
			},
		},
	};
	return { api: api as unknown as ExtensionAPI, tools, commands, notifications, ctx };
}

export async function callTool(host: FakeHost, name: string, params: unknown): Promise<ToolResultLike> {
	const tool = host.tools.get(name);
	if (!tool) throw new Error(`Tool not registered: ${name}`);
	return tool.execute("call-1", params, undefined, undefined, host.ctx);
}

export async function runCommand(host: FakeHost, name: string, args: string): Promise<void> {
	const command = host.commands.get(name);
	if (!command) throw new Error(`Command not registered: ${name}`);
	await command.handler(args, host.ctx);
}
