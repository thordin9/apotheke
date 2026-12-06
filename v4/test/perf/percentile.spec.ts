import { describe, expect, it } from "vitest";
import { PercentileError, percentile, summary } from "./percentile.mjs";

// The percentile function the p95 harness reports with (P7.5, D556). The harness itself is one-shot
// merge evidence and never runs on a shared runner, so what CI keeps is this: the arithmetic that
// turns measurements into the numbers the merge decision reads. Each case is named for the property
// it pins, and the cases are chosen so a changed definition - interpolated percentiles, a rank off by
// one, a missing bound - fails one of them rather than moving the table quietly.

describe("percentile", () => {
	it("a single sample is its own p50 and p95", () => {
		expect(percentile([17], 50)).toBe(17);
		expect(percentile([17], 95)).toBe(17);
	});

	it("1..100 reads p50 as 50 and p95 as 95", () => {
		const samples = Array.from({ length: 100 }, (_, i) => i + 1);
		expect(percentile(samples, 50)).toBe(50);
		expect(percentile(samples, 95)).toBe(95);
	});

	it("1..20 reads p95 as 19 - nearest rank, not interpolation", () => {
		// ceil(0.95 * 20) = 19, so the answer is the 19th smallest of 1..20. An interpolating
		// percentile would answer 19.05, and a rank counted from 0 would answer 20.
		const samples = Array.from({ length: 20 }, (_, i) => i + 1);
		expect(percentile(samples, 95)).toBe(19);
	});

	it("sorts an unsorted sample before taking the rank", () => {
		expect(percentile([40, 10, 30, 20], 50)).toBe(20);
		expect(percentile([40, 10, 30, 20], 95)).toBe(40);
	});

	it("an even count takes the lower-middle value at p50", () => {
		// ceil(0.5 * 4) = 2, the second of four - the definition's own choice, not an average.
		expect(percentile([1, 2, 3, 4], 50)).toBe(2);
	});

	it("two samples: p95 is the larger, because the rank saturates at n", () => {
		expect(percentile([5, 9], 95)).toBe(9);
	});

	it("refuses an empty sample by name", () => {
		expect(() => percentile([], 95)).toThrow(PercentileError);
		expect(() => percentile([], 95)).toThrow("an empty sample has no percentile");
	});

	it("refuses a percentile outside (0, 100]", () => {
		expect(() => percentile([1, 2], 0)).toThrow(PercentileError);
		expect(() => percentile([1, 2], 101)).toThrow(PercentileError);
	});

	it("summary reports the p50, the p95 and the two extremes", () => {
		expect(summary([4, 1, 3, 2])).toEqual({ p50: 2, p95: 4, min: 1, max: 4 });
	});
});
