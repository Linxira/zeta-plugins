/**
 * Credential redaction for stored memory content and the strict validation of
 * single-line facts eligible for explicit persona promotion.
 *
 * Promotion never silently redacts or truncates: a candidate carrying secrets
 * or conversation-only details is rejected with a reason.
 */

const MAX_PERSONA_FACT_CHARS = 500;

const SECRET_REPLACEMENTS: ReadonlyArray<readonly [RegExp, string]> = [
	[/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "[REDACTED]"],
	[/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[REDACTED]"],
	[/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED]"],
	[/\bnpm_[A-Za-z0-9]{30,}\b/g, "[REDACTED]"],
	[/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED]"],
	[/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]"],
	[/\bAIza[A-Za-z0-9_-]{30,}\b/g, "[REDACTED]"],
	[/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, "Bearer [REDACTED]"],
	[
		/\b(?:password|passcode|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|private[_-]?key|credential)s?\s*[:=]\s*["']?[^\s"',;]+/gi,
		"[REDACTED]",
	],
	[/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED]"],
	[/\bdata:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{16,}/gi, "[REDACTED]"],
];

export function redactSecrets(input: string): string {
	let out = input;
	for (const [pattern, replacement] of SECRET_REPLACEMENTS) {
		out = out.replace(pattern, replacement);
	}
	return out;
}

export type PromotableFactValidation =
	| { readonly ok: true; readonly fact: string }
	| { readonly ok: false; readonly reason: "empty" | "too-long" | "conversation-only-details" | "secret" };

/**
 * Validate one candidate persona fact. Only a distilled single-line claim is
 * eligible; raw messages, attachments, identifiers, secrets and multi-line
 * dumps are rejected (never silently rewritten).
 */
export function validatePromotableFact(raw: unknown): PromotableFactValidation {
	if (typeof raw !== "string") return { ok: false, reason: "empty" };
	const fact = raw.trim();
	if (fact.length === 0) return { ok: false, reason: "empty" };
	if (fact.length > MAX_PERSONA_FACT_CHARS) return { ok: false, reason: "too-long" };
	if (/[\r\n]/.test(fact) || /[\u0000-\u001f\u007f]/.test(fact)) {
		return { ok: false, reason: "conversation-only-details" };
	}
	if (redactSecrets(fact) !== fact) return { ok: false, reason: "secret" };
	if (/\b(password|passcode|secret|api[_-]?key|access[_-]?token|private[_-]?key|credential)s?\b/i.test(fact)) {
		return { ok: false, reason: "secret" };
	}
	if (
		/<\/?attachment\b/i.test(fact) ||
		/\bdata:[a-z]+\/[a-z0-9.+-]+;base64,/i.test(fact) ||
		/[A-Za-z0-9+/]{80,}={0,2}/.test(fact) ||
		/^\s*(user|assistant|system|tool)\s*:/i.test(fact) ||
		/\b(messageId|senderId|chatId|threadId|attachmentId)\s*[:=]/i.test(fact)
	) {
		return { ok: false, reason: "conversation-only-details" };
	}
	return { ok: true, fact };
}
