/** The declarations the TypeScript self-test reads; the implementation is `percentile.mjs`. */
export declare class PercentileError extends Error {}
export declare const percentile: (samples: number[], p: number) => number;
export declare const summary: (samples: number[]) => { p50: number; p95: number; min: number; max: number };
