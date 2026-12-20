/** Deterministic, original audience reaction rules for the stream director. */
import { cleanInline, truncate } from "./text.ts";
import type { ActionCue, AudienceEvent, PersonaProfile } from "./types.ts";

export interface RuleBuildResult {
	cues: ActionCue[];
	outboundText?: string;
}

export interface ReactionRule {
	id: string;
	cooldownMs: number;
	match(event: AudienceEvent, persona: PersonaProfile): boolean;
	build(event: AudienceEvent, persona: PersonaProfile): RuleBuildResult;
}

function viewerName(event: AudienceEvent): string {
	const name = truncate(cleanInline(event.user.name || event.user.id), 24);
	return name || "friend";
}

const GREETING_PATTERN = /\b(?:hi|hello|hey|hiya|good\s+(?:morning|afternoon|evening))\b|你好|大家好|晚上好|早安|嗨/i;
const QUESTION_PATTERN = /[?？]/;

/**
 * Order matters: first matching rule wins. Rules never mention prices, revenue,
 * credentials, or external commands, and their cues stay inside the whitelist.
 */
export const DEFAULT_RULES: readonly ReactionRule[] = [
	{
		id: "super_chat",
		cooldownMs: 10_000,
		match: event => event.kind === "super_chat",
		build: event => {
			const name = viewerName(event);
			const text = `Thank you for the super chat, ${name}!`;
			return {
				cues: [
					{ kind: "avatar", expression: "happy", motion: "wave" },
					{ kind: "voice", text },
				],
				outboundText: text,
			};
		},
	},
	{
		id: "gift",
		cooldownMs: 5_000,
		match: event => event.kind === "gift",
		build: event => {
			const name = viewerName(event);
			const text = `Thank you for the gift, ${name}!`;
			return {
				cues: [
					{ kind: "avatar", expression: "happy", motion: "bounce" },
					{ kind: "voice", text },
				],
				outboundText: text,
			};
		},
	},
	{
		id: "member",
		cooldownMs: 5_000,
		match: event => event.kind === "member",
		build: event => {
			const name = viewerName(event);
			const text = `Welcome in, ${name}!`;
			return {
				cues: [
					{ kind: "avatar", expression: "happy", motion: "wave" },
					{ kind: "voice", text },
				],
				outboundText: text,
			};
		},
	},
	{
		id: "question",
		cooldownMs: 20_000,
		match: event => event.kind === "danmaku" && QUESTION_PATTERN.test(event.content),
		build: event => {
			const name = viewerName(event);
			return {
				cues: [
					{ kind: "avatar", expression: "thinking", motion: "nod" },
					{ kind: "voice", text: `Good question, ${name}. Let's think it through together.` },
				],
			};
		},
	},
	{
		id: "greeting",
		cooldownMs: 8_000,
		match: event => event.kind === "danmaku" && GREETING_PATTERN.test(event.content),
		build: event => {
			const name = viewerName(event);
			const text = `Hi ${name}!`;
			return {
				cues: [
					{ kind: "avatar", expression: "happy", motion: "wave" },
					{ kind: "voice", text },
				],
				outboundText: text,
			};
		},
	},
	{
		id: "chat",
		cooldownMs: 4_000,
		match: event => event.kind === "danmaku",
		build: () => ({
			cues: [{ kind: "avatar", expression: "neutral", motion: "nod" }],
		}),
	},
];
