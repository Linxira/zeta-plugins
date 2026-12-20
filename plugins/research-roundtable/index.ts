/**
 * Research Roundtable — bounded multi-participant research workflows for Zeta.
 *
 * The extension registers one read-approval tool (`research_roundtable`) and
 * one slash command (`/roundtable`). All model calls are delegated to an
 * injected adapter; the host adapter uses the session's existing side-turn
 * primitive (`ctx.runEphemeralTurn`), so the plugin never starts a scheduler or
 * talks to a provider directly.
 */

import type { ExtensionAPI } from "@linxiraos/zeta";
import {
	buildHandoffSummary,
	runRoundtable,
	type EvidenceInput,
	type ModelCallAdapter,
	type ModelCallUsage,
	type RoundtableOptions,
	type RoundtableParticipant,
	type RoundtableRequest,
	type RoundtableResult,
} from "./src/roundtable.ts";

export * from "./src/roundtable.ts";

export const ROUNDTABLE_TOOL = "research_roundtable";
export const ROUNDTABLE_COMMAND = "roundtable";

type Translator = (key: string, fallback?: string) => string;

export interface RoundtableHostMemory {
	search?: (
		query: string,
		options?: { limit?: number; signal?: AbortSignal },
	) => Promise<{ items?: ReadonlyArray<{ content?: unknown }> }>;
	save?: (
		input: string | { content: string; context?: string; source?: string; importance?: number },
	) => Promise<unknown>;
}

/** The slice of ExtensionContext the plugin consumes. */
export interface RoundtableHostContext {
	t?: Translator;
	runEphemeralTurn?: (options: {
		promptText: string;
		purpose?: string;
		tools?: false;
		signal?: AbortSignal;
	}) => Promise<{ replyText?: string; assistantMessage?: unknown }>;
	memory?: RoundtableHostMemory;
	ui?: { notify: (message: string, level?: string) => void };
}

export interface ResearchRoundtablePluginOptions {
	/** Override how the model-call adapter is created (host/mock injection). */
	createAdapter?: (context: RoundtableHostContext) => ModelCallAdapter | undefined;
}

export interface ParsedRoundtableCommand {
	topic: string;
	objective?: string;
	notes: string[];
	models?: string[];
	rounds?: number;
	maxTurns?: number;
	maxTokens?: number;
	maxCostUsd?: number;
	timeoutMs?: number;
	memoryQuery?: string;
	saveMemory: boolean;
	help: boolean;
}

export class CommandArgsError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CommandArgsError";
	}
}

function hostContext(ctx: unknown): RoundtableHostContext {
	// ExtensionContext is host-owned and not imported as a value; the plugin only
	// reads the optional hooks documented on ExtensionContext / ExtensionCommandContext.
	return (ctx ?? {}) as RoundtableHostContext;
}

function translatorFor(host: RoundtableHostContext): Translator {
	if (typeof host.t === "function") {
		const translate = host.t;
		return (key, fallback) => translate(key, fallback);
	}
	return (key, fallback) => fallback ?? key;
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function firstNumber(...values: unknown[]): number | undefined {
	for (const value of values) {
		const numeric = finiteNumber(value);
		if (numeric !== undefined) return numeric;
	}
	return undefined;
}

function extractHostUsage(message: unknown): ModelCallUsage | undefined {
	if (typeof message !== "object" || message === null || !("usage" in message)) return undefined;
	const usage = message.usage;
	if (typeof usage !== "object" || usage === null) return undefined;
	const record = usage as Record<string, unknown>;
	const baseInput = firstNumber(record.inputTokens, record.input, record.promptTokens);
	const cacheRead = finiteNumber(record.cacheRead) ?? 0;
	const cacheWrite = finiteNumber(record.cacheWrite) ?? 0;
	const inputTokens = baseInput !== undefined ? baseInput + cacheRead + cacheWrite : cacheRead + cacheWrite > 0 ? cacheRead + cacheWrite : undefined;
	const outputTokens = firstNumber(record.outputTokens, record.output, record.completionTokens);

	let costUsd: number | undefined;
	const cost = record.cost;
	if (typeof cost === "number") {
		costUsd = finiteNumber(cost);
	} else if (typeof cost === "object" && cost !== null && "total" in cost) {
		costUsd = finiteNumber(cost.total);
	}
	costUsd = costUsd ?? finiteNumber(record.costUsd);

	const extracted: ModelCallUsage = {};
	if (inputTokens !== undefined) extracted.inputTokens = inputTokens;
	if (outputTokens !== undefined) extracted.outputTokens = outputTokens;
	if (costUsd !== undefined) extracted.costUsd = costUsd;
	return Object.keys(extracted).length > 0 ? extracted : undefined;
}

/**
 * Build the default adapter on top of the session's existing side-turn API.
 * Returns undefined when the host does not support side turns.
 */
export function createHostAdapter(context: RoundtableHostContext): ModelCallAdapter | undefined {
	const runEphemeralTurn = context.runEphemeralTurn;
	if (typeof runEphemeralTurn !== "function") return undefined;
	return async request => {
		// No output-token cap is passed: some transports reject EphemeralTurn maxTokens.
		// The engine still enforces budgets between turns and gives adapters remaining budget.
		const options: {
			promptText: string;
			purpose: string;
			tools: false;
			signal: AbortSignal;
		} = {
			promptText: request.prompt,
			purpose: "research-roundtable",
			tools: false,
			signal: request.signal,
		};
		const result = await runEphemeralTurn.call(context, options);
		const replyText = typeof result?.replyText === "string" ? result.replyText : "";
		const usage = extractHostUsage(result?.assistantMessage);
		return usage ? { text: replyText, usage } : { text: replyText };
	};
}

export interface MemoryHandoff {
	requested: boolean;
	available: boolean;
	query?: string;
	notesAdded: number;
	error?: string;
}

export interface CollectedNotes {
	notes: string[];
	memory: MemoryHandoff;
}

function readNoteInput(value: unknown): string[] {
	if (typeof value === "string") return [value];
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is string => typeof item === "string");
}

/** Read optional caller notes and, when requested, search the host memory runtime. */
export async function collectNotesAndMemory(
	context: RoundtableHostContext,
	rawNotes: unknown,
	rawMemoryQuery: unknown,
	signal?: AbortSignal,
): Promise<CollectedNotes> {
	const notes = readNoteInput(rawNotes);
	const query = typeof rawMemoryQuery === "string" && rawMemoryQuery.trim() ? rawMemoryQuery.trim() : undefined;
	const memory: MemoryHandoff = {
		requested: Boolean(query),
		available: Boolean(context.memory && typeof context.memory.search === "function"),
		notesAdded: 0,
	};
	if (query) memory.query = query;
	if (query && context.memory && typeof context.memory.search === "function") {
		try {
			const searchOptions: { limit: number; signal?: AbortSignal } = { limit: 5 };
			if (signal) searchOptions.signal = signal;
			const found = await context.memory.search(query, searchOptions);
			const items = Array.isArray(found?.items) ? found.items : [];
			for (const item of items.slice(0, 5)) {
				const content = typeof item?.content === "string" ? item.content.trim() : "";
				if (!content) continue;
				notes.push(content);
				memory.notesAdded += 1;
			}
		} catch (error) {
			memory.error = error instanceof Error ? error.message : String(error);
		}
	}
	return { notes, memory };
}

export function formatRoundtableResult(result: RoundtableResult, t: Translator = (key, fallback) => fallback ?? key): string {
	const lines: string[] = [
		`${t("report.title", "Research roundtable")}: ${result.topic}`,
		`${t("report.status", "Status")}: ${result.status}${result.stopReason ? ` (${result.stopReason})` : ""}`,
	];
	if (result.degradation.degraded) {
		lines.push(`${t("report.degraded", "Degraded mode")}: ${result.degradation.reasons.join(", ")}`);
	}
	lines.push("", result.report.text);
	if (result.report.generatedBy === "adapter" && result.report.citations.length > 0) {
		lines.push("", `${t("report.sources", "Sources cited")}:`);
		for (const item of result.report.citations) {
			lines.push(`- [${item.id}] ${item.title}${item.url ? ` — ${item.url}` : ""}`);
		}
	}
	return lines.join("\n");
}

function tokenizeCommand(input: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	let escaping = false;
	let hasToken = false;
	for (const char of input) {
		if (escaping) {
			current += char;
			escaping = false;
			hasToken = true;
			continue;
		}
		if (char === "\\" && quote !== "'") {
			escaping = true;
			hasToken = true;
			continue;
		}
		if (quote) {
			if (char === quote) quote = null;
			else current += char;
			hasToken = true;
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			hasToken = true;
			continue;
		}
		if (/\s/.test(char)) {
			if (hasToken) {
				tokens.push(current);
				current = "";
				hasToken = false;
			}
			continue;
		}
		current += char;
		hasToken = true;
	}
	if (quote) throw new CommandArgsError("unterminated quote");
	if (escaping) current += "\\";
	if (hasToken) tokens.push(current);
	return tokens;
}

function parseNumberFlag(flag: string, value: string): number {
	const trimmed = value.trim();
	if (!trimmed) throw new CommandArgsError(`missing value for ${flag}`);
	const numeric = Number(trimmed);
	if (!Number.isFinite(numeric) || numeric < 0) throw new CommandArgsError(`${flag} expects a non-negative number`);
	return numeric;
}

export function parseCommandArgs(raw: string): ParsedRoundtableCommand {
	const tokens = tokenizeCommand(raw ?? "");
	const parsed: ParsedRoundtableCommand = { topic: "", notes: [], saveMemory: false, help: false };
	const topicTokens: string[] = [];
	const models: string[] = [];

	const readValue = (index: number, inline: string | undefined, flag: string): [string, number] => {
		if (inline !== undefined) return [inline, index];
		const next = tokens[index + 1];
		if (next === undefined || next.startsWith("--")) throw new CommandArgsError(`missing value for ${flag}`);
		return [next, index + 1];
	};

	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (!token.startsWith("--")) {
			topicTokens.push(token);
			continue;
		}
		const equals = token.indexOf("=");
		const flag = equals >= 0 ? token.slice(0, equals) : token;
		const inline = equals >= 0 ? token.slice(equals + 1) : undefined;
		switch (flag) {
			case "--help":
				parsed.help = true;
				break;
			case "--save-memory":
				parsed.saveMemory = true;
				break;
			case "--rounds": {
				const [value, nextIndex] = readValue(index, inline, flag);
				parsed.rounds = parseNumberFlag(flag, value);
				index = nextIndex;
				break;
			}
			case "--max-turns": {
				const [value, nextIndex] = readValue(index, inline, flag);
				parsed.maxTurns = parseNumberFlag(flag, value);
				index = nextIndex;
				break;
			}
			case "--max-tokens": {
				const [value, nextIndex] = readValue(index, inline, flag);
				parsed.maxTokens = parseNumberFlag(flag, value);
				index = nextIndex;
				break;
			}
			case "--max-cost":
			case "--max-cost-usd": {
				const [value, nextIndex] = readValue(index, inline, flag);
				parsed.maxCostUsd = parseNumberFlag(flag, value);
				index = nextIndex;
				break;
			}
			case "--timeout-ms": {
				const [value, nextIndex] = readValue(index, inline, flag);
				parsed.timeoutMs = parseNumberFlag(flag, value);
				index = nextIndex;
				break;
			}
			case "--note":
			case "--notes": {
				const [value, nextIndex] = readValue(index, inline, flag);
				if (value.trim()) parsed.notes.push(value);
				index = nextIndex;
				break;
			}
			case "--objective": {
				const [value, nextIndex] = readValue(index, inline, flag);
				if (value.trim()) parsed.objective = value.trim();
				index = nextIndex;
				break;
			}
			case "--memory-query": {
				const [value, nextIndex] = readValue(index, inline, flag);
				if (value.trim()) parsed.memoryQuery = value.trim();
				index = nextIndex;
				break;
			}
			case "--model":
			case "--models": {
				const [value, nextIndex] = readValue(index, inline, flag);
				for (const part of value.split(",")) {
					const model = part.trim();
					if (model && !models.includes(model)) models.push(model);
				}
				index = nextIndex;
				break;
			}
			default:
				throw new CommandArgsError(`unknown option ${flag}`);
		}
	}

	if (models.length > 0) parsed.models = models;
	parsed.topic = topicTokens.join(" ").trim();
	return parsed;
}

function buildOptions(source: {
	rounds?: number;
	maxTurns?: number;
	maxTokens?: number;
	maxCostUsd?: number;
	timeoutMs?: number;
}, signal?: AbortSignal): RoundtableOptions {
	const options: RoundtableOptions = {};
	if (source.rounds !== undefined) options.rounds = source.rounds;
	if (source.maxTurns !== undefined) options.maxTurns = source.maxTurns;
	if (source.maxTokens !== undefined) options.maxTokens = source.maxTokens;
	if (source.maxCostUsd !== undefined) options.maxCostUsd = source.maxCostUsd;
	if (source.timeoutMs !== undefined) options.timeoutMs = source.timeoutMs;
	if (signal) options.signal = signal;
	return options;
}

export function createResearchRoundtablePlugin(
	pi: ExtensionAPI,
	pluginOptions: ResearchRoundtablePluginOptions = {},
): void {
	const Type = pi.typebox.Type;
	const makeAdapter = (host: RoundtableHostContext): ModelCallAdapter | undefined =>
		pluginOptions.createAdapter ? pluginOptions.createAdapter(host) : createHostAdapter(host);

	pi.registerTool({
		name: ROUNDTABLE_TOOL,
		label: "Research roundtable",
		description:
			"Run a bounded multi-participant research roundtable (discussion, critique, synthesis) through the host model adapter. Returns the transcript, cited evidence, usage, and a final report.",
		approval: "read",
		parameters: Type.Object({
			topic: Type.String({ description: "Research topic or question (required)." }),
			objective: Type.Optional(Type.String({ description: "Optional goal for the final report." })),
			notes: Type.Optional(
				Type.Array(Type.String({ description: "Note or memory snippet to consider." }), {
					description: "Optional prior notes or memory snippets.",
				}),
			),
			evidence: Type.Optional(
				Type.Array(
					Type.Object({
						id: Type.Optional(Type.String({ description: "Optional citation id; auto S1..Sn when omitted." })),
						title: Type.Optional(Type.String({ description: "Evidence title." })),
						url: Type.Optional(Type.String({ description: "Evidence URL." })),
						snippet: Type.Optional(Type.String({ description: "Evidence excerpt." })),
					}),
					{ description: "Evidence items the participants may cite as [S1], [S2], ..." },
				),
			),
			participants: Type.Optional(
				Type.Array(
					Type.Object({
						id: Type.Optional(Type.String({ description: "Participant id." })),
						name: Type.Optional(Type.String({ description: "Display name." })),
						role: Type.Optional(
							Type.String({ description: "researcher | critic | synthesizer | generalist" }),
						),
						model: Type.Optional(Type.String({ description: "Optional model label passed to the adapter." })),
					}),
					{ description: "Optional participant roster; defaults to researcher + critic + synthesizer." },
				),
			),
			models: Type.Optional(
				Type.Array(Type.String({ description: "Model id or label." }), {
					description: "Optional available models; a single model degrades to one solo participant.",
				}),
			),
			rounds: Type.Optional(Type.Number({ description: "Discussion/critique cycles (clamped 1..5, default 1)." })),
			maxTurns: Type.Optional(Type.Number({ description: "Maximum adapter calls (default 24)." })),
			maxTokens: Type.Optional(Type.Number({ description: "Maximum total tokens (default 60000)." })),
			maxCostUsd: Type.Optional(Type.Number({ description: "Maximum estimated cost in USD (default 2)." })),
			timeoutMs: Type.Optional(Type.Number({ description: "Overall timeout in milliseconds (default 180000)." })),
			memoryQuery: Type.Optional(
				Type.String({ description: "Optional query for the host memory runtime (read-only search)." }),
			),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const host = hostContext(ctx);
			const t = translatorFor(host);
			try {
				const raw = params && typeof params === "object" ? (params as Record<string, unknown>) : {};
				const topic = typeof raw.topic === "string" ? raw.topic.trim() : "";
				if (!topic) throw new Error(t("error.topicRequired", "A non-empty research topic is required."));
				const adapter = makeAdapter(host);
				if (!adapter) {
					const message = t(
						"error.adapterUnavailable",
						"Host model adapter is unavailable: this session does not support side turns (runEphemeralTurn), so no model calls were made.",
					);
					return { content: [{ type: "text" as const, text: message }], details: { ok: false, error: message } };
				}
				const collected = await collectNotesAndMemory(host, raw.notes, raw.memoryQuery, signal);
				const request: RoundtableRequest = { topic, notes: collected.notes };
				if (typeof raw.objective === "string" && raw.objective.trim()) request.objective = raw.objective.trim();
				if (Array.isArray(raw.evidence)) request.evidence = raw.evidence as readonly (EvidenceInput | string)[];
				if (Array.isArray(raw.participants)) {
					request.participants = raw.participants as readonly (Partial<RoundtableParticipant> | string)[];
				}
				if (Array.isArray(raw.models)) {
					request.models = raw.models.filter((item): item is string => typeof item === "string");
				}
				const options = buildOptions(
					{
						rounds: typeof raw.rounds === "number" ? raw.rounds : undefined,
						maxTurns: typeof raw.maxTurns === "number" ? raw.maxTurns : undefined,
						maxTokens: typeof raw.maxTokens === "number" ? raw.maxTokens : undefined,
						maxCostUsd: typeof raw.maxCostUsd === "number" ? raw.maxCostUsd : undefined,
						timeoutMs: typeof raw.timeoutMs === "number" ? raw.timeoutMs : undefined,
					},
					signal,
				);
				const result = await runRoundtable(request, adapter, options);
				const handoff = {
					memory: collected.memory,
					summary: buildHandoffSummary(result),
					report: {
						topic: result.topic,
						status: result.status,
						generatedBy: result.report.generatedBy,
						citations: result.report.citations,
						text: result.report.text,
					},
				};
				const details = { ok: true, ...result, handoff };
				return {
					content: [{ type: "text" as const, text: formatRoundtableResult(result, t) }],
					details,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					content: [{ type: "text" as const, text: `${t("error.runFailed", "Research roundtable failed")}: ${message}` }],
					details: { ok: false, error: message },
				};
			}
		},
	});

	pi.registerCommand(ROUNDTABLE_COMMAND, {
		description: "Run a bounded research roundtable (discussion, critique, synthesis)",
		handler: async (args, ctx) => {
			const host = hostContext(ctx);
			const t = translatorFor(host);
			const notify = (message: string) => {
				if (host.ui && typeof host.ui.notify === "function") host.ui.notify(message);
			};
			let parsed: ParsedRoundtableCommand;
			try {
				parsed = parseCommandArgs(args ?? "");
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				notify(`${t("command.invalidArgs", "Invalid roundtable arguments")}: ${message}`);
				notify(
					t(
						"command.usage",
						"Usage: /roundtable <topic> [--rounds N] [--max-turns N] [--max-tokens N] [--max-cost USD] [--timeout-ms N] [--note TEXT] [--objective TEXT] [--model A,B] [--memory-query TEXT] [--save-memory]",
					),
				);
				return;
			}
			if (parsed.help) {
				notify(
					t(
						"command.usage",
						"Usage: /roundtable <topic> [--rounds N] [--max-turns N] [--max-tokens N] [--max-cost USD] [--timeout-ms N] [--note TEXT] [--objective TEXT] [--model A,B] [--memory-query TEXT] [--save-memory]",
					),
				);
				return;
			}
			if (!parsed.topic) {
				notify(t("command.emptyTopic", "Provide a research topic: /roundtable <topic>"));
				return;
			}
			const adapter = makeAdapter(host);
			if (!adapter) {
				notify(
					t(
						"error.adapterUnavailable",
						"Host model adapter is unavailable: this session does not support side turns (runEphemeralTurn), so no model calls were made.",
					),
				);
				return;
			}
			const collected = await collectNotesAndMemory(host, parsed.notes, parsed.memoryQuery);
			try {
				const request: RoundtableRequest = { topic: parsed.topic, notes: collected.notes };
				if (parsed.objective) request.objective = parsed.objective;
				if (parsed.models) request.models = parsed.models;
				const result = await runRoundtable(
					request,
					adapter,
					buildOptions({
						rounds: parsed.rounds,
						maxTurns: parsed.maxTurns,
						maxTokens: parsed.maxTokens,
						maxCostUsd: parsed.maxCostUsd,
						timeoutMs: parsed.timeoutMs,
					}),
				);
				if (parsed.saveMemory) {
					if (host.memory && typeof host.memory.save === "function") {
						try {
							await host.memory.save({
								content: buildHandoffSummary(result),
								context: "research-roundtable",
								source: "roundtable",
							});
							notify(t("command.memorySaved", "Roundtable summary saved to memory."));
						} catch (error) {
							const message = error instanceof Error ? error.message : String(error);
							notify(`${t("command.memorySaveFailed", "Could not save roundtable summary to memory")}: ${message}`);
						}
					} else {
						notify(
							t(
								"command.memoryUnavailable",
								"Memory save requested, but this host has no writable memory runtime.",
							),
						);
					}
				}
				notify(formatRoundtableResult(result, t));
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				notify(`${t("error.runFailed", "Research roundtable failed")}: ${message}`);
			}
		},
	});
}

export default function researchRoundtablePlugin(pi: ExtensionAPI): void {
	createResearchRoundtablePlugin(pi);
}
