import { VOICE_PERMISSIONS, type VoicePermission } from "./types.ts";

export interface HostGrantSpec {
	permission: VoicePermission;
	/** Absolute epoch milliseconds when the grant expires. */
	expiresAt?: number;
}

export type HostGrantMap = Partial<Record<VoicePermission, boolean | { expiresAt?: number }>>;

/**
 * Host-owned grant input. Grants are fail-closed: unknown permissions and
 * malformed entries are ignored rather than widening access.
 */
export type HostGrantInput = readonly (VoicePermission | HostGrantSpec)[] | HostGrantMap | null | undefined;

export interface PermissionStatus {
	granted: boolean;
	reason: "granted" | "not_granted" | "expired";
	expiresAt?: number;
}

export class VoicePermissionError extends Error {
	readonly code = "permission_denied";
	readonly missing: VoicePermission[];
	readonly statuses: Partial<Record<VoicePermission, PermissionStatus>>;

	constructor(missing: readonly VoicePermission[], statuses: Partial<Record<VoicePermission, PermissionStatus>> = {}) {
		const detail = missing.map(permission => `${permission} (${statuses[permission]?.reason ?? "not_granted"})`).join(", ");
		super(`Host grant required: ${detail}`);
		this.name = "VoicePermissionError";
		this.missing = [...missing];
		this.statuses = statuses;
	}
}

export function isVoicePermission(value: unknown): value is VoicePermission {
	return typeof value === "string" && (VOICE_PERMISSIONS as readonly string[]).includes(value);
}

interface ParsedGrant {
	expiresAt?: number;
}

function isFiniteExpiry(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function parseGrantInput(input: HostGrantInput): Map<VoicePermission, ParsedGrant> {
	const grants = new Map<VoicePermission, ParsedGrant>();
	if (input === null || input === undefined) return grants;

	if (Array.isArray(input)) {
		for (const entry of input) {
			if (isVoicePermission(entry)) {
				grants.set(entry, {});
				continue;
			}
			if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
				const record = entry as { permission?: unknown; expiresAt?: unknown };
				if (!isVoicePermission(record.permission)) continue;
				if (record.expiresAt !== undefined && !isFiniteExpiry(record.expiresAt)) continue;
				grants.set(record.permission, record.expiresAt !== undefined ? { expiresAt: record.expiresAt } : {});
			}
		}
		return grants;
	}

	if (typeof input === "object") {
		for (const permission of VOICE_PERMISSIONS) {
			if (!Object.prototype.hasOwnProperty.call(input, permission)) continue;
			const value = (input as HostGrantMap)[permission];
			if (value === true) {
				grants.set(permission, {});
				continue;
			}
			if (value === false || value === undefined || value === null) continue;
			if (typeof value === "object" && !Array.isArray(value)) {
				const record = value as { expiresAt?: unknown };
				if (record.expiresAt !== undefined && !isFiniteExpiry(record.expiresAt)) continue;
				grants.set(permission, record.expiresAt !== undefined ? { expiresAt: record.expiresAt } : {});
			}
		}
	}
	return grants;
}

export interface HostGrantGateOptions {
	now?: () => number;
}

/**
 * Explicit permission gate built from Host-owned grants. The plugin never
 * grants itself permissions; tools only read this gate.
 */
export class HostGrantGate {
	private readonly grants: Map<VoicePermission, ParsedGrant>;
	private readonly now: () => number;

	constructor(input?: HostGrantInput, options: HostGrantGateOptions = {}) {
		this.grants = parseGrantInput(input);
		this.now = options.now ?? (() => Date.now());
	}

	status(permission: VoicePermission, at?: number): PermissionStatus {
		const grant = this.grants.get(permission);
		if (!grant) return { granted: false, reason: "not_granted" };
		const now = at ?? this.now();
		if (grant.expiresAt !== undefined) {
			if (grant.expiresAt <= now) return { granted: false, reason: "expired", expiresAt: grant.expiresAt };
			return { granted: true, reason: "granted", expiresAt: grant.expiresAt };
		}
		return { granted: true, reason: "granted" };
	}

	isGranted(permission: VoicePermission, at?: number): boolean {
		return this.status(permission, at).granted;
	}

	missing(permissions: readonly VoicePermission[], at?: number): VoicePermission[] {
		const missing: VoicePermission[] = [];
		for (const permission of permissions) {
			if (!this.isGranted(permission, at)) missing.push(permission);
		}
		return missing;
	}

	require(permissions: readonly VoicePermission[], at?: number): void {
		const missing = this.missing(permissions, at);
		if (missing.length === 0) return;
		const statuses: Partial<Record<VoicePermission, PermissionStatus>> = {};
		for (const permission of missing) statuses[permission] = this.status(permission, at);
		throw new VoicePermissionError(missing, statuses);
	}

	snapshot(at?: number): Record<VoicePermission, PermissionStatus> {
		const result = {} as Record<VoicePermission, PermissionStatus>;
		for (const permission of VOICE_PERMISSIONS) result[permission] = this.status(permission, at);
		return result;
	}
}
