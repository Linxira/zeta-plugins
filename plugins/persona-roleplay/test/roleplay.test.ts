import { describe, expect, test } from "bun:test";
import {
	CADENCE_WINDOWS_MS,
	DRIFT_LEVELS,
	MAX_BATCH_CHARS,
	MAX_BATCH_MESSAGES,
	MAX_DEDUPE_ENTRIES,
	MAX_MESSAGE_CHARS,
	MOOD_HALF_LIFE_MS,
	createRoleplayEngine,
	plannerAllowance,
	quoteProbability,
	speakProbability,
	toneHintsForDrift,
	type Cadence,
	type PersonaRoleplayConfig,
	type RoleplayEngine,
} from "../src/roleplay.ts";

interface Harness {
	engine: RoleplayEngine;
	setNow(value: number): void;
	advance(ms: number): void;
}

function makeHarness(
	options: {
		frequency?: number;
		cadence?: Cadence;
		config?: Partial<PersonaRoleplayConfig>;
		rng?: () => number;
	} = {},
): Harness {
	let clock = 0;
	const engine = createRoleplayEngine({
		config: {
			frequency: options.frequency ?? 1,
			cadence: options.cadence ?? "natural",
			...options.config,
		},
		now: () => clock,
		rng: options.rng ?? (() => 0),
	});
	return {
		engine,
		setNow(value) {
			clock = value;
		},
		advance(ms) {
			clock += ms;
		},
	};
}

function sequence(values: number[], fallback = 0): () => number {
	let index = 0;
	return () => values[index++] ?? fallback;
}

describe("probability gate and cadence", () => {
	test("speak probability is the squared clamped frequency", () => {
		expect(speakProbability(0.5)).toBe(0.25);
		expect(speakProbability(0)).toBe(0);
		expect(speakProbability(1)).toBe(1);
		expect(speakProbability(4)).toBe(1);
		expect(speakProbability(-3)).toBe(0);
		expect(speakProbability(Number.NaN)).toBe(0);
	});

	test("a failed probability gate becomes a silent decision", () => {
		const harness = makeHarness({ frequency: 0.5, rng: () => 0.3 });
		harness.engine.ingest({ id: "m1", text: "hello" });
		harness.setNow(CADENCE_WINDOWS_MS.natural);
		const decision = harness.engine.decide({ trigger: "messages" });
		expect(decision.valid).toBe(true);
		expect(decision.action).toBe("silent");
		expect(decision.reason).toBe("probability_gate");
		expect(decision.probability).toBe(0.25);
		expect(decision.debtAfter).toBe(0);
		expect(decision.priority).toBeLessThan(20);
	});

	test("a passing gate speaks within allowance", () => {
		const harness = makeHarness({ frequency: 0.5, rng: () => 0.2 });
		harness.engine.ingest({ id: "m1", text: "hello" });
		harness.setNow(CADENCE_WINDOWS_MS.natural);
		const decision = harness.engine.decide();
		expect(decision.action).toBe("speak");
		expect(decision.reason).toBe("speak");
		expect(decision.roundsUsed).toBe(1);
		expect(decision.probability).toBe(0.25);
		expect(decision.memoryQuery).toBe("hello");
	});

	test("cadence debounce windows are ordered and delay until expiry", () => {
		expect(CADENCE_WINDOWS_MS.fast).toBeLessThan(CADENCE_WINDOWS_MS.natural);
		expect(CADENCE_WINDOWS_MS.natural).toBeLessThan(CADENCE_WINDOWS_MS.steady);

		const harness = makeHarness({ frequency: 1, cadence: "natural" });
		harness.engine.ingest({ id: "m1", text: "hello" });
		const atZero = harness.engine.decide();
		expect(atZero.action).toBe("wait");
		expect(atZero.reason).toBe("debounce");
		expect(atZero.delayMs).toBe(CADENCE_WINDOWS_MS.natural);

		harness.advance(600);
		const partway = harness.engine.decide();
		expect(partway.action).toBe("wait");
		expect(partway.delayMs).toBe(CADENCE_WINDOWS_MS.natural - 600);

		harness.advance(600);
		const ready = harness.engine.decide({ trigger: "timed_wait" });
		expect(ready.action).toBe("speak");
	});

	test("timed wait before debounce expiry waits again", () => {
		const harness = makeHarness({ frequency: 1, cadence: "fast" });
		harness.engine.ingest({ id: "m1", text: "hello" });
		harness.advance(100);
		const decision = harness.engine.decide({ trigger: "timed_wait" });
		expect(decision.action).toBe("wait");
		expect(decision.reason).toBe("timed_wait");
		expect(decision.delayMs).toBe(CADENCE_WINDOWS_MS.fast - 100);
	});
});

describe("mentions and planner debt", () => {
	test("mention bypasses debounce, probability gate and debt", () => {
		const harness = makeHarness({ frequency: 0, cadence: "steady", rng: () => 0.99 });
		harness.engine.ingest({ id: "m1", text: "hi", mentionsBot: true });
		const decision = harness.engine.decide();
		expect(decision.action).toBe("speak");
		expect(decision.reason).toBe("mention");
		expect(decision.probability).toBe(1);
		expect(decision.delayMs).toBe(0);
		expect(decision.priority).toBe(100);
		expect(decision.roundsUsed).toBe(0);
	});

	test("reply-to-bot and configured textual mention also bypass", () => {
		const reply = makeHarness({ frequency: 0, config: { botName: "nami" } });
		reply.engine.ingest({ id: "r1", text: "hello", replyToBot: true });
		expect(reply.engine.decide().reason).toBe("mention");

		const textual = makeHarness({ frequency: 0, config: { botName: "nami" } });
		textual.engine.ingest({ id: "t1", text: "hey @NaMi look" });
		expect(textual.engine.decide().reason).toBe("mention");

		const other = makeHarness({ frequency: 0, config: { botName: "nami" } });
		other.engine.ingest({ id: "o1", text: "hey @zeta look" });
		expect(other.engine.decide().reason).toBe("debounce");
	});

	test("allowance is ceil(16f) with the low/high caps", () => {
		expect(plannerAllowance(0)).toBe(0);
		expect(plannerAllowance(0.1)).toBe(2);
		expect(plannerAllowance(0.49)).toBe(8);
		expect(plannerAllowance(0.5)).toBe(8);
		expect(plannerAllowance(0.75)).toBe(12);
		expect(plannerAllowance(1)).toBe(16);
	});

	test("extra rounds create debt, non-mentions repay it, mentions ignore it", () => {
		const harness = makeHarness({ frequency: 0.1, rng: () => 0 });
		const decisionAt = (id: string, extra: Record<string, unknown> = {}) => {
			harness.engine.ingest({ id, text: "hello", ...extra });
			harness.advance(CADENCE_WINDOWS_MS.natural);
			return harness.engine.decide();
		};

		const first = decisionAt("m1");
		expect(first.action).toBe("speak");
		expect(first.allowance).toBe(2);
		expect(first.roundsUsed).toBe(1);

		const second = decisionAt("m2");
		expect(second.action).toBe("speak");
		expect(second.roundsUsed).toBe(2);

		const third = decisionAt("m3");
		expect(third.action).toBe("silent");
		expect(third.reason).toBe("allowance_exhausted");
		expect(third.debtBefore).toBe(0);
		expect(third.debtAfter).toBe(1);
		expect(third.roundsUsed).toBe(2);

		const mention = decisionAt("m4", { mentionsBot: true });
		expect(mention.action).toBe("speak");
		expect(mention.reason).toBe("mention");
		expect(mention.debtBefore).toBe(1);
		expect(mention.debtAfter).toBe(1);
		expect(mention.roundsUsed).toBe(2);

		const repayment = decisionAt("m5");
		expect(repayment.action).toBe("silent");
		expect(repayment.reason).toBe("debt_repayment");
		expect(repayment.debtBefore).toBe(1);
		expect(repayment.debtAfter).toBe(0);
		expect(repayment.roundsUsed).toBe(2);
	});
});

describe("silent check", () => {
	test("predicts the next arrival and waits until the predicted time", () => {
		const harness = makeHarness({ frequency: 0.5, rng: () => 0.9 });
		harness.engine.ingest({ id: "m1", text: "one" });
		harness.setNow(1000);
		harness.engine.ingest({ id: "m2", text: "two" });
		harness.setNow(1100);
		const decision = harness.engine.decide({ trigger: "silent_check" });
		expect(decision.action).toBe("wait");
		expect(decision.reason).toBe("silent_check_wait");
		expect(decision.delayMs).toBe(1100);
		expect(decision.batch.count).toBe(2);
	});

	test("samples once after the predicted time and schedules the next check", () => {
		let draws = 0;
		const harness = makeHarness({
			frequency: 0.5,
			rng: () => {
				draws += 1;
				return 0.9;
			},
		});
		harness.engine.ingest({ id: "m1", text: "one" });
		harness.setNow(1000);
		harness.engine.ingest({ id: "m2", text: "two" });
		harness.setNow(1100);
		harness.engine.decide({ trigger: "silent_check" });
		expect(draws).toBe(0);

		harness.setNow(2200);
		const sampled = harness.engine.decide({ trigger: "silent_check" });
		expect(sampled.action).toBe("silent");
		expect(sampled.reason).toBe("silent_check_no_speech");
		expect(sampled.batch.count).toBe(2);
		expect(draws).toBe(1);

		harness.setNow(2250);
		const waiting = harness.engine.decide({ trigger: "silent_check" });
		expect(waiting.action).toBe("wait");
		expect(waiting.delayMs).toBe(950);
		expect(draws).toBe(1);
	});

	test("a passing silent-check sample can speak or initiate", () => {
		const responding = makeHarness({ frequency: 1, rng: () => 0 });
		responding.engine.ingest({ id: "m1", text: "one" });
		responding.setNow(1000);
		responding.engine.ingest({ id: "m2", text: "two" });
		responding.setNow(2200);
		const response = responding.engine.decide({ trigger: "silent_check" });
		expect(response.action).toBe("speak");
		expect(response.reason).toBe("silent_check");
		expect(response.probability).toBe(1);

		const initiative = makeHarness({ frequency: 1, rng: () => 0 });
		const early = initiative.engine.decide({ trigger: "silent_check" });
		expect(early.action).toBe("wait");
		expect(early.delayMs).toBe(CADENCE_WINDOWS_MS.natural * 2);
		initiative.setNow(CADENCE_WINDOWS_MS.natural * 2);
		const spoken = initiative.engine.decide({ trigger: "silent_check" });
		expect(spoken.action).toBe("speak");
		expect(spoken.reason).toBe("silent_check_initiative");
		expect(spoken.batch.count).toBe(0);
		expect(spoken.memoryQuery).toBeUndefined();
	});
});

describe("quote likelihood", () => {
	test("base frequencies and factors are bounded", () => {
		expect(quoteProbability("never")).toBe(0);
		expect(quoteProbability("occasionally")).toBe(0.15);
		expect(quoteProbability("often")).toBe(0.35);
		expect(quoteProbability({ frequency: "occasionally", distance: 0, burst: 1, length: 0 })).toBe(0.15);
		const distant = quoteProbability({ frequency: "occasionally", distance: 4 });
		expect(distant).toBeLessThan(0.15);
		const boosted = quoteProbability({ frequency: "often", burst: 9, length: 1200 });
		expect(boosted).toBeGreaterThan(0.35);
		expect(quoteProbability("often", { distance: -10, burst: 999, length: 999_999 })).toBeLessThanOrEqual(1);
		expect(quoteProbability("occasionally", { distance: 100 })).toBeGreaterThanOrEqual(0);
		expect(quoteProbability({ frequency: "sometimes" } as never)).toBe(0);
		expect(quoteProbability(null as never)).toBe(0);
	});

	test("engine quote decision carries probability and target", () => {
		const harness = makeHarness({ frequency: 1, config: { quoteFrequency: "often" }, rng: () => 0 });
		harness.engine.ingest({ id: "q1", text: "hello", userName: "Alice" });
		harness.advance(CADENCE_WINDOWS_MS.natural);
		const decision = harness.engine.decide();
		expect(decision.action).toBe("speak");
		expect(decision.quote.quote).toBe(true);
		expect(decision.quote.probability).toBeGreaterThan(0);
		expect(decision.quote.targetMessageId).toBe("q1");
		expect(decision.memoryQuery).toBe("Alice: hello");
	});

	test("quote can be absent or disabled", () => {
		const unlikely = makeHarness({ frequency: 1, config: { quoteFrequency: "often" }, rng: () => 0.999 });
		unlikely.engine.ingest({ id: "q2", text: "hello" });
		unlikely.advance(CADENCE_WINDOWS_MS.natural);
		const missed = unlikely.engine.decide();
		expect(missed.action).toBe("speak");
		expect(missed.quote.quote).toBe(false);
		expect(missed.quote.targetMessageId).toBeUndefined();

		const never = makeHarness({ frequency: 1, config: { quoteFrequency: "never" }, rng: () => 0 });
		never.engine.ingest({ id: "q3", text: "hello" });
		never.advance(CADENCE_WINDOWS_MS.natural);
		const disabled = never.engine.decide();
		expect(disabled.quote.quote).toBe(false);
		expect(disabled.quote.probability).toBe(0);
	});
});

describe("drift, segments and mood", () => {
	test("drift levels map to tone hints only", () => {
		for (const level of DRIFT_LEVELS) {
			const harness = makeHarness({ frequency: 1, config: { driftLevel: level } });
			harness.engine.ingest({ id: `d-${level}`, text: "hello" });
			harness.advance(CADENCE_WINDOWS_MS.natural);
			const decision = harness.engine.decide();
			expect(decision.action).toBe("speak");
			expect(decision.style.driftLevel).toBe(level);
			expect(decision.style.toneHints).toEqual(toneHintsForDrift(level));
		}
		expect(toneHintsForDrift("off")).toEqual([]);
		for (const level of DRIFT_LEVELS) {
			for (const hint of toneHintsForDrift(level)) {
				expect(hint).not.toContain(" ");
				expect(hint.toLowerCase()).not.toContain("prompt");
			}
		}
	});

	test("multi-message probability stays within the configured maximum", () => {
		const two = makeHarness({ frequency: 1, rng: () => 0 });
		two.engine.ingest({ id: "s1", text: "hello" });
		two.advance(CADENCE_WINDOWS_MS.natural);
		expect(two.engine.decide().style.segments).toBe(2);

		const maximum = makeHarness({
			frequency: 1,
			config: { maxSegments: 4 },
			rng: sequence([0, 0, 0, 0.99]),
		});
		maximum.engine.ingest({ id: "s2", text: "hello" });
		maximum.advance(CADENCE_WINDOWS_MS.natural);
		expect(maximum.engine.decide().style.segments).toBe(4);

		const single = makeHarness({ frequency: 1, rng: () => 0.999 });
		single.engine.ingest({ id: "s3", text: "hello" });
		single.advance(CADENCE_WINDOWS_MS.natural);
		const one = single.engine.decide();
		expect(one.style.segments).toBe(1);
		expect(one.style.segments).toBeGreaterThanOrEqual(1);
		expect(one.style.segments).toBeLessThanOrEqual(3);
	});

	test("mood decays with a 30-minute half-life and clamps deltas", () => {
		const harness = makeHarness({ frequency: 1 });
		const initial = harness.engine.updateMood({ valence: 0.8, energy: -0.4, affinity: 0.5 });
		expect(initial.valence).toBeCloseTo(0.8, 6);
		expect(initial.energy).toBeCloseTo(-0.4, 6);

		harness.advance(MOOD_HALF_LIFE_MS);
		const decayed = harness.engine.getState().mood;
		expect(decayed.valence).toBeCloseTo(0.4, 6);
		expect(decayed.energy).toBeCloseTo(-0.2, 6);
		expect(decayed.affinity).toBeCloseTo(0.25, 6);

		const clamped = harness.engine.updateMood({ valence: 5, energy: -5, affinity: 0 });
		expect(clamped.valence).toBe(1);
		expect(clamped.energy).toBe(-1);
		expect(clamped.affinity).toBeCloseTo(0.25, 6);
		expect(() => harness.engine.updateMood("nope")).not.toThrow();
	});

	test("decision mood is a snapshot that cannot mutate engine state", () => {
		const harness = makeHarness({ frequency: 1 });
		harness.engine.ingest({ id: "m1", text: "hello" });
		harness.advance(CADENCE_WINDOWS_MS.natural);
		harness.engine.updateMood({ valence: 0.5 });
		const decision = harness.engine.decide();
		expect(decision.mood.valence).toBeCloseTo(0.5, 6);
		decision.mood.valence = -1;
		expect(harness.engine.getState().mood.valence).toBeCloseTo(0.5, 6);
	});
});

describe("batch bounds, dedupe and malformed input", () => {
	test("caps batches at 64 messages, 2000 chars each and 20k total", () => {
		const many = makeHarness({ frequency: 1 });
		const result = many.engine.ingest(
			Array.from({ length: 70 }, (_, index) => ({ id: `m${index}`, text: "x" })),
		);
		expect(result.accepted).toBe(MAX_BATCH_MESSAGES);
		expect(result.dropped).toBe(6);
		expect(many.engine.getState().pending.count).toBe(MAX_BATCH_MESSAGES);
		expect(many.engine.getState().pending.truncated).toBe(true);

		const long = makeHarness({ frequency: 1 });
		long.engine.ingest({ id: "long", text: "a".repeat(MAX_MESSAGE_CHARS + 500) });
		expect(long.engine.getState().pending.chars).toBe(MAX_MESSAGE_CHARS);
		expect(long.engine.getState().pending.textPreview.length).toBeLessThanOrEqual(240);
		expect(long.engine.getState().pending.truncated).toBe(true);

		const total = makeHarness({ frequency: 1 });
		const totalResult = total.engine.ingest(
			Array.from({ length: 11 }, (_, index) => ({ id: `t${index}`, text: "b".repeat(MAX_MESSAGE_CHARS) })),
		);
		expect(totalResult.accepted).toBe(10);
		expect(totalResult.dropped).toBe(1);
		expect(total.engine.getState().pending.chars).toBe(MAX_BATCH_CHARS);
	});

	test("dedupes ids within a bounded seen set", () => {
		const harness = makeHarness({ frequency: 1 });
		const first = harness.engine.ingest({ id: "same", text: "one" });
		const second = harness.engine.ingest({ id: "same", text: "two" });
		expect(first.accepted).toBe(1);
		expect(second.accepted).toBe(0);
		expect(second.duplicates).toBe(1);
		expect(harness.engine.decide().batch.count).toBe(1);

		const bounded = makeHarness({ frequency: 1 });
		for (let index = 0; index < MAX_DEDUPE_ENTRIES + 44; index += 1) {
			bounded.engine.ingest({ id: `seen-${index}`, text: "" });
		}
		expect(bounded.engine.getState().seenIds).toBe(MAX_DEDUPE_ENTRIES);
	});

	test("malformed decisions come back invalid instead of throwing", () => {
		const harness = makeHarness({ frequency: 0.5 });
		for (const input of [null, "messages", [], { trigger: "nope" }, { messages: "nope" }]) {
			const decision = harness.engine.decide(input);
			expect(decision.valid).toBe(false);
			expect(decision.action).toBe("silent");
			expect(decision.reason).toBe("invalid_input");
			expect(decision.batch.count).toBe(0);
		}
		expect(harness.engine.ingest(null).invalid).toBe(1);
		expect(harness.engine.decide({ trigger: "messages", messages: [null, 4] }).valid).toBe(false);
	});

	test("mixed valid and invalid messages still produce a decision", () => {
		const harness = makeHarness({ frequency: 1 });
		const decision = harness.engine.decide({
			trigger: "messages",
			messages: [null, { id: "ok", text: "hello" }],
		});
		expect(decision.valid).toBe(true);
		expect(decision.action).toBe("wait");
		expect(decision.batch.count).toBe(1);
		expect(harness.engine.decide({ trigger: "MESSAGES" }).valid).toBe(true);
	});

	test("messages are ingested before a trailing text", () => {
		const harness = makeHarness({ frequency: 1 });
		const decision = harness.engine.decide({
			trigger: "messages",
			messages: [
				{ id: "a", text: "one" },
				{ id: "b", text: "two" },
			],
			text: "three",
		});
		expect(decision.valid).toBe(true);
		expect(decision.action).toBe("wait");
		expect(decision.batch.count).toBe(3);
		expect(harness.engine.getState().pending.count).toBe(3);
	});

	test("a non-string text is rejected even alongside messages", () => {
		const harness = makeHarness({ frequency: 1 });
		const decision = harness.engine.decide({
			trigger: "messages",
			messages: [{ id: "a", text: "one" }],
			text: 5,
		});
		expect(decision.valid).toBe(false);
		expect(decision.reason).toBe("invalid_input");
		expect(harness.engine.getState().pending.count).toBe(0);
	});

	test("invalid host config values fall back to bounded defaults", () => {
		const engine = createRoleplayEngine({
			config: {
				frequency: Number.NaN,
				cadence: "bogus" as never,
				maxSegments: 999,
				roundWindowMs: 1,
			},
			now: () => 0,
			rng: () => 0,
		});
		const config = engine.getState().config;
		expect(config.frequency).toBe(0.5);
		expect(config.cadence).toBe("natural");
		expect(config.maxSegments).toBe(8);
		expect(config.roundWindowMs).toBe(1000);
		expect(() => engine.decide()).not.toThrow();

		const direct = createRoleplayEngine({ frequency: 0.25, cadence: "fast", now: () => 0, rng: () => 0 });
		expect(direct.config.frequency).toBe(0.25);
		expect(direct.config.cadence).toBe("fast");

		const throwing = createRoleplayEngine({
			now: () => {
				throw new Error("clock");
			},
			rng: () => {
				throw new Error("rng");
			},
		});
		expect(() => throwing.decide({ trigger: "silent_check" })).not.toThrow();
	});

	test("reset clears state while preserving host config", () => {
		const harness = makeHarness({ frequency: 1, config: { mode: "stream" } });
		harness.engine.ingest({ id: "m1", text: "hello" });
		harness.engine.decide();
		harness.engine.reset();
		const state = harness.engine.getState();
		expect(state.pending.count).toBe(0);
		expect(state.debt).toBe(0);
		expect(state.decisions).toBe(0);
		expect(state.lastDecision).toBeNull();
		expect(state.mode).toBe("stream");
		expect(harness.engine.config.frequency).toBe(1);
	});
});

describe("private chat", () => {
	test("private mode keeps debounce but bypasses the frequency gate, debt, and allowance", () => {
		const harness = makeHarness({ frequency: 0, config: { mode: "private" }, rng: () => 0.99 });
		harness.engine.ingest({ id: "m1", text: "hello" });
		harness.setNow(CADENCE_WINDOWS_MS.natural - 1);
		expect(harness.engine.decide().action).toBe("wait");
		harness.advance(1);
		const decision = harness.engine.decide();
		expect(decision.valid).toBe(true);
		expect(decision.action).toBe("speak");
		expect(decision.reason).toBe("private");
		expect(decision.probability).toBe(1);
		expect(decision.roundsUsed).toBe(0);
	});
});
