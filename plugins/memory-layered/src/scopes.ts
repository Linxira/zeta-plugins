/**
 * Memory scope identifiers and read/write policy.
 *
 * Scope keys align with Zeta's IM memory contract:
 *   persona      im-persona:<instance>:<profile>
 *   conversation im-conversation:<instance>:<profile>:<conversation>[:thread:<thread>]
 *   dm           im-dm:<instance>:<profile>:<conversation>
 * Plugins also support explicit Team-safe and legacy single-namespace scopes:
 *   team         team:<teamId>
 *   namespace    <legacy namespace key, or "local" when absent>
 *
 * Keys are logical identifiers, not storage paths. Every segment is encoded
 * injectively so two distinct tuples can never share a scope key.
 */

export const SCOPE_KINDS = ["persona", "conversation", "dm", "team", "namespace"] as const;
export type MemoryScopeKind = (typeof SCOPE_KINDS)[number];

export interface MemoryScope {
	readonly kind: MemoryScopeKind;
	readonly key: string;
}

export type Audience = "group" | "dm" | "team" | "local";

export type EntranceKind = "group" | "dm" | "team";

const MAX_SCOPE_KEY_CHARS = 512;
const SAFE_BYTE = (byte: number): boolean =>
	(byte >= 48 && byte <= 57) ||
	(byte >= 65 && byte <= 90) ||
	(byte >= 97 && byte <= 122) ||
	byte === 46 || // .
	byte === 95 || // _
	byte === 45; // -

/**
 * Reversible, injective scope segment encoder. Bytes outside [A-Za-z0-9._-]
 * become `~HH` (uppercase hex); `~` itself is encoded. Empty and dot-only
 * values map to reserved forms so they never collide with real segments.
 */
export function scopeSegment(value: string): string {
	let out = "";
	for (const byte of new TextEncoder().encode(value)) {
		out += SAFE_BYTE(byte) ? String.fromCharCode(byte) : `~${byte.toString(16).padStart(2, "0").toUpperCase()}`;
	}
	if (out.length === 0) return "_";
	if (out === "." || out === "..") return `_${out}`;
	return out;
}

function requiredSegment(value: string, field: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new Error(`Memory scope requires a non-empty ${field}`);
	}
	return scopeSegment(value);
}

export function personaScope(instanceId: string, profileId: string): MemoryScope {
	return {
		kind: "persona",
		key: `im-persona:${requiredSegment(instanceId, "instanceId")}:${requiredSegment(profileId, "profileId")}`,
	};
}

export function conversationScope(
	instanceId: string,
	profileId: string,
	conversationId: string,
	threadId?: string,
): MemoryScope {
	const instance = requiredSegment(instanceId, "instanceId");
	const profile = requiredSegment(profileId, "profileId");
	const conversation = requiredSegment(conversationId, "conversationId");
	if (threadId === undefined) {
		return { kind: "conversation", key: `im-conversation:${instance}:${profile}:${conversation}` };
	}
	const thread = requiredSegment(threadId, "threadId");
	return { kind: "conversation", key: `im-conversation:${instance}:${profile}:${conversation}:thread:${thread}` };
}

export function dmScope(instanceId: string, profileId: string, conversationId: string): MemoryScope {
	return {
		kind: "dm",
		key: `im-dm:${requiredSegment(instanceId, "instanceId")}:${requiredSegment(profileId, "profileId")}:${requiredSegment(conversationId, "conversationId")}`,
	};
}

export function teamScope(teamId: string): MemoryScope {
	if (typeof teamId !== "string" || teamId.trim().length === 0) {
		throw new Error("Team scope requires a non-empty teamId");
	}
	const trimmed = teamId.trim();
	if (trimmed.length > 200 || /[\u0000-\u001f\u007f\s:]/.test(trimmed)) {
		throw new Error("Team scope id contains unsupported characters");
	}
	return { kind: "team", key: `team:${trimmed}` };
}

export function namespaceScope(namespace?: string): MemoryScope {
	const trimmed = typeof namespace === "string" ? namespace.trim() : "";
	const key = trimmed.length > 0 ? trimmed : "local";
	if (key.length > 200 || /[\u0000-\u001f\u007f]/.test(key)) {
		throw new Error("Legacy namespace key contains unsupported characters");
	}
	return { kind: "namespace", key };
}

const PERSONA_KEY_RE = /^im-persona:[^:\s]+:[^:\s]+$/;
const CONVERSATION_KEY_RE = /^im-conversation:[^:\s]+:[^:\s]+:[^:\s]+(?::thread:[^:\s]+)?$/;
const DM_KEY_RE = /^im-dm:[^:\s]+:[^:\s]+:[^:\s]+$/;
const TEAM_KEY_RE = /^team:[^:\s]+$/;

export function isValidScope(value: unknown): value is MemoryScope {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const candidate = value as { kind?: unknown; key?: unknown };
	if (typeof candidate.kind !== "string" || typeof candidate.key !== "string") return false;
	const { kind, key } = candidate;
	if (key.length === 0 || key.length > MAX_SCOPE_KEY_CHARS) return false;
	if (/[\u0000-\u001f\u007f]/.test(key)) return false;
	switch (kind) {
		case "persona":
			return PERSONA_KEY_RE.test(key);
		case "conversation":
			return CONVERSATION_KEY_RE.test(key);
		case "dm":
			return DM_KEY_RE.test(key);
		case "team":
			return TEAM_KEY_RE.test(key);
		case "namespace":
			return key.trim().length > 0;
		default:
			return false;
	}
}

export function assertValidScope(value: unknown): MemoryScope {
	if (!isValidScope(value)) {
		throw new Error("Invalid memory scope: expected a known kind with a well-formed key");
	}
	return { kind: value.kind, key: value.key };
}

export function scopeEquals(a: MemoryScope | undefined, b: MemoryScope | undefined): boolean {
	return a !== undefined && b !== undefined && a.kind === b.kind && a.key === b.key;
}

/** Stable internal identity for Map keys; never serialized. */
export function scopeId(scope: MemoryScope): string {
	return `${scope.kind}\u0000${scope.key}`;
}

export function isPrivateScope(scope: MemoryScope): boolean {
	return scope.kind === "dm";
}

/** Scopes that may be shared with a group or Team context without exposing a private DM. */
export function isTeamSafeScope(scope: MemoryScope): boolean {
	return scope.kind === "persona" || scope.kind === "conversation" || scope.kind === "team";
}

/**
 * Fail-closed validation of every read set. A group/Team turn may never read a
 * private DM (or another conversation); a DM may only read its persona plus one
 * private DM scope.
 */
export function assertSafeReadSet(audience: Audience, scopes: readonly MemoryScope[]): readonly MemoryScope[] {
	if (!Array.isArray(scopes)) {
		throw new Error("Memory read set must be an array of scopes");
	}
	const seen = new Set<string>();
	let dmCount = 0;
	let conversationCount = 0;
	let teamCount = 0;
	const validated: MemoryScope[] = [];
	for (const raw of scopes) {
		const scope = assertValidScope(raw);
		const id = scopeId(scope);
		if (seen.has(id)) {
			throw new Error(`Duplicate memory scope in read set: ${scope.key}`);
		}
		seen.add(id);
		switch (audience) {
			case "local":
				break;
			case "group":
				if (scope.kind === "dm" || scope.kind === "namespace" || scope.kind === "team") {
					throw new Error(`A group conversation may never read a private or non-shareable scope: ${scope.key}`);
				}
				break;
			case "team":
				if (scope.kind === "dm" || scope.kind === "namespace") {
					throw new Error(`A Team context may never read a private DM or local namespace scope: ${scope.key}`);
				}
				break;
			case "dm":
				if (scope.kind !== "persona" && scope.kind !== "dm") {
					throw new Error(`A DM conversation may only read its persona and private DM scope: ${scope.key}`);
				}
				break;
			default:
				throw new Error(`Unknown memory audience: ${String(audience)}`);
		}
		if (scope.kind === "dm") dmCount++;
		if (scope.kind === "conversation") conversationCount++;
		if (scope.kind === "team") teamCount++;
		validated.push(scope);
	}
	if (audience === "dm" && dmCount > 1) {
		throw new Error("A DM read set may include at most one private DM scope");
	}
	if ((audience === "group" || audience === "team") && (conversationCount > 1 || teamCount > 1)) {
		throw new Error("A group/Team read set may include at most one conversation and one Team scope");
	}
	return validated;
}

export interface ResolveScopeInput {
	readonly instanceId: string;
	readonly profileId: string;
	readonly conversationId: string;
	/** Defaults to "group": an unclassified entrance is never guessed to be a DM. */
	readonly kind?: EntranceKind;
	readonly threadId?: string;
	readonly teamId?: string;
}

export interface ResolvedScopeContext {
	readonly audience: EntranceKind;
	readonly persona: MemoryScope;
	/** The current conversation scope (private DM for kind "dm"). */
	readonly conversation: MemoryScope;
	readonly team?: MemoryScope;
	/** Ordered read set: persona first, then optional Team scope, then conversation. */
	readonly read: readonly MemoryScope[];
	readonly write: MemoryScope;
	/** Only an explicit, reviewed promotion may write this persona scope. */
	readonly promotion: MemoryScope;
	readonly teamSafe: readonly MemoryScope[];
}

export function resolveScopeContext(input: ResolveScopeInput): ResolvedScopeContext {
	const kind = input.kind ?? "group";
	if (kind !== "group" && kind !== "dm" && kind !== "team") {
		throw new Error(`Unsupported entrance kind: ${String(kind)}`);
	}
	if (kind === "dm" && input.threadId !== undefined) {
		throw new Error("A DM conversation cannot have a thread qualifier");
	}
	const persona = personaScope(input.instanceId, input.profileId);
	if (kind === "dm") {
		const conversation = dmScope(input.instanceId, input.profileId, input.conversationId);
		const read = assertSafeReadSet("dm", [persona, conversation]);
		return {
			audience: "dm",
			persona,
			conversation,
			read,
			write: conversation,
			promotion: persona,
			teamSafe: read.filter(isTeamSafeScope),
		};
	}
	const conversation = conversationScope(
		input.instanceId,
		input.profileId,
		input.conversationId,
		input.threadId,
	);
	if (kind === "team") {
		if (input.teamId === undefined) {
			throw new Error("Team scope context requires a teamId");
		}
		const team = teamScope(input.teamId);
		const read = assertSafeReadSet("team", [persona, team, conversation]);
		return {
			audience: "team",
			persona,
			conversation,
			team,
			read,
			write: conversation,
			promotion: persona,
			teamSafe: [...read],
		};
	}
	const read = assertSafeReadSet("group", [persona, conversation]);
	return {
		audience: "group",
		persona,
		conversation,
		read,
		write: conversation,
		promotion: persona,
		teamSafe: [...read],
	};
}

export interface HostScopeAccess {
	readonly audience: Audience;
	readonly read: readonly MemoryScope[];
	readonly write: MemoryScope;
	/** Present only when the host session carries a person/conversation scope contract. */
	readonly promotion?: MemoryScope;
	readonly source: "im" | "namespace";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mapZetaRef(raw: unknown, field: string): MemoryScope {
	if (!isPlainObject(raw)) throw new Error(`Host memory scope ${field} is malformed`);
	const { kind, key } = raw;
	if (typeof kind !== "string" || typeof key !== "string") {
		throw new Error(`Host memory scope ${field} needs string kind and key`);
	}
	let mapped: MemoryScope;
	if (kind === "persona") mapped = { kind: "persona", key };
	else if (kind === "conversation") mapped = { kind: "conversation", key };
	else if (kind === "private-dm") mapped = { kind: "dm", key };
	else throw new Error(`Unsupported host memory scope kind in ${field}: ${kind}`);
	if (!isValidScope(mapped)) {
		throw new Error(`Host memory scope ${field} has an invalid key for kind ${kind}`);
	}
	return mapped;
}

/**
 * Translate the host session's Zeta `ImMemoryScopes` contract into a validated
 * read/write access binding. Absent scopes fall back to the legacy namespace.
 */
export function resolveHostScopeAccess(rawScopes: unknown, legacyNamespace?: string): HostScopeAccess {
	if (rawScopes === undefined || rawScopes === null) {
		const scope = namespaceScope(legacyNamespace);
		return { audience: "local", read: [scope], write: scope, source: "namespace" };
	}
	if (!isPlainObject(rawScopes)) {
		throw new Error("Host memory scopes are malformed");
	}
	const persona = mapZetaRef(rawScopes.persona, "persona");
	const conversation = mapZetaRef(rawScopes.conversation, "conversation");
	if (persona.kind !== "persona") throw new Error("Host memory persona scope has the wrong kind");
	if (conversation.kind !== "conversation" && conversation.kind !== "dm") {
		throw new Error("Host memory conversation scope must be a conversation or private DM");
	}
	const rawRead = rawScopes.read === undefined ? [rawScopes.persona, rawScopes.conversation] : rawScopes.read;
	if (!Array.isArray(rawRead) || rawRead.length !== 2) {
		throw new Error("Host memory read set must contain exactly persona then conversation");
	}
	const read = rawRead.map((entry, index) => mapZetaRef(entry, `read[${index}]`));
	const audience: Audience = conversation.kind === "dm" ? "dm" : "group";
	assertSafeReadSet(audience, read);
	if (!scopeEquals(read[0], persona) || !scopeEquals(read[1], conversation)) {
		throw new Error("Host memory read set must be [persona, conversation] in that order");
	}
	const write = rawScopes.write === undefined ? conversation : mapZetaRef(rawScopes.write, "write");
	if (!scopeEquals(write, conversation)) {
		throw new Error("Host memory write scope must be the current conversation scope");
	}
	return { audience, read, write, promotion: persona, source: "im" };
}
