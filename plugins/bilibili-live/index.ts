/**
 * Bilibili Live — Zeta plugin behaviour layer.
 *
 * Registers tools and a slash command for reading normalized live event state,
 * previewing normalization, and issuing explicit Host-granted send/reply
 * requests. The plugin core holds no network client and no credentials: a Host
 * supplies connector callbacks (`adapter.subscribe`, `sendReply`, `sendDanmaku`)
 * and grants (`hostGrants` or `adapter.hasGrant`). Without an explicit
 * `external.send` grant every send/reply request is denied.
 */

import type { ExtensionAPI } from "@linxiraos/zeta";
import {
	DEFAULT_MAX_CONTENT_LENGTH,
	LiveEventPipeline,
	SEND_GRANT,
	dispatchSendRequest,
	hasSendGrant,
	type BilibiliConnectorAdapter,
	type HostGrantSource,
	type IngestResult,
	type LiveEventPipelineOptions,
	type ModerationHook,
	type RateLimitPolicy,
	type SendOutcome,
} from "./core.ts";

export const STATUS_TOOL = "bilibili_live_status";
export const EVENTS_TOOL = "bilibili_live_events";
export const DIGEST_TOOL = "bilibili_live_digest";
export const NORMALIZE_TOOL = "bilibili_live_normalize";
export const SEND_TOOL = "bilibili_live_send";
export const COMMAND_NAME = "bilibili-live";
export const LIVE_PAGE = "pages/live.html";

export interface BilibiliLiveOptions {
	roomId?: string;
	adapter?: BilibiliConnectorAdapter;
	hostGrants?: HostGrantSource;
	moderationHooks?: readonly ModerationHook[];
	maxQueueSize?: number;
	maxRawBytes?: number;
	maxContentLength?: number;
	maxUserNameLength?: number;
	dedupeWindow?: number;
	rateLimit?: RateLimitPolicy | false;
	now?: () => number;
	pipeline?: LiveEventPipeline;
}

export interface BilibiliLiveController {
	pipeline: LiveEventPipeline;
	ingest(raw: unknown): IngestResult;
	dispose(): void;
}

type Translate = (key: string, fallback?: string) => string;

function translateFrom(ctx: unknown): Translate {
	const candidate = (ctx as { t?: unknown } | undefined)?.t;
	if (typeof candidate === "function") {
		return (key, fallback) => (candidate as Translate)(key, fallback);
	}
	return (key, fallback) => fallback ?? key;
}

function describeSendOutcome(outcome: SendOutcome, t: Translate): string {
	if (outcome.ok) {
		return t("send.sent", "Sent ({mode}).").replace("{mode}", outcome.mode ?? "");
	}
	if (outcome.denied) {
		return t("send.denied", "Denied: external sending requires the Host `external.send` grant.");
	}
	if (outcome.code === "connector-unavailable") {
		return t("send.connectorUnavailable", "Host connector adapter is not available for sending.");
	}
	return t("send.invalid", "Send request rejected: {reason}").replace(
		"{reason}",
		outcome.message ?? outcome.code ?? "invalid",
	);
}

/**
 * Create the plugin surface with explicit options. Used by tests and Hosts that
 * inject a connector adapter + grant source; the default export calls it with
 * offline defaults.
 */
export function createBilibiliLivePlugin(
	pi: ExtensionAPI,
	options: BilibiliLiveOptions = {},
): BilibiliLiveController {
	const now = options.now ?? (() => Date.now());
	const pipeline =
		options.pipeline ??
		new LiveEventPipeline({
			roomId: options.roomId,
			maxQueueSize: options.maxQueueSize,
			maxRawBytes: options.maxRawBytes,
			maxContentLength: options.maxContentLength,
			maxUserNameLength: options.maxUserNameLength,
			dedupeWindow: options.dedupeWindow,
			rateLimit: options.rateLimit,
			moderationHooks: options.moderationHooks,
			now,
		} satisfies LiveEventPipelineOptions);

	const adapter = options.adapter;
	const hostGrants = options.hostGrants;
	const outboundHooks = options.moderationHooks ?? pipeline.moderationHooks;
	const outboundMaxLength = options.maxContentLength ?? pipeline.maxContentLength;

	let unsubscribe: (() => void) | undefined;
	if (adapter?.subscribe) {
		try {
			const result = adapter.subscribe(raw => {
				pipeline.ingest(raw);
			});
			if (typeof result === "function") unsubscribe = result;
		} catch {
			// The Host connector subscription is optional; the plugin stays offline.
		}
	}

	const Type = pi.typebox.Type;

	pi.registerTool({
		name: STATUS_TOOL,
		label: "Bilibili live status",
		description:
			"Return Bilibili live stream status: configured room, connector mode, queue size, cursor, room state, and whether the Host granted external.send. Read-only and offline; never exposes credentials.",
		approval: "read",
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const t = translateFrom(ctx);
			const stats = pipeline.stats();
			const room = pipeline.room;
			const granted = await hasSendGrant(adapter, hostGrants);
			const connection = adapter ? "host-adapter" : "none";
			const rows = [
				{ field: t("field.room", "Room"), value: pipeline.roomId || room?.roomId || "—" },
				{
					field: t("field.connection", "Connector"),
					value: adapter
						? t("status.connection.adapter", "Host connector adapter")
						: t("status.connection.none", "No host connector"),
				},
				{ field: t("field.cursor", "Cursor"), value: String(stats.cursor) },
				{ field: t("field.queue", "Queue"), value: `${stats.size}/${stats.maxQueueSize}` },
				{ field: t("field.dropped", "Dropped"), value: String(stats.dropped) },
				{
					field: t("field.grant", "External send grant"),
					value: granted ? t("value.yes", "yes") : t("value.no", "no"),
				},
				...(room ? [{ field: t("field.liveStatus", "Live status"), value: room.liveStatus }] : []),
			];
			const details = {
				ok: true,
				roomId: pipeline.roomId || room?.roomId || "",
				connection,
				cursor: stats.cursor,
				queue: { size: stats.size, maxSize: stats.maxQueueSize, dropped: stats.dropped },
				stats,
				room,
				grants: { externalSend: granted },
				requiredGrant: SEND_GRANT,
				rows,
			};
			return {
				content: [{ type: "text" as const, text: JSON.stringify(details) }],
				details,
			};
		},
	});

	pi.registerTool({
		name: EVENTS_TOOL,
		label: "Bilibili live events",
		description:
			"Read normalized Bilibili live events after an optional cursor (seq), bounded by the pipeline queue. Read-only and offline.",
		approval: "read",
		parameters: Type.Object({
			since: Type.Optional(Type.Number({ description: "Return events with seq greater than this cursor" })),
			limit: Type.Optional(Type.Number({ description: "Maximum number of most recent events to return" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			const window = pipeline.eventsSince(params?.since, params?.limit);
			const rows = window.events.map(event => ({
				seq: event.seq,
				kind: event.kind,
				user: event.user.name || "—",
				content: event.content,
			}));
			const details = {
				ok: true,
				cursor: window.cursor,
				reset: window.reset,
				truncated: window.truncated,
				events: window.events,
				rows,
			};
			return {
				content: [{ type: "text" as const, text: JSON.stringify(details) }],
				details,
			};
		},
	});

	pi.registerTool({
		name: DIGEST_TOOL,
		label: "Bilibili live digest",
		description:
			"Build a bounded window digest from retained live events: counts by kind, high-value SC/gift/member highlights, questions, top users, top topics, latest room state, and cursor reset/truncation flags. Read-only and offline.",
		approval: "read",
		parameters: Type.Object({
			since: Type.Optional(Type.Number({ description: "Digest events with seq greater than this cursor" })),
			limit: Type.Optional(Type.Number({ description: "Maximum retained events to digest (default 50, capped by queue)" })),
			maxTopics: Type.Optional(Type.Number({ description: "Maximum topics (1-30, default 10)" })),
			maxQuestions: Type.Optional(Type.Number({ description: "Maximum questions (1-20, default 5)" })),
			maxHighlights: Type.Optional(Type.Number({ description: "Maximum SC/gift/member highlights (1-20, default 8)" })),
			maxUsers: Type.Optional(Type.Number({ description: "Maximum top users (1-20, default 5)" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			const digest = pipeline.digest({
				...(typeof params?.since === "number" ? { since: params.since } : {}),
				...(typeof params?.limit === "number" ? { limit: params.limit } : {}),
				...(typeof params?.maxTopics === "number" ? { maxTopics: params.maxTopics } : {}),
				...(typeof params?.maxQuestions === "number" ? { maxQuestions: params.maxQuestions } : {}),
				...(typeof params?.maxHighlights === "number" ? { maxHighlights: params.maxHighlights } : {}),
				...(typeof params?.maxUsers === "number" ? { maxUsers: params.maxUsers } : {}),
			});
			const details = { ok: true, digest };
			return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
		},
	});

	pi.registerTool({
		name: NORMALIZE_TOOL,
		label: "Normalize Bilibili live event",
		description:
			"Parse and normalize one raw Bilibili live event JSON object (danmaku, super_chat, gift, member, room_status) with the same size limits and moderation hooks as the live feed, without enqueueing it. Read-only and offline.",
		approval: "read",
		parameters: Type.Object({
			event: Type.String({ description: "Raw event as a JSON object string" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const t = translateFrom(ctx);
			let parsed: unknown;
			try {
				parsed = JSON.parse(String(params?.event ?? ""));
			} catch {
				const details = {
					ok: false,
					code: "invalid-input",
					message: t("normalize.invalidJson", "Event is not valid JSON."),
				};
				return {
					content: [{ type: "text" as const, text: JSON.stringify(details) }],
					details,
				};
			}
			const result = pipeline.normalize(parsed);
			if (result.ok) {
				const details = {
					ok: true,
					event: result.event,
					moderation: result.moderation,
				};
				return {
					content: [{ type: "text" as const, text: JSON.stringify(details) }],
					details,
				};
			}
			const details = {
				ok: false,
				code: result.code,
				message:
					result.code === "blocked"
						? t("normalize.blocked", "Event blocked by moderation.")
						: result.message,
				...(result.reasons ? { reasons: result.reasons } : {}),
			};
			return {
				content: [{ type: "text" as const, text: JSON.stringify(details) }],
				details,
			};
		},
	});

	pi.registerTool({
		name: SEND_TOOL,
		label: "Bilibili live send",
		description:
			`Request an explicit Host-granted outbound Bilibili live reply or danmaku through the Host connector adapter. Denied unless the Host supplies the "${SEND_GRANT}" grant or the adapter's hasGrant callback returns true; tool arguments and prompt text can never grant permission.`,
		approval: "exec",
		parameters: Type.Object({
			mode: Type.String({ description: "Outbound mode: reply or danmaku" }),
			content: Type.String({ description: "Message text to send" }),
			replyTo: Type.Optional(Type.String({ description: "Optional event/message id to reply to" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const t = translateFrom(ctx);
			const outcome = await dispatchSendRequest(params, {
				adapter,
				hostGrants,
				roomId: pipeline.roomId,
				moderationHooks: outboundHooks,
				maxContentLength: outboundMaxLength,
			});
			const text = describeSendOutcome(outcome, t);
			return {
				content: [{ type: "text" as const, text }],
				details: outcome,
			};
		},
	});

	pi.registerCommand(COMMAND_NAME, {
		description: "Bilibili live status, event digest, normalization, and Host-granted send",
		handler: async (args: string, ctx) => {
			const t = translateFrom(ctx);
			const trimmed = String(args ?? "").trim();
			const match = trimmed.match(/^(\S+)(?:\s+([\s\S]*))?$/);
			const subcommand = (match?.[1] ?? "status").toLowerCase();
			const tail = (match?.[2] ?? "").trim();

			if (subcommand === "status") {
				const stats = pipeline.stats();
				const granted = await hasSendGrant(adapter, hostGrants);
				const line = t(
					"status.summary",
					"room={room} cursor={cursor} queued={queued}/{max} grant={grant}",
				)
					.replace("{room}", pipeline.roomId || "—")
					.replace("{cursor}", String(stats.cursor))
					.replace("{queued}", String(stats.size))
					.replace("{max}", String(stats.maxQueueSize))
					.replace("{grant}", granted ? t("value.yes", "yes") : t("value.no", "no"));
				ctx.ui.notify(line);
				return;
			}

			if (subcommand === "events") {
				const sinceArg = tail.length > 0 ? Number(tail.split(/\s+/)[0]) : undefined;
				const window = pipeline.eventsSince(
					sinceArg !== undefined && Number.isFinite(sinceArg) ? sinceArg : undefined,
					5,
				);
				if (window.events.length === 0) {
					ctx.ui.notify(t("events.empty", "No live events yet."));
					return;
				}
				for (const event of window.events) {
					const user = event.user.name ? `${event.user.name}: ` : "";
					ctx.ui.notify(`#${event.seq} [${event.kind}] ${user}${event.content}`);
				}
				return;
			}

			if (subcommand === "digest") {
				const sinceArg = tail.length > 0 ? Number(tail.split(/\s+/)[0]) : undefined;
				const digest = pipeline.digest({
					since: sinceArg !== undefined && Number.isFinite(sinceArg) ? sinceArg : undefined,
					limit: 50,
				});
				const counts = digest.counts;
				const line = t(
					"digest.summary",
					"digest={count} window={from}..{to} danmaku={danmaku} sc={sc} gift={gift} member={member} questions={questions} topics={topics}",
				)
					.replace("{count}", String(digest.window.count))
					.replace("{from}", String(digest.window.fromSeq ?? "—"))
					.replace("{to}", String(digest.window.toSeq))
					.replace("{danmaku}", String(counts.danmaku))
					.replace("{sc}", String(counts.super_chat))
					.replace("{gift}", String(counts.gift))
					.replace("{member}", String(counts.member))
					.replace("{questions}", String(digest.questions.length))
					.replace("{topics}", String(digest.topics.length));
				ctx.ui.notify(line);
				if (digest.topics.length > 0) {
					ctx.ui.notify(digest.topics.map(topic => `${topic.term}×${topic.count}`).join(" · "));
				}
				return;
			}

			if (subcommand === "normalize") {
				if (!tail) {
					ctx.ui.notify(
						t(
							"command.help",
							"Usage: /bilibili-live [status|events [since]|digest [since]|normalize <json>|send <reply|danmaku> <text>]",
						),
						"warning",
					);
					return;
				}
				let parsed: unknown;
				try {
					parsed = JSON.parse(tail);
				} catch {
					ctx.ui.notify(t("normalize.invalidJson", "Event is not valid JSON."), "warning");
					return;
				}
				const result = pipeline.normalize(parsed);
				if (!result.ok) {
					ctx.ui.notify(
						result.code === "blocked"
							? t("normalize.blocked", "Event blocked by moderation.")
							: result.message,
						"warning",
					);
					return;
				}
				ctx.ui.notify(t("normalize.ok", "Normalized {kind} event.").replace("{kind}", result.event.kind));
				return;
			}

			if (subcommand === "send") {
				const sendMatch = tail.match(/^(\S+)(?:\s+([\s\S]*))?$/);
				const mode = sendMatch?.[1] ?? "";
				const content = (sendMatch?.[2] ?? "").trim();
				const outcome = await dispatchSendRequest(
					{ mode, content },
					{
						adapter,
						hostGrants,
						roomId: pipeline.roomId,
						moderationHooks: outboundHooks,
						maxContentLength: outboundMaxLength,
					},
				);
				ctx.ui.notify(
					describeSendOutcome(outcome, t),
					outcome.ok ? "info" : "warning",
				);
				return;
			}

			ctx.ui.notify(
				`${t("command.unknown", "Unknown subcommand: {command}").replace("{command}", subcommand.slice(0, 32))}\n${t(
					"command.help",
					"Usage: /bilibili-live [status|events [since]|digest [since]|normalize <json>|send <reply|danmaku> <text>]",
				)}`,
				"warning",
			);
		},
	});

	return {
		pipeline,
		ingest(raw: unknown) {
			return pipeline.ingest(raw);
		},
		dispose() {
			if (unsubscribe) {
				unsubscribe();
				unsubscribe = undefined;
			}
		},
	};
}

export default function bilibiliLivePlugin(pi: ExtensionAPI): void {
	createBilibiliLivePlugin(pi);
}

export {
	DEFAULT_MAX_CONTENT_LENGTH,
	LiveEventPipeline,
	SEND_GRANT,
	createKeywordModerationHook,
	dispatchSendRequest,
	hasSendGrant,
	normalizeEvent,
	validateOutboundRequest,
} from "./core.ts";
export type {
	BilibiliConnectorAdapter,
	EventWindow,
	HostGrantSource,
	IngestResult,
	LiveEventKind,
	LiveEventPipelineOptions,
	ModerationHook,
	NormalizedEvent,
	OutboundRequest,
	PipelineStats,
	QueuedEvent,
	RateLimitPolicy,
	RoomStatus,
	SendOutcome,
} from "./core.ts";
