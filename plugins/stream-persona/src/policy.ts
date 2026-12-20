/** Host-only capability boundaries and forbidden-field detection. */
import { isPlainObject } from "./text.ts";

export type ForbiddenCategory =
	| "account_credentials"
	| "stream_keys"
	| "monetization"
	| "platform_publishing"
	| "host_control";

export interface BlockedCapability {
	id: "monetization" | "stream_keys" | "account_credentials" | "platform_publishing";
	reasonKey: string;
	fallback: string;
}

export const BLOCKED_CAPABILITIES: readonly BlockedCapability[] = [
	{
		id: "monetization",
		reasonKey: "blocked.monetization",
		fallback:
			"Payments, pricing, subscriptions, payouts and revenue promises are Host-controlled and never handled by this plugin.",
	},
	{
		id: "stream_keys",
		reasonKey: "blocked.stream_keys",
		fallback: "Stream keys are Host-controlled and are never accepted, stored, or transmitted by this plugin.",
	},
	{
		id: "account_credentials",
		reasonKey: "blocked.account_credentials",
		fallback:
			"Account credentials such as cookies, tokens, and passwords are Host-controlled and never accepted by this plugin.",
	},
	{
		id: "platform_publishing",
		reasonKey: "blocked.platform_publishing",
		fallback:
			"Starting, stopping, or publishing a stream to a platform is a Host-only action; this plugin cannot publish or change platform state.",
	},
];

const FORBIDDEN_FIELDS: Record<string, ForbiddenCategory> = {
	// stream keys / ingest endpoints
	key: "stream_keys",
	streamkey: "stream_keys",
	streamkeys: "stream_keys",
	roomkey: "stream_keys",
	rtmp: "stream_keys",
	rtmpurl: "stream_keys",
	streamurl: "stream_keys",
	ingest: "stream_keys",
	ingesturl: "stream_keys",
	// account credentials
	secret: "account_credentials",
	secretkey: "account_credentials",
	clientsecret: "account_credentials",
	privatekey: "account_credentials",
	signingkey: "account_credentials",
	accesskey: "account_credentials",
	authkey: "account_credentials",
	token: "account_credentials",
	accesstoken: "account_credentials",
	authtoken: "account_credentials",
	refreshtoken: "account_credentials",
	apitoken: "account_credentials",
	sessiontoken: "account_credentials",
	apikey: "account_credentials",
	password: "account_credentials",
	passwd: "account_credentials",
	cookie: "account_credentials",
	cookies: "account_credentials",
	sessdata: "account_credentials",
	bilijct: "account_credentials",
	buvid3: "account_credentials",
	credential: "account_credentials",
	credentials: "account_credentials",
	authorization: "account_credentials",
	auth: "account_credentials",
	login: "account_credentials",
	account: "account_credentials",
	accountid: "account_credentials",
	// monetization
	payment: "monetization",
	payments: "monetization",
	pay: "monetization",
	price: "monetization",
	pricing: "monetization",
	revenue: "monetization",
	monetization: "monetization",
	monetize: "monetization",
	donation: "monetization",
	donations: "monetization",
	payout: "monetization",
	payouts: "monetization",
	subscription: "monetization",
	subscriptions: "monetization",
	subscribe: "monetization",
	// platform publishing
	publish: "platform_publishing",
	publishing: "platform_publishing",
	publishurl: "platform_publishing",
	platformpublish: "platform_publishing",
	broadcast: "platform_publishing",
	startbroadcast: "platform_publishing",
	// host authority / prompt-based escalation attempts
	grant: "host_control",
	grants: "host_control",
	approved: "host_control",
	approve: "host_control",
	permission: "host_control",
	permissions: "host_control",
	force: "host_control",
	prompt: "host_control",
	systemprompt: "host_control",
	safemodebypass: "host_control",
};

const FORBIDDEN_SUFFIXES: ReadonlyArray<[string, ForbiddenCategory]> = [
	["streamkey", "stream_keys"],
	["rtmpurl", "stream_keys"],
	["password", "account_credentials"],
	["passwd", "account_credentials"],
	["secret", "account_credentials"],
	["cookie", "account_credentials"],
	["credential", "account_credentials"],
];

function normalizeFieldName(name: string): string {
	return name.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
}

function classifyFieldName(name: string): ForbiddenCategory | null {
	const normalized = normalizeFieldName(name);
	if (!normalized) return null;
	const exact = Object.prototype.hasOwnProperty.call(FORBIDDEN_FIELDS, normalized)
		? FORBIDDEN_FIELDS[normalized]
		: undefined;
	if (exact) return exact;
	for (const [suffix, category] of FORBIDDEN_SUFFIXES) {
		if (normalized.endsWith(suffix) && normalized.length > suffix.length) return category;
	}
	return null;
}

export interface ForbiddenFieldHit {
	category: ForbiddenCategory;
	path: string;
}

const MAX_SCAN_DEPTH = 8;

/**
 * Recursively inspect object keys (never values) for Host-controlled
 * credential, stream-key, payment, publishing, or authority fields. The
 * returned path never contains the field value, so secrets are not echoed.
 */
export function findForbiddenField(value: unknown, path = "params", depth = 0): ForbiddenFieldHit | null {
	if (depth > MAX_SCAN_DEPTH) return null;
	if (Array.isArray(value)) {
		for (let index = 0; index < value.length; index += 1) {
			const hit = findForbiddenField(value[index], `${path}[${index}]`, depth + 1);
			if (hit) return hit;
		}
		return null;
	}
	if (!isPlainObject(value)) return null;
	for (const [key, entry] of Object.entries(value)) {
		const category = classifyFieldName(key);
		if (category) return { category, path: `${path}.${key}` };
		const hit = findForbiddenField(entry, `${path}.${key}`, depth + 1);
		if (hit) return hit;
	}
	return null;
}

export function isSecretShapedMetaKey(key: string): boolean {
	const category = classifyFieldName(key);
	return category === "account_credentials" || category === "stream_keys";
}
