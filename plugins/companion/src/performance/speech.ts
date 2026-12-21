/**
 * Speech timeline playback.
 *
 * The player owns the utterance clock: the director only advances it, so
 * lip-sync stays tied to `SpeechTimeline` time. Viseme events are blended with
 * a short coarticulation window, and words/pauses/sentence ends are normalized
 * once. A deterministic letter-to-viseme estimate is used when the host has
 * neither viseme timing nor an audio envelope.
 *
 * Normalization is deliberately defensive: malformed host data degrades to a
 * silent timeline instead of throwing into the render loop.
 */

import {
	NEUTRAL_VISEME_WEIGHTS,
	VISEMES,
	type SpeechFrame,
	type SpeechTimeline,
	type TimeRange,
	type Viseme,
} from "./types.ts";
import { clamp, clamp01, damp, finiteOr, lerp, smoothstep } from "./math.ts";

export const SPEECH_COARTICULATION_MS = 65;
export const SENTENCE_END_WINDOW_MS = 220;

const MAX_TEXT_LENGTH = 4000;
const MAX_VISEME_EVENTS = 4096;
const MAX_WORDS = 2048;
const MAX_PAUSES = 64;
const MAX_ENVELOPE_SAMPLES = 2048;
const MAX_DURATION_MS = 3_600_000;
const DEFAULT_ENVELOPE_STEP_MS = 50;

export interface NormalizedVisemeEvent {
	readonly atMs: number;
	readonly viseme: Viseme;
	readonly weight: number;
}

export interface NormalizedWord {
	readonly text: string;
	readonly startMs: number;
	readonly endMs: number;
	readonly emphasis: number;
	readonly pitch: number;
}

export interface NormalizedSpeechTimeline {
	readonly text: string;
	readonly startMs: number;
	readonly durationMs: number;
	readonly endMs: number;
	readonly visemes: readonly NormalizedVisemeEvent[];
	readonly words: readonly NormalizedWord[];
	readonly pauses: readonly TimeRange[];
	readonly sentenceEnds: readonly number[];
	readonly audioEnvelope: readonly number[] | null;
	readonly envelopeStepMs: number;
}

const EMPTY_TIMELINE: NormalizedSpeechTimeline = {
	text: "",
	startMs: 0,
	durationMs: 0,
	endMs: 0,
	visemes: [],
	words: [],
	pauses: [],
	sentenceEnds: [],
	audioEnvelope: null,
	envelopeStepMs: DEFAULT_ENVELOPE_STEP_MS,
};

const VISEME_SHAPES: Readonly<Record<Viseme, Readonly<Record<Viseme, number>>>> = {
	sil: NEUTRAL_VISEME_WEIGHTS,
	aa: { sil: 0, aa: 0.86, ih: 0, ou: 0, ee: 0, oh: 0.14 },
	ih: { sil: 0, aa: 0, ih: 0.8, ou: 0, ee: 0.2, oh: 0 },
	ou: { sil: 0, aa: 0, ih: 0, ou: 0.84, ee: 0, oh: 0.16 },
	ee: { sil: 0, aa: 0, ih: 0.16, ou: 0, ee: 0.84, oh: 0 },
	oh: { sil: 0, aa: 0, ih: 0, ou: 0.14, ee: 0, oh: 0.86 },
};

function numberOr(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function isViseme(value: unknown): value is Viseme {
	return typeof value === "string" && (VISEMES as readonly string[]).includes(value);
}

function zeroShape(): Record<Viseme, number> {
	return { sil: 0, aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
}

function shapeInto(out: Record<Viseme, number>, viseme: Viseme, weight: number): void {
	const base = VISEME_SHAPES[viseme];
	const w = clamp01(weight);
	for (const id of VISEMES) {
		out[id] = base[id] * w + (id === "sil" ? 1 - w : 0);
	}
}

function fillNeutral(out: Record<Viseme, number>): void {
	for (const id of VISEMES) out[id] = NEUTRAL_VISEME_WEIGHTS[id];
}

function mergeRanges(ranges: readonly TimeRange[], startMs: number, endMs: number): TimeRange[] {
	const valid: TimeRange[] = [];
	for (const range of ranges) {
		if (!range) continue;
		const rawStart = numberOr(range.startMs, NaN);
		const rawEnd = numberOr(range.endMs, NaN);
		if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) continue;
		const start = clamp(Math.min(rawStart, rawEnd), startMs, endMs);
		const end = clamp(Math.max(rawStart, rawEnd), startMs, endMs);
		if (end - start < 1) continue;
		valid.push({ startMs: start, endMs: end });
	}
	valid.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

	const merged: TimeRange[] = [];
	for (const range of valid) {
		const last = merged[merged.length - 1];
		if (last && range.startMs <= last.endMs + 10) {
			merged[merged.length - 1] = {
				startMs: last.startMs,
				endMs: Math.max(last.endMs, range.endMs),
			};
		} else {
			merged.push(range);
		}
	}
	return merged.slice(0, MAX_PAUSES);
}

function estimateCharTime(index: number, length: number, startMs: number, durationMs: number): number {
	const lead = Math.min(90, durationMs * 0.05);
	const trail = Math.min(90, durationMs * 0.04);
	const span = Math.max(0, durationMs - lead - trail);
	const fraction = length <= 1 ? 0 : index / (length - 1);
	return startMs + lead + span * fraction;
}

function punctuationTimes(
	text: string,
	startMs: number,
	durationMs: number,
	pattern: RegExp,
): number[] {
	const chars = Array.from(text);
	const times: number[] = [];
	for (let i = 0; i < chars.length; i += 1) {
		if (pattern.test(chars[i] as string)) {
			times.push(estimateCharTime(i, chars.length, startMs, durationMs));
		}
	}
	return times;
}

function phonemeForChar(char: string): { viseme: Viseme; units: number } {
	const lower = char.normalize("NFD")[0]?.toLowerCase() ?? char.toLowerCase();
	if (lower === " " || lower === "\n" || lower === "\t" || lower === "\r") {
		return { viseme: "sil", units: 0.7 };
	}
	if (/[.,!?;:…。！？；：、，]/.test(lower)) return { viseme: "sil", units: 0.8 };
	if (lower === "a") return { viseme: "aa", units: 1.5 };
	if (lower === "e") return { viseme: "ee", units: 1.3 };
	if (lower === "i" || lower === "y") return { viseme: "ih", units: 1.2 };
	if (lower === "o") return { viseme: "oh", units: 1.4 };
	if (lower === "u") return { viseme: "ou", units: 1.3 };
	if ("mbp".includes(lower)) return { viseme: "sil", units: 0.9 };
	if ("fv".includes(lower)) return { viseme: "ih", units: 1 };
	if (lower === "w") return { viseme: "ou", units: 1.1 };
	if (lower === "r") return { viseme: "oh", units: 0.9 };
	if (/[a-z0-9]/.test(lower)) return { viseme: "ih", units: 0.9 };
	if (/\p{L}|\p{N}/u.test(char)) {
		const code = char.codePointAt(0) ?? 0;
		return { viseme: VISEMES[1 + (code % 5)] as Viseme, units: 1 };
	}
	return { viseme: "sil", units: 0.5 };
}

/**
 * Deterministic text-to-viseme estimate. No RNG is used; the same text and
 * duration always produce the same event list.
 */
export function estimateVisemes(
	text: string,
	startMs: number,
	durationMs: number,
): readonly NormalizedVisemeEvent[] {
	const sourceText = typeof text === "string" ? text.slice(0, MAX_TEXT_LENGTH) : "";
	if (sourceText.length === 0) return [];
	const safeStart = clamp(finiteOr(startMs, 0), 0, MAX_DURATION_MS);
	const safeDuration = clamp(finiteOr(durationMs, 0), 0, MAX_DURATION_MS);
	if (safeDuration <= 0) return [];

	const chars = Array.from(sourceText).slice(0, 320);
	const phonemes = chars.map(phonemeForChar);
	let totalUnits = 0;
	for (const phoneme of phonemes) totalUnits += phoneme.units;
	if (totalUnits <= 0) return [];

	const lead = Math.min(90, safeDuration * 0.05);
	const trail = Math.min(90, safeDuration * 0.04);
	const span = Math.max(0, safeDuration - lead - trail);
	const events: NormalizedVisemeEvent[] = [];
	let accumulated = 0;
	let lastViseme: Viseme | null = null;
	let lastAt = -1;

	for (let i = 0; i < phonemes.length; i += 1) {
		const phoneme = phonemes[i] as { viseme: Viseme; units: number };
		const atMs = clamp(
			safeStart + lead + (accumulated / totalUnits) * span,
			safeStart,
			safeStart + safeDuration,
		);
		if (phoneme.viseme !== lastViseme && atMs > lastAt + 0.5) {
			events.push({ atMs, viseme: phoneme.viseme, weight: 1 });
			lastViseme = phoneme.viseme;
			lastAt = atMs;
		}
		accumulated += phoneme.units;
		if (events.length >= MAX_VISEME_EVENTS) break;
	}
	return events;
}

function deriveSentenceEnds(text: string, startMs: number, durationMs: number): number[] {
	const times = punctuationTimes(text, startMs, durationMs, /[.!?…。！？;；:：]/);
	times.push(startMs + durationMs);
	times.sort((a, b) => a - b);
	const deduped: number[] = [];
	for (const time of times) {
		const previous = deduped[deduped.length - 1];
		if (previous === undefined || time - previous > 70) deduped.push(time);
	}
	return deduped;
}

function derivePauses(
	words: readonly NormalizedWord[],
	visemes: readonly NormalizedVisemeEvent[],
	text: string,
	startMs: number,
	durationMs: number,
): TimeRange[] {
	const ranges: TimeRange[] = [];

	for (let i = 1; i < words.length; i += 1) {
		const previous = words[i - 1] as NormalizedWord;
		const current = words[i] as NormalizedWord;
		if (current.startMs - previous.endMs >= 220) {
			ranges.push({ startMs: previous.endMs, endMs: current.startMs });
		}
	}

	for (let i = 1; i < visemes.length; i += 1) {
		const previous = visemes[i - 1] as NormalizedVisemeEvent;
		const current = visemes[i] as NormalizedVisemeEvent;
		if (current.atMs - previous.atMs >= 340) {
			const gapStart = previous.atMs + 60;
			const gapEnd = current.atMs - 40;
			if (gapEnd - gapStart > 40) ranges.push({ startMs: gapStart, endMs: gapEnd });
		}
	}

	if (words.length === 0 && visemes.length === 0 && text.length > 0) {
		const commas = punctuationTimes(text, startMs, durationMs, /[,;:，、；：]/);
		for (const time of commas) {
			ranges.push({ startMs: time - 30, endMs: time + 130 });
		}
	}

	return mergeRanges(ranges, startMs, startMs + durationMs);
}

function normalizeUnsafe(input: unknown): NormalizedSpeechTimeline {
	const source: Record<string, unknown> =
		typeof input === "object" && input !== null && !Array.isArray(input)
			? (input as Record<string, unknown>)
			: {};
	const text = typeof source.text === "string" ? source.text.slice(0, MAX_TEXT_LENGTH) : "";
	const startMs = clamp(numberOr(source.startMs, 0), 0, MAX_DURATION_MS);

	const rawDuration = numberOr(source.durationMs, NaN);
	const fallbackDuration = text.length > 0 ? Math.min(12_000, Math.max(400, text.length * 70)) : 0;
	const durationMs = clamp(
		Number.isFinite(rawDuration) ? Math.max(0, rawDuration) : fallbackDuration,
		0,
		MAX_DURATION_MS - startMs,
	);
	const endMs = startMs + durationMs;

	const visemes: NormalizedVisemeEvent[] = [];
	const rawVisemes = Array.isArray(source.visemes) ? source.visemes : [];
	for (let i = 0; i < rawVisemes.length && visemes.length < MAX_VISEME_EVENTS; i += 1) {
		const item = rawVisemes[i];
		if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
		const event = item as Record<string, unknown>;
		if (!isViseme(event.viseme)) continue;
		const atMs = numberOr(event.atMs, NaN);
		if (!Number.isFinite(atMs) || atMs < startMs || atMs > endMs) continue;
		visemes.push({
			atMs: clamp(atMs, startMs, endMs),
			viseme: event.viseme,
			weight: clamp01(numberOr(event.weight, 1)),
		});
	}
	visemes.sort((a, b) => a.atMs - b.atMs);

	const words: NormalizedWord[] = [];
	const rawWords = Array.isArray(source.words) ? source.words : [];
	for (let i = 0; i < rawWords.length && words.length < MAX_WORDS; i += 1) {
		const item = rawWords[i];
		if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
		const word = item as Record<string, unknown>;
		if (typeof word.text !== "string") continue;
		const wordText = word.text.slice(0, 200);
		const rawStart = numberOr(word.startMs, NaN);
		const rawEnd = numberOr(word.endMs, NaN);
		if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) continue;
		const wordStart = clamp(Math.min(rawStart, rawEnd), startMs, endMs);
		const wordEnd = clamp(Math.max(rawStart, rawEnd), startMs, endMs);
		if (wordEnd - wordStart < 1) continue;
		words.push({
			text: wordText,
			startMs: wordStart,
			endMs: wordEnd,
			emphasis: clamp01(numberOr(word.emphasis, 0)),
			pitch: clamp(numberOr(word.pitch, 0), -1, 1),
		});
	}
	words.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

	const explicitPauses: TimeRange[] = [];
	const rawPauses = Array.isArray(source.pauses) ? source.pauses : [];
	for (let i = 0; i < rawPauses.length && explicitPauses.length < MAX_PAUSES; i += 1) {
		const item = rawPauses[i];
		if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
		const pause = item as Record<string, unknown>;
		const pauseStart = numberOr(pause.startMs, NaN);
		const pauseEnd = numberOr(pause.endMs, NaN);
		if (!Number.isFinite(pauseStart) || !Number.isFinite(pauseEnd)) continue;
		const start = clamp(Math.min(pauseStart, pauseEnd), startMs, endMs);
		const end = clamp(Math.max(pauseStart, pauseEnd), startMs, endMs);
		if (end - start < 1) continue;
		explicitPauses.push({ startMs: start, endMs: end });
	}

	const explicitEnds: number[] = [];
	const rawEnds = Array.isArray(source.sentenceEnds) ? source.sentenceEnds : [];
	for (let i = 0; i < rawEnds.length && explicitEnds.length < MAX_WORDS; i += 1) {
		const value = rawEnds[i];
		if (typeof value !== "number" || !Number.isFinite(value)) continue;
		explicitEnds.push(clamp(value, startMs, endMs));
	}
	explicitEnds.sort((a, b) => a - b);
	const dedupedEnds: number[] = [];
	for (const value of explicitEnds) {
		const previous = dedupedEnds[dedupedEnds.length - 1];
		if (previous === undefined || value - previous > 1) dedupedEnds.push(value);
	}

	let audioEnvelope: number[] | null = null;
	if (Array.isArray(source.audioEnvelope) && source.audioEnvelope.length > 0) {
		const rawEnvelope = source.audioEnvelope;
		const length = Math.min(rawEnvelope.length, MAX_ENVELOPE_SAMPLES);
		const stride = rawEnvelope.length / length;
		audioEnvelope = new Array<number>(length);
		for (let i = 0; i < length; i += 1) {
			const value = rawEnvelope[Math.min(rawEnvelope.length - 1, Math.floor(i * stride))];
			audioEnvelope[i] =
				typeof value === "number" && Number.isFinite(value) ? clamp01(value) : 0;
		}
	}

	const explicitStep = numberOr(source.envelopeStepMs, 0);
	const envelopeStepMs =
		explicitStep > 0
			? clamp(explicitStep, 1, MAX_DURATION_MS)
			: audioEnvelope && durationMs > 0
				? Math.max(1, durationMs / audioEnvelope.length)
				: DEFAULT_ENVELOPE_STEP_MS;

	if (visemes.length === 0 && text.length > 0 && durationMs > 0) {
		visemes.push(...estimateVisemes(text, startMs, durationMs));
	}

	const sentenceEnds =
		dedupedEnds.length > 0 ? dedupedEnds : deriveSentenceEnds(text, startMs, durationMs);
	const pauses =
		explicitPauses.length > 0
			? mergeRanges(explicitPauses, startMs, endMs)
			: derivePauses(words, visemes, text, startMs, durationMs);

	return {
		text,
		startMs,
		durationMs,
		endMs,
		visemes,
		words,
		pauses,
		sentenceEnds,
		audioEnvelope,
		envelopeStepMs,
	};
}

/** Parse host speech data. Never throws; invalid data becomes an empty timeline. */
export function normalizeSpeechTimeline(input: unknown): NormalizedSpeechTimeline {
	try {
		return normalizeUnsafe(input);
	} catch {
		return EMPTY_TIMELINE;
	}
}

function lowerBoundEvent(events: readonly NormalizedVisemeEvent[], timeMs: number): number {
	let low = 0;
	let high = events.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if ((events[mid] as NormalizedVisemeEvent).atMs <= timeMs) low = mid + 1;
		else high = mid;
	}
	return low;
}

function findWordIndex(words: readonly NormalizedWord[], timeMs: number): number {
	let low = 0;
	let high = words.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if ((words[mid] as NormalizedWord).startMs <= timeMs) low = mid + 1;
		else high = mid;
	}
	const index = low - 1;
	if (index < 0) return -1;
	const word = words[index] as NormalizedWord;
	return timeMs < word.endMs ? index : -1;
}

export class SpeechPlayer {
	private timeline: NormalizedSpeechTimeline | null = null;
	private elapsedMs = 0;
	private activeValue = false;
	private timeValue = 0;
	private progressValue = 0;
	private emphasisValue = 0;
	private pauseValue = false;
	private sentenceEndValue = false;

	private readonly shapeA: Record<Viseme, number> = zeroShape();
	private readonly shapeB: Record<Viseme, number> = zeroShape();
	private readonly weights: Record<Viseme, number> = zeroShape();

	get active(): boolean {
		return this.activeValue;
	}

	get timeMs(): number {
		return this.timeValue;
	}

	get progress(): number {
		return this.progressValue;
	}

	get currentEmphasis(): number {
		return this.emphasisValue;
	}

	get currentPause(): boolean {
		return this.pauseValue;
	}

	get currentSentenceEnd(): boolean {
		return this.sentenceEndValue;
	}

	get normalized(): NormalizedSpeechTimeline | null {
		return this.timeline;
	}

	speak(timeline: SpeechTimeline | unknown): void {
		let normalized: NormalizedSpeechTimeline;
		try {
			normalized = normalizeSpeechTimeline(timeline);
		} catch {
			normalized = EMPTY_TIMELINE;
		}
		this.timeline = normalized;
		this.elapsedMs = 0;
		this.activeValue = normalized.durationMs > 0;
		this.timeValue = normalized.startMs;
		this.progressValue = 0;
		this.emphasisValue = 0;
		this.pauseValue = false;
		this.sentenceEndValue = false;
		if (this.activeValue) this.advance(0);
	}

	stop(): void {
		this.timeline = null;
		this.elapsedMs = 0;
		this.activeValue = false;
		this.timeValue = 0;
		this.progressValue = 0;
		this.emphasisValue = 0;
		this.pauseValue = false;
		this.sentenceEndValue = false;
	}

	advance(deltaMs: number): void {
		if (!this.timeline) return;
		const step = clamp(finiteOr(deltaMs, 0), 0, 1000);

		if (!this.activeValue) {
			this.emphasisValue = damp(this.emphasisValue, 0, 120, step);
			this.pauseValue = false;
			this.sentenceEndValue = false;
			return;
		}

		this.elapsedMs = Math.min(this.timeline.durationMs, this.elapsedMs + step);
		const time = this.timeline.startMs + this.elapsedMs;
		const emphasisTarget = this.emphasisAt(time);
		this.emphasisValue = damp(
			this.emphasisValue,
			emphasisTarget,
			emphasisTarget > this.emphasisValue ? 45 : 160,
			step,
		);
		this.pauseValue = this.isPauseAt(time);
		this.sentenceEndValue = this.isSentenceEndAt(time);
		this.timeValue = time;
		this.progressValue =
			this.timeline.durationMs > 0 ? clamp01(this.elapsedMs / this.timeline.durationMs) : 1;

		if (this.elapsedMs >= this.timeline.durationMs) this.activeValue = false;
	}

	/** Build the current speech frame. Safe to call before or after speech. */
	sample(): SpeechFrame {
		if (!this.timeline || !this.activeValue) {
			return {
				active: false,
				timeMs: this.timeValue,
				progress: this.progressValue,
				viseme: "sil",
				visemeWeights: { ...NEUTRAL_VISEME_WEIGHTS },
				mouthOpen: 0,
				mouthForm: 0,
				jaw: 0,
				emphasis: this.emphasisValue,
				pause: this.pauseValue,
				sentenceEnd: this.sentenceEndValue,
			};
		}

		const time = this.timeline.startMs + this.elapsedMs;
		this.fillWeightsAt(time);
		const weights = this.weights;
		let viseme: Viseme = "sil";
		let best = -1;
		for (const id of VISEMES) {
			if (weights[id] > best) {
				best = weights[id];
				viseme = id;
			}
		}

		const shapeOpen = clamp01(
			weights.aa + weights.oh * 0.9 + weights.ou * 0.7 + weights.ee * 0.75 + weights.ih * 0.5,
		);
		const envelope = this.envelopeAt(time);
		let mouthOpen =
			envelope !== null
				? clamp01(envelope * (0.55 + shapeOpen * 0.6))
				: clamp01(shapeOpen * (0.85 + this.emphasisValue * 0.15));
		if (this.pauseValue) mouthOpen *= 0.15;

		const mouthForm = clamp(
			weights.ee + weights.ih - (weights.ou + weights.oh) - weights.aa * 0.15,
			-1,
			1,
		);
		const jaw = clamp01(mouthOpen * (0.55 + 0.45 * (weights.aa + weights.oh + weights.ou)));

		return {
			active: true,
			timeMs: time,
			progress: this.progressValue,
			viseme,
			visemeWeights: { ...weights },
			mouthOpen,
			mouthForm,
			jaw,
			emphasis: this.emphasisValue,
			pause: this.pauseValue,
			sentenceEnd: this.sentenceEndValue,
		};
	}

	private fillWeightsAt(timeMs: number): void {
		const events = this.timeline?.visemes ?? [];
		if (events.length === 0) {
			fillNeutral(this.weights);
			return;
		}

		const nextIndex = lowerBoundEvent(events, timeMs);
		if (nextIndex === 0) {
			const first = events[0] as NormalizedVisemeEvent;
			const transitionStart = first.atMs - SPEECH_COARTICULATION_MS;
			if (timeMs >= transitionStart) {
				fillNeutral(this.shapeA);
				shapeInto(this.shapeB, first.viseme, first.weight);
				const blend = smoothstep(transitionStart, first.atMs, timeMs);
				for (const id of VISEMES) {
					this.weights[id] = lerp(this.shapeA[id], this.shapeB[id], blend);
				}
			} else {
				fillNeutral(this.weights);
			}
			return;
		}

		const previous = events[nextIndex - 1] as NormalizedVisemeEvent;
		shapeInto(this.weights, previous.viseme, previous.weight);
		if (nextIndex >= events.length) return;

		const next = events[nextIndex] as NormalizedVisemeEvent;
		const transitionStart = next.atMs - SPEECH_COARTICULATION_MS;
		if (timeMs < transitionStart) return;

		shapeInto(this.shapeA, previous.viseme, previous.weight);
		shapeInto(this.shapeB, next.viseme, next.weight);
		const blend = smoothstep(transitionStart, next.atMs, timeMs);
		for (const id of VISEMES) {
			this.weights[id] = lerp(this.shapeA[id], this.shapeB[id], blend);
		}
	}

	private envelopeAt(timeMs: number): number | null {
		const timeline = this.timeline;
		const envelope = timeline?.audioEnvelope;
		if (!timeline || !envelope || envelope.length === 0) return null;
		const rawIndex = (timeMs - timeline.startMs) / timeline.envelopeStepMs;
		if (!Number.isFinite(rawIndex)) return null;
		if (rawIndex <= 0) return envelope[0] as number;
		if (rawIndex >= envelope.length - 1) return envelope[envelope.length - 1] as number;
		const base = Math.floor(rawIndex);
		const fraction = rawIndex - base;
		return lerp(envelope[base] as number, envelope[base + 1] as number, fraction);
	}

	private emphasisAt(timeMs: number): number {
		const words = this.timeline?.words ?? [];
		if (words.length > 0) {
			const index = findWordIndex(words, timeMs);
			if (index >= 0) {
				const word = words[index] as NormalizedWord;
				if (word.emphasis > 0) return word.emphasis;
				return clamp01(Math.abs(word.pitch) * 0.6);
			}
		}
		const envelope = this.envelopeAt(timeMs);
		if (envelope !== null && envelope > 0.72) {
			return clamp01(((envelope - 0.72) / 0.28) * 0.45);
		}
		return 0;
	}

	private isPauseAt(timeMs: number): boolean {
		for (const range of this.timeline?.pauses ?? []) {
			if (timeMs >= range.startMs && timeMs < range.endMs) return true;
		}
		return false;
	}

	private isSentenceEndAt(timeMs: number): boolean {
		for (const end of this.timeline?.sentenceEnds ?? []) {
			if (timeMs >= end && timeMs < end + SENTENCE_END_WINDOW_MS) return true;
		}
		return false;
	}
}
