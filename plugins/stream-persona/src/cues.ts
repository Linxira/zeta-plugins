/** Whitelist validation and normalization for avatar/voice action cues. */
import { findForbiddenField } from "./policy.ts";
import { cleanInline, isPlainObject } from "./text.ts";
import {
	AVATAR_EXPRESSIONS,
	AVATAR_MOTIONS,
	CUE_KINDS,
	MAX_VOICE_TEXT_LENGTH,
	type ActionCue,
	type AvatarExpression,
	type AvatarMotion,
	type CueRejection,
} from "./types.ts";

export type CueValidation = { ok: true; cue: ActionCue } | { ok: false; rejection: CueRejection };

const AVATAR_CUE_FIELDS: Record<string, true> = { kind: true, expression: true, motion: true };
const VOICE_CUE_FIELDS: Record<string, true> = { kind: true, text: true };

function reject(code: string, message: string, field?: string): CueValidation {
	return {
		ok: false,
		rejection: field !== undefined ? { code, message, field } : { code, message },
	};
}

export function validateActionCue(raw: unknown): CueValidation {
	if (!isPlainObject(raw)) {
		return reject("invalid_cue", "Action cue must be an object.");
	}
	const forbidden = findForbiddenField(raw, "cue");
	if (forbidden) {
		return reject(
			"permission_denied",
			`Cue field "${forbidden.path}" is Host-controlled (${forbidden.category}) and not accepted.`,
			forbidden.path,
		);
	}
	const kindRaw = typeof raw.kind === "string" ? raw.kind.trim().toLowerCase() : "";
	if (!(CUE_KINDS as readonly string[]).includes(kindRaw)) {
		return reject("unknown_cue_kind", `Unknown cue kind "${kindRaw || "(empty)"}"; expected avatar or voice.`, "kind");
	}

	if (kindRaw === "avatar") {
		for (const key of Object.keys(raw)) {
			if (!Object.prototype.hasOwnProperty.call(AVATAR_CUE_FIELDS, key)) {
				return reject("unexpected_field", `Unexpected field "${key}" for avatar cue.`, key);
			}
		}
		if (raw.expression === undefined && raw.motion === undefined) {
			return reject("empty_avatar_cue", "Avatar cue requires an expression or a motion.");
		}
		let expression: AvatarExpression | undefined;
		if (raw.expression !== undefined) {
			if (typeof raw.expression !== "string") {
				return reject("invalid_expression", "Avatar expression must be a string.", "expression");
			}
			const normalized = raw.expression.trim().toLowerCase();
			if (!(AVATAR_EXPRESSIONS as readonly string[]).includes(normalized)) {
				return reject("unknown_expression", `Expression "${normalized.slice(0, 32)}" is not whitelisted.`, "expression");
			}
			expression = normalized as AvatarExpression;
		}
		let motion: AvatarMotion | undefined;
		if (raw.motion !== undefined) {
			if (typeof raw.motion !== "string") {
				return reject("invalid_motion", "Avatar motion must be a string.", "motion");
			}
			const normalized = raw.motion.trim().toLowerCase();
			if (!(AVATAR_MOTIONS as readonly string[]).includes(normalized)) {
				return reject("unknown_motion", `Motion "${normalized.slice(0, 32)}" is not whitelisted.`, "motion");
			}
			motion = normalized as AvatarMotion;
		}
		const cue: ActionCue = {
			kind: "avatar",
			...(expression !== undefined ? { expression } : {}),
			...(motion !== undefined ? { motion } : {}),
		};
		return { ok: true, cue };
	}

	for (const key of Object.keys(raw)) {
		if (!Object.prototype.hasOwnProperty.call(VOICE_CUE_FIELDS, key)) {
			return reject("unexpected_field", `Unexpected field "${key}" for voice cue.`, key);
		}
	}
	if (typeof raw.text !== "string") {
		return reject("invalid_voice_text", "Voice cue text must be a string.", "text");
	}
	const text = cleanInline(raw.text);
	if (!text) return reject("empty_voice_text", "Voice cue text is empty.", "text");
	if (text.length > MAX_VOICE_TEXT_LENGTH) {
		return reject(
			"voice_text_too_long",
			`Voice cue text exceeds ${MAX_VOICE_TEXT_LENGTH} characters.`,
			"text",
		);
	}
	return { ok: true, cue: { kind: "voice", text } };
}

export interface CueBatchResult {
	cues: ActionCue[];
	rejected: CueRejection[];
}

export function validateCues(rawCues: readonly unknown[]): CueBatchResult {
	const cues: ActionCue[] = [];
	const rejected: CueRejection[] = [];
	for (const raw of rawCues) {
		const result = validateActionCue(raw);
		if (result.ok) cues.push(result.cue);
		else rejected.push(result.rejection);
	}
	return { cues, rejected };
}
