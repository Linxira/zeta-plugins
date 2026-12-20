import { describe, expect, test } from "bun:test";
import {
	HostGrantGate,
	isVoicePermission,
	VoicePermissionError,
	type HostGrantInput,
} from "../src/permissions.ts";

describe("HostGrantGate", () => {
	test("denies every permission by default", () => {
		const gate = new HostGrantGate();
		expect(gate.snapshot()).toEqual({
			microphone: { granted: false, reason: "not_granted" },
			"audio-device": { granted: false, reason: "not_granted" },
			"external-send": { granted: false, reason: "not_granted" },
		});
		expect(gate.isGranted("microphone")).toBe(false);
		expect(gate.missing(["microphone", "external-send"])).toEqual(["microphone", "external-send"]);
	});

	test("accepts array grants (strings and timed specs)", () => {
		const gate = new HostGrantGate(
			["microphone", { permission: "audio-device", expiresAt: 5000 }],
			{ now: () => 1000 },
		);
		expect(gate.status("microphone")).toEqual({ granted: true, reason: "granted" });
		expect(gate.status("audio-device")).toEqual({
			granted: true,
			reason: "granted",
			expiresAt: 5000,
		});
		expect(gate.status("external-send")).toEqual({ granted: false, reason: "not_granted" });
	});

	test("accepts map grants with booleans and expiry objects", () => {
		const gate = new HostGrantGate(
			{
				microphone: true,
				"audio-device": false,
				"external-send": { expiresAt: 4000 },
			},
			{ now: () => 1000 },
		);
		expect(gate.isGranted("microphone")).toBe(true);
		expect(gate.isGranted("audio-device")).toBe(false);
		expect(gate.isGranted("external-send")).toBe(true);
	});

	test("ignores unknown permissions and malformed entries (fail closed)", () => {
		const input = [
			"microphone",
			"screen",
			42,
			{ permission: "audio-device", expiresAt: "soon" },
			{ permission: "external-send" },
		] as unknown as HostGrantInput;
		const gate = new HostGrantGate(input);
		expect(gate.isGranted("microphone")).toBe(true);
		expect(gate.isGranted("audio-device")).toBe(false);
		expect(gate.isGranted("external-send")).toBe(true);

		const malformedMap = {
			microphone: "yes",
			"audio-device": 1,
			"external-send": { expiresAt: Number.POSITIVE_INFINITY },
		} as unknown as HostGrantInput;
		const mapGate = new HostGrantGate(malformedMap);
		expect(mapGate.snapshot()).toEqual({
			microphone: { granted: false, reason: "not_granted" },
			"audio-device": { granted: false, reason: "not_granted" },
			"external-send": { granted: false, reason: "not_granted" },
		});
	});

	test("expires grants against the injected clock and explicit timestamps", () => {
		let now = 1000;
		const gate = new HostGrantGate([{ permission: "microphone", expiresAt: 2000 }], { now: () => now });
		expect(gate.isGranted("microphone")).toBe(true);
		now = 1999;
		expect(gate.isGranted("microphone")).toBe(true);
		now = 2000;
		expect(gate.status("microphone")).toEqual({
			granted: false,
			reason: "expired",
			expiresAt: 2000,
		});
		expect(gate.isGranted("microphone", 1500)).toBe(true);
		expect(gate.isGranted("microphone", 2500)).toBe(false);
	});

	test("require throws VoicePermissionError with missing permissions and statuses", () => {
		const gate = new HostGrantGate([{ permission: "microphone", expiresAt: 100 }], { now: () => 1000 });
		expect(() => gate.require(["microphone", "audio-device"])).toThrow(VoicePermissionError);
		try {
			gate.require(["microphone", "audio-device"]);
		} catch (error) {
			expect(error).toBeInstanceOf(VoicePermissionError);
			const permissionError = error as VoicePermissionError;
			expect(permissionError.code).toBe("permission_denied");
			expect(permissionError.missing).toEqual(["microphone", "audio-device"]);
			expect(permissionError.statuses.microphone?.reason).toBe("expired");
			expect(permissionError.statuses["audio-device"]?.reason).toBe("not_granted");
		}
		const granted = new HostGrantGate(["microphone"]);
		expect(() => granted.require(["microphone"])).not.toThrow();
	});

	test("validates permission names", () => {
		expect(isVoicePermission("microphone")).toBe(true);
		expect(isVoicePermission("audio-device")).toBe(true);
		expect(isVoicePermission("external-send")).toBe(true);
		expect(isVoicePermission("screen")).toBe(false);
		expect(isVoicePermission(1)).toBe(false);
	});
});
