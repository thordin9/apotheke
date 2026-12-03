// The streamed body (plan §5 Phase 5 S6b.1, D259): v3's `StreamedResponse`, reduced to the one thing
// v4 still has to say about it.
//
// v3's class (`modules/Core/Http/StreamedResponse.php:30-66`, read at `5d65939e^`) is a copy of a
// `Response` whose body is empty and whose chunks are echoed later by `sendBody()`, flushing every
// `FLUSH = 65536` bytes. In a Worker a `Response` body *is* a stream: there is no output buffer, no
// `echo`, nothing to flush, and no copy to make — so the class has no v4 subject. What survives is the
// property: headers fixed before the first byte, and a body produced chunk by chunk as the runtime
// asks for it.
//
// `streamOf()` is that property and nothing else: it turns an async sequence of bytes into a
// `ReadableStream` that pulls one chunk per request for data, reports a failed read as a failed body,
// and runs `done` exactly once — when the last chunk has been handed over, when the consumer cancels,
// or when a read fails. `done` is how a caller deletes what it streamed from (S6b.1's temporary
// parts); it is not a place to put anything that must not run on cancellation.

/** What to do when the stream ends, whoever ends it. Runs once. */
export interface StreamEnd {
	readonly done?: () => Promise<void> | void;
}

/**
 * A `ReadableStream` over `chunks`, pulled one at a time.
 *
 * There is no buffering here on purpose: the sequence is read at the speed the consumer reads, so a
 * body larger than memory is served by producing it, not by holding it (D262's other half). A chunk
 * the sequence yields is one chunk the consumer sees — v3's `sendBody()` could not promise that
 * because its output buffer merged small writes; here nothing merges them.
 */
export const streamOf = (
	chunks: AsyncIterable<Uint8Array>,
	end: StreamEnd = {},
): ReadableStream<Uint8Array> => {
	const source = chunks[Symbol.asyncIterator]();
	let ended = false;
	const finish = async (): Promise<void> => {
		if (ended) {
			return;
		}
		ended = true;
		await end.done?.();
	};

	return new ReadableStream<Uint8Array>({
		async pull(controller): Promise<void> {
			try {
				const next = await source.next();
				if (next.done === true) {
					controller.close();
					await finish();
					return;
				}
				controller.enqueue(next.value);
			} catch (error) {
				await finish();
				controller.error(error);
			}
		},
		async cancel(): Promise<void> {
			await source.return?.(undefined);
			await finish();
		},
	});
};
