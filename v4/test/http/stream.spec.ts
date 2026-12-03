// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before the
// PHP app was retired.
//
// The streamed body (plan §5 Phase 5 S6b.1, D259/D262): `src/http/stream.ts`, carrying
// `tests/Modules/Core/StreamedResponseTest.php`'s two methods.
//
// v3's `StreamedResponse` is a class v4 does not have — a `Response` body is already a stream — so the
// cases carry its *properties*, one per method:
//
//   :19 testItCopiesTheResponseAndWritesTheChunksInOrder  → "the response it builds keeps its status
//        and headers, and writes the chunks in order": a `Response` over the stream keeps the status and
//        every header it was given, nothing is produced before the body is read (v3: "after-filters see
//        no body"), and the chunks arrive in the order the source yields them. v3's cookies have no
//        subject here: a `Response` does not carry them, the session does (S1.1).
//   :42 testTheOutputBufferIsPassedOnAsItFills            → "each chunk is handed over whole, one read
//        at a time": v3's output buffers merged small writes and flushed every `FLUSH` bytes; there is
//        no buffer here, so what the case can pin is the stronger property — one yielded chunk is one
//        read, never merged and never split, and the sequence is pulled, not drained.
//
// `done` is v4's addition (it deletes what was streamed from): it runs once, on the end, on a cancel
// and on a failed read, which is what S6b.1's temporary objects rely on.

import { describe, expect, it } from "vitest";
import { streamOf } from "../../src/http/stream";

const bytes = (...values: readonly number[]): Uint8Array => new Uint8Array(values);

/** Everything a `Response`'s body hands over, read, in order. */
const drain = async (stream: ReadableStream<Uint8Array>): Promise<Uint8Array[]> => {
	const reader = stream.getReader();
	const out: Uint8Array[] = [];
	for (;;) {
		const next = await reader.read();
		if (next.done === true) {
			return out;
		}
		out.push(next.value);
	}
};

describe("the streamed body", () => {
	it("the response it builds keeps its status and headers, and writes the chunks in order", async () => {
		// v3 `:19`: the copy keeps the status and every header, and the chunks are written when it is
		// sent. What v4 can promise is the same: a `Response` over the stream keeps the status and every
		// header, and the chunks arrive in order. Workerd may pull one chunk before the first read
		// (the stream's look-ahead), so at most one is produced up front — never the whole body.
		let produced = 0;
		const chunks = (async function* () {
			for (const value of [bytes(120), bytes(121, 122)]) {
				produced += 1;
				yield value;
			}
		})();
		const response = new Response(streamOf(chunks), {
			status: 201,
			headers: { "Content-Type": "text/csv; charset=utf-8", "X-One": "a, b" },
		});

		expect(response.status).toBe(201);
		expect(response.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
		expect(response.headers.get("X-One")).toBe("a, b");
		expect(produced).toBeLessThanOrEqual(1);
		expect(await drain(response.body as ReadableStream<Uint8Array>)).toEqual([bytes(120), bytes(121, 122)]);
		expect(produced).toBe(2);
	});

	it("each chunk is handed over whole, one read at a time", async () => {
		// v3 `:42`: ten 20,000-byte chunks, the buffer flushed on the way. v4 has no buffer to flush, so
		// the case pins what replaces it: every read is exactly one yielded chunk — the 20,000-byte unit
		// survives, the merging does not exist — and the source is pulled once per read.
		const chunk = new Uint8Array(20_000).fill(99);
		let pulled = 0;
		const chunks = (async function* () {
			for (let i = 0; i < 10; i += 1) {
				pulled += 1;
				yield chunk;
			}
		})();
		const reader = streamOf(chunks).getReader();
		for (let i = 0; i < 10; i += 1) {
			const next = await reader.read();
			expect(next.done).toBe(false);
			// One yielded chunk is one read: 20,000 bytes in, 20,000 bytes out, never merged.
			expect(next.value?.length).toBe(20_000);
			// At most one chunk is pulled ahead of the read that asked for it.
			expect(pulled).toBeGreaterThanOrEqual(i + 1);
			expect(pulled).toBeLessThanOrEqual(i + 2);
		}
		expect((await reader.read()).done).toBe(true);
		expect(pulled).toBe(10);
	});

	it("done runs once, when the stream ends", async () => {
		let runs = 0;
		const stream = streamOf(
			(async function* () {
				yield bytes(1);
			})(),
			{
				done: () => {
					runs += 1;
				},
			},
		);
		await drain(stream);
		expect(runs).toBe(1);
	});

	it("done runs once, when the consumer cancels", async () => {
		let runs = 0;
		let closed = false;
		const stream = streamOf(
			(async function* () {
				try {
					yield bytes(1);
					yield bytes(2);
				} finally {
					closed = true;
				}
			})(),
			{
				done: () => {
					runs += 1;
				},
			},
		);
		const reader = stream.getReader();
		await reader.read();
		await reader.cancel();
		expect(runs).toBe(1);
		expect(closed).toBe(true);
	});

	it("a failed read fails the body, and done still runs", async () => {
		let runs = 0;
		const stream = streamOf(
			(async function* () {
				yield bytes(1);
				throw new Error("the spooled archive is gone");
			})(),
			{
				done: () => {
					runs += 1;
				},
			},
		);
		const reader = stream.getReader();
		expect((await reader.read()).value).toEqual(bytes(1));
		await expect(reader.read()).rejects.toThrowError("the spooled archive is gone");
		expect(runs).toBe(1);
	});
});
