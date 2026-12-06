/**
 * The percentile the p95 harness reports with, and the only implementation of it (P7.5, D556).
 *
 * It lives as plain JavaScript because two very different callers need the same numbers: the harness
 * (`scripts/p95-harness.mjs`, a Node process booting PHP and workerd) and the CI self-test
 * (`test/perf/percentile.spec.ts`, inside workerd). A TypeScript copy for the spec and a JavaScript
 * copy for the harness would be two implementations of the number the merge evidence rests on.
 *
 * Nearest rank, no interpolation: the sample is sorted ascending and the answer is the value at
 * position `ceil(p/100 * n)`, counting from 1 (index `ceil(p/100 * n) - 1` from 0), clamped to the
 * last sample. A p95 of 40 ms therefore means 95% of the requests were at or below 40 ms, and the
 * number is always one of the measured values — never one between two of them.
 */

export class PercentileError extends Error {}

/**
 * @param {number[]} samples measured values, in any order
 * @param {number} p the percentile, 0 < p <= 100
 * @returns {number}
 */
export const percentile = (samples, p) => {
	if (!Number.isFinite(p) || p <= 0 || p > 100) {
		throw new PercentileError(`a percentile must be in (0, 100], got ${String(p)}`);
	}
	if (samples.length === 0) {
		throw new PercentileError("an empty sample has no percentile");
	}
	const sorted = [...samples].sort((a, b) => a - b);
	const rank = Math.ceil((p / 100) * sorted.length);
	const index = Math.min(Math.max(rank, 1), sorted.length) - 1;
	return sorted[index];
};

/**
 * The four numbers the harness reports per page per side.
 *
 * @param {number[]} samples
 * @returns {{ p50: number, p95: number, min: number, max: number }}
 */
export const summary = (samples) => ({
	p50: percentile(samples, 50),
	p95: percentile(samples, 95),
	min: Math.min(...samples),
	max: Math.max(...samples),
});
