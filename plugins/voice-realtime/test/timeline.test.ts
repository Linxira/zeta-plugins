import { describe, expect, test } from "bun:test";
import {
	MAX_SPEECH_DURATION_MS,
	MAX_SPEECH_ENVELOPE_SAMPLES,
	MAX_SPEECH_PAUSES,
	MAX_SPEECH_TEXT_LENGTH,
	MAX_SPEECH_VISEMES,
	MAX_SPEECH_WORDS,
	SPEECH_VISEMES,
	buildSpeechTimeline,
	type SpeechTimeline,
} from "../src/timeline.ts";

function build(input: unknown): { timeline: SpeechTimeline; estimated: boolean; warnings: string[] } {
	const result = buildSpeechTimeline(input);
	if (!result.ok) throw new Error(`${result.reason}: ${result.errors.join("; ")}`);
	return { timeline: result.timeline, estimated: result.estimated, warnings: result.warnings };
}

function visemeList(timeline: SpeechTimeline): string[] {
	return (timeline.visemes ?? []).map(event => event.viseme);
}

describe("speech timeline duration estimation", () => {
	test("estimates ASCII text at 55ms per non-space character", () => {
		const { timeline, estimated } = build({ text: "hello world" });
		expect(estimated).toBe(true);
		expect(timeline.durationMs).toBe(550);
		expect(timeline.startMs).toBe(0);
	});

	test("estimates CJK text at 170ms per character", () => {
		expect(build({ text: "你好世界" }).timeline.durationMs).toBe(680);
		expect(build({ text: "こんにちは" }).timeline.durationMs).toBe(850);
	});

	test("adds a 120ms pause per punctuation mark and ignores spaces", () => {
		expect(build({ text: "hello!" }).timeline.durationMs).toBe(395);
		expect(build({ text: "hello, world." }).timeline.durationMs).toBe(790);
		expect(build({ text: "hello, 世界!" }).timeline.durationMs).toBe(855);
	});

	test("divides the estimate by speed clamped to 0.5..2.0", () => {
		const text = "abcdefghij klmnopqrst";
		expect(build({ text }).timeline.durationMs).toBe(1100);
		expect(build({ text, speed: 2 }).timeline.durationMs).toBe(550);
		expect(build({ text, speed: 0.5 }).timeline.durationMs).toBe(2200);

		const fast = build({ text, speed: 9 });
		expect(fast.timeline.durationMs).toBe(550);
		expect(fast.warnings.join(" ")).toContain("speed above 2");

		const slow = build({ text, speed: 0.1 });
		expect(slow.timeline.durationMs).toBe(2200);
		expect(slow.warnings.join(" ")).toContain("speed below 0.5");

		const malformed = build({ text, speed: "fast" });
		expect(malformed.timeline.durationMs).toBe(1100);
		expect(malformed.warnings.join(" ")).toContain("speed must be a finite number");
	});

	test("applies the 300ms floor and 600000ms ceiling", () => {
		expect(build({ text: "hi" }).timeline.durationMs).toBe(300);
		expect(build({ text: "hi", speed: 2 }).timeline.durationMs).toBe(300);
		expect(build({ text: "汉".repeat(MAX_SPEECH_TEXT_LENGTH) }).timeline.durationMs).toBe(600_000);
	});

	test("keeps a supplied duration and marks the timeline as not estimated", () => {
		const supplied = build({ text: "hello world", durationMs: 1234 });
		expect(supplied.estimated).toBe(false);
		expect(supplied.timeline.durationMs).toBe(1234);

		const low = build({ text: "hello", durationMs: 0 });
		expect(low.timeline.durationMs).toBe(1);
		expect(low.estimated).toBe(false);
		expect(low.warnings.join(" ")).toContain("durationMs below 1");

		const high = build({ text: "hello", durationMs: MAX_SPEECH_DURATION_MS + 1 });
		expect(high.timeline.durationMs).toBe(MAX_SPEECH_DURATION_MS);
		expect(high.warnings.join(" ")).toContain(`durationMs above ${MAX_SPEECH_DURATION_MS}`);

		const malformed = build({ text: "hello", durationMs: "long" });
		expect(malformed.estimated).toBe(true);
		expect(malformed.timeline.durationMs).toBe(300);
		expect(malformed.warnings.join(" ")).toContain("durationMs must be a finite number");
	});
});

describe("speech timeline viseme estimation", () => {
	test("maps vowels and consonants deterministically", () => {
		const vowels = build({ text: "aeiou", durationMs: 500 });
		expect(visemeList(vowels.timeline)).toEqual(["aa", "ee", "ih", "oh", "ou"]);
		expect(vowels.timeline.visemes?.map(event => event.atMs)).toEqual([0, 100, 200, 300, 400]);

		const consonants = build({ text: "bmpfv", durationMs: 500 });
		expect(visemeList(consonants.timeline)).toEqual(["ou", "ou", "ou", "ee", "ee"]);
	});

	test("covers CJK and punctuation with stable mouth shapes", () => {
		const cjk = build({ text: "你好", durationMs: 1000 });
		expect(cjk.timeline.visemes).toHaveLength(2);
		for (const event of cjk.timeline.visemes ?? []) {
			expect(SPEECH_VISEMES).toContain(event.viseme);
		}
		expect(cjk.timeline.visemes?.[0]?.viseme).toBe("aa");

		const punctuated = build({ text: "hello!" });
		expect(punctuated.timeline.visemes?.at(-1)).toMatchObject({ atMs: 275, viseme: "sil" });
	});

	test("is deterministic and keeps events sorted inside the timeline", () => {
		const input = { text: "Voice, 语音! Ready?", speed: 1.25 };
		const first = build(input).timeline;
		const second = build(input).timeline;
		expect(first).toEqual(second);

		const events = first.visemes ?? [];
		expect(events.length).toBeGreaterThan(0);
		for (let index = 1; index < events.length; index++) {
			expect(events[index]!.atMs).toBeGreaterThanOrEqual(events[index - 1]!.atMs);
		}
		for (const event of events) {
			expect(event.atMs).toBeGreaterThanOrEqual(first.startMs);
			expect(event.atMs).toBeLessThanOrEqual(first.startMs + first.durationMs);
			expect(SPEECH_VISEMES).toContain(event.viseme);
		}
	});

	test("derives words, pauses and sentence ends only when omitted", () => {
		const derived = build({ text: "Hello, world. Ready?", durationMs: 2000 });
		expect(derived.timeline.words?.map(word => word.text)).toEqual(["Hello", "world", "Ready"]);
		expect(derived.timeline.pauses).toHaveLength(3);
		expect(derived.timeline.sentenceEnds).toEqual([1333, 2000]);
		for (const word of derived.timeline.words ?? []) {
			expect(word.startMs).toBeGreaterThanOrEqual(0);
			expect(word.endMs).toBeGreaterThanOrEqual(word.startMs);
			expect(word.endMs).toBeLessThanOrEqual(2000);
		}

		const suppressed = build({ text: "Hello, world.", pauses: [], sentenceEnds: [], words: [] });
		expect(suppressed.timeline.pauses).toEqual([]);
		expect(suppressed.timeline.sentenceEnds).toEqual([]);
		expect(suppressed.timeline.words).toEqual([]);
		expect(suppressed.warnings).toEqual([]);
	});
});

describe("speech timeline supplied data normalization", () => {
	test("sorts, dedupes and clamps supplied visemes", () => {
		const { timeline, estimated, warnings } = build({
			text: "hello",
			startMs: 500,
			durationMs: 1000,
			visemes: [
				{ atMs: 2_000, viseme: "aa" },
				{ atMs: 400, viseme: "ee" },
				{ atMs: 2_000, viseme: "aa" },
				{ atMs: 900, viseme: "not-a-viseme" },
				{ atMs: 800, viseme: "oh", weight: 3 },
			],
		});
		expect(estimated).toBe(false);
		expect(timeline.visemes).toEqual([
			{ atMs: 500, viseme: "ee" },
			{ atMs: 800, viseme: "oh", weight: 1 },
			{ atMs: 1_500, viseme: "aa" },
		]);
		expect(warnings.join(" ")).toContain("ignored 1 malformed entry");

		const badOptionals = build({
			text: "hello",
			visemes: [{ atMs: 0, viseme: "aa", weight: "loud" }],
			words: [{ text: "hello", startMs: 0, endMs: 100, emphasis: "high", pitch: "low" }],
		});
		expect(badOptionals.timeline.visemes).toEqual([{ atMs: 0, viseme: "aa" }]);
		expect(badOptionals.timeline.words).toEqual([{ text: "hello", startMs: 0, endMs: 100 }]);
		expect(badOptionals.warnings.join(" ")).toContain("visemes: ignored 1 malformed weight value");
		expect(badOptionals.warnings.join(" ")).toContain("words: ignored 1 malformed emphasis value");
		expect(badOptionals.warnings.join(" ")).toContain("words: ignored 1 malformed pitch value");
	});

	test("keeps supplied words, pauses and sentence ends normalized", () => {
		const { timeline, warnings } = build({
			text: "hello",
			startMs: 0,
			durationMs: 1000,
			words: [
				{ text: " world ", startMs: 900, endMs: 400 },
				{ text: "hello", startMs: -20, endMs: 100, emphasis: 2, pitch: -3 },
				{ text: "", startMs: 0, endMs: 10 },
			],
			pauses: [
				{ startMs: 800, endMs: 600 },
				{ startMs: -50, endMs: 100 },
				{ startMs: 500, endMs: 500 },
			],
			sentenceEnds: [900, 100, 900, -5],
		});
		expect(timeline.words).toEqual([
			{ text: "hello", startMs: 0, endMs: 100, emphasis: 1, pitch: -1 },
			{ text: "world", startMs: 400, endMs: 900 },
		]);
		expect(timeline.pauses).toEqual([
			{ startMs: 0, endMs: 100 },
			{ startMs: 600, endMs: 800 },
		]);
		expect(timeline.sentenceEnds).toEqual([0, 100, 900]);
		expect(warnings.join(" ")).toContain("words: ignored 1 malformed entry");
		expect(warnings.join(" ")).toContain("pauses: ignored 1 malformed entry");
	});

	test("preserves exact valid supplied values without warnings", () => {
		const { timeline, estimated, warnings } = build({
			text: "hello",
			startMs: 100,
			durationMs: 1200,
			visemes: [{ atMs: 150, viseme: "aa", weight: 0.5 }],
			words: [{ text: "hello", startMs: 100, endMs: 300, emphasis: 0.7, pitch: 0.2 }],
			pauses: [{ startMs: 300, endMs: 400 }],
			sentenceEnds: [400],
			audioEnvelope: [0, 0.5, 1],
			envelopeStepMs: 20,
		});
		expect(estimated).toBe(false);
		expect(warnings).toEqual([]);
		expect(timeline).toEqual({
			text: "hello",
			startMs: 100,
			durationMs: 1200,
			visemes: [{ atMs: 150, viseme: "aa", weight: 0.5 }],
			words: [{ text: "hello", startMs: 100, endMs: 300, emphasis: 0.7, pitch: 0.2 }],
			pauses: [{ startMs: 300, endMs: 400 }],
			sentenceEnds: [400],
			audioEnvelope: [0, 0.5, 1],
			envelopeStepMs: 20,
		});
	});
});

describe("speech timeline audio envelope", () => {
	test("caps samples and clamps values into 0..1", () => {
		const samples = Array.from({ length: 3000 }, (_, index) => (index % 2 === 0 ? 0.5 : 2));
		const { timeline, warnings } = build({ text: "hi", audioEnvelope: samples });
		expect(timeline.audioEnvelope).toHaveLength(MAX_SPEECH_ENVELOPE_SAMPLES);
		expect(Math.max(...(timeline.audioEnvelope ?? []))).toBe(1);
		expect(Math.min(...(timeline.audioEnvelope ?? []))).toBe(0.5);
		expect(warnings.join(" ")).toContain(`truncated to ${MAX_SPEECH_ENVELOPE_SAMPLES}`);
	});

	test("replaces malformed samples and clamps the step", () => {
		const malformed = build({ text: "hi", audioEnvelope: [Number.NaN, "loud", -1, 2, 0.25] });
		expect(malformed.timeline.audioEnvelope).toEqual([0, 0, 0, 1, 0.25]);
		expect(malformed.warnings.join(" ")).toContain("replaced 2 non-finite samples with 0");
		expect(malformed.timeline.envelopeStepMs).toBe(50);

		expect(build({ text: "hi", audioEnvelope: [0], envelopeStepMs: 5 }).timeline.envelopeStepMs).toBe(10);
		expect(build({ text: "hi", audioEnvelope: [0], envelopeStepMs: 5000 }).timeline.envelopeStepMs).toBe(2000);
		expect(build({ text: "hi", audioEnvelope: [0], envelopeStepMs: "fast" }).timeline.envelopeStepMs).toBe(50);
		expect(build({ text: "hi", envelopeStepMs: 25 }).timeline).toMatchObject({ envelopeStepMs: 25 });
		expect(build({ text: "hi" }).timeline.audioEnvelope).toBeUndefined();
		expect(build({ text: "hi" }).timeline.envelopeStepMs).toBeUndefined();
	});
});

describe("speech timeline caps and malformed input", () => {
	test("caps visemes, words and pauses while keeping supplied sentence ends sorted", () => {
		const visemes = Array.from({ length: 5000 }, (_, index) => ({
			atMs: index,
			viseme: SPEECH_VISEMES[index % SPEECH_VISEMES.length]!,
		}));
		const manyVisemes = build({ text: "hello", durationMs: 5000, visemes });
		expect(manyVisemes.timeline.visemes).toHaveLength(MAX_SPEECH_VISEMES);
		expect(manyVisemes.warnings.join(" ")).toContain(`visemes truncated to ${MAX_SPEECH_VISEMES}`);

		const words = Array.from({ length: MAX_SPEECH_WORDS + 2 }, (_, index) => ({
			text: `w${index}`,
			startMs: index * 2,
			endMs: index * 2 + 1,
		}));
		const manyWords = build({ text: "hello", durationMs: 10_000, words });
		expect(manyWords.timeline.words).toHaveLength(MAX_SPEECH_WORDS);
		expect(manyWords.warnings.join(" ")).toContain(`words truncated to ${MAX_SPEECH_WORDS}`);

		const pauses = Array.from({ length: MAX_SPEECH_PAUSES + 5 }, (_, index) => ({
			startMs: index * 10,
			endMs: index * 10 + 5,
		}));
		const manyPauses = build({ text: "hello", durationMs: 10_000, pauses });
		expect(manyPauses.timeline.pauses).toHaveLength(MAX_SPEECH_PAUSES);
		expect(manyPauses.warnings.join(" ")).toContain(`pauses truncated to ${MAX_SPEECH_PAUSES}`);

		const sentenceEnds = Array.from({ length: 5000 }, (_, index) => 4999 - index);
		const manyEnds = build({ text: "hello", durationMs: 10_000, sentenceEnds });
		expect(manyEnds.timeline.sentenceEnds).toHaveLength(5000);
		expect(manyEnds.timeline.sentenceEnds?.[0]).toBe(0);
		expect(manyEnds.timeline.sentenceEnds?.at(-1)).toBe(4999);
		expect(manyEnds.warnings).toEqual([]);
	});

	test("truncates text over 4000 characters", () => {
		const { timeline, warnings } = build({ text: "a".repeat(MAX_SPEECH_TEXT_LENGTH + 1) });
		expect(timeline.text).toHaveLength(MAX_SPEECH_TEXT_LENGTH);
		expect(warnings.join(" ")).toContain(`text exceeded ${MAX_SPEECH_TEXT_LENGTH} characters`);
	});

	test("never throws on malformed input and returns structured errors", () => {
		for (const input of [undefined, null, 42, "hello", []]) {
			const result = buildSpeechTimeline(input);
			expect(result.ok).toBe(false);
			if (!result.ok) {
				expect(result.reason).toBe("invalid_input");
				expect(result.errors.length).toBeGreaterThan(0);
			}
		}
		for (const text of [undefined, 42, "", "   "]) {
			const result = buildSpeechTimeline({ text });
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.reason).toBe("invalid_text");
		}
	});

	test("degrades malformed optional fields to warnings and safe fallbacks", () => {
		const { timeline, estimated, warnings } = build({
			text: "hello",
			startMs: Number.NaN,
			durationMs: "soon",
			speed: null,
			visemes: "nope",
			words: 42,
			pauses: {},
			sentenceEnds: "x",
			audioEnvelope: [1, "a", 0.5],
			envelopeStepMs: 5,
		});
		expect(estimated).toBe(true);
		expect(timeline.startMs).toBe(0);
		expect(timeline.durationMs).toBe(300);
		expect(timeline.visemes?.length).toBeGreaterThan(0);
		expect(timeline.words?.map(word => word.text)).toEqual(["hello"]);
		for (const phrase of [
			"startMs must be a finite number",
			"durationMs must be a finite number",
			"visemes must be an array",
			"words must be an array",
			"pauses must be an array",
			"sentenceEnds must be an array",
			"audioEnvelope: replaced 1 non-finite sample with 0",
			"envelopeStepMs below 10",
		]) {
			expect(warnings.join(" ")).toContain(phrase);
		}
	});
});
