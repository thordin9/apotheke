// An in-memory `Blobs` for the specs that write media (S3e, D276).
//
// The real adapter (`R2Blobs`) needs the test bucket; a media restore writes a handful of small
// objects and the *bytes* are what the case compares, so a map is a better witness than a bucket: a
// case can read back exactly what was written and nothing else can be in it.
//
// `failAfter(n)` is how a failure is injected without a hook in the code under test: the first `n`
// writes succeed and the next one throws. `onPut`/`onDelete` let a case observe the order — that the
// map is written only after the rows, that the deletes run while the fence is still held.

import type { BlobHead, Blobs } from "../../src/platform/blobs";

export interface PutRecord {
	readonly key: string;
	readonly bytes: Uint8Array;
}

export class MemoryBlobs implements Blobs {
	readonly objects = new Map<string, Uint8Array>();
	readonly puts: PutRecord[] = [];
	readonly deletes: string[] = [];
	/** Every key `get` was asked for, so a case can assert a read never happened (S2.2a). */
	readonly gets: string[] = [];
	/** Every key `head` was asked for, in order. */
	readonly heads: string[] = [];
	/**
	 * What `head()` reports as `uploadedAt` (Unix seconds). 0 by default; a media case sets the second
	 * the capture pinned, so the ETag is compared digit for digit (S2.2a).
	 */
	uploadedAt = 0;
	private writes = 0;
	private readonly breakAfter: number | null;
	/** Runs before the write; throwing is the injected failure. */
	onPut: ((key: string, bytes: Uint8Array) => Promise<void>) | null = null;
	/** Runs before the delete. */
	onDelete: ((key: string) => Promise<void>) | null = null;

	constructor(options: { readonly failAfter?: number | null } = {}) {
		this.breakAfter = options.failAfter ?? null;
	}

	async get(key: string): Promise<ArrayBuffer | null> {
		this.gets.push(key);
		const bytes = this.objects.get(key);
		if (bytes === undefined) {
			return null;
		}
		return bytes.slice().buffer;
	}

	async put(key: string, body: ArrayBuffer | Uint8Array | string): Promise<void> {
		await this.write(key, body);
	}

	async putIf(key: string, body: ArrayBuffer | Uint8Array | string, etag: string | null): Promise<boolean> {
		// `null` is "only when absent"; a named etag is not used by the media path.
		if (etag === null && this.objects.has(key)) {
			return false;
		}
		await this.write(key, body);
		return true;
	}

	async delete(key: string): Promise<void> {
		if (this.onDelete !== null) {
			await this.onDelete(key);
		}
		this.deletes.push(key);
		this.objects.delete(key);
	}

	async list(prefix = ""): Promise<string[]> {
		return [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
	}

	async head(key: string): Promise<BlobHead | null> {
		this.heads.push(key);
		const bytes = this.objects.get(key);
		return bytes === undefined ? null : { size: bytes.length, uploadedAt: this.uploadedAt, etag: `"${key}"` };
	}

	/** The bytes a key holds, as text, for a case that compares a pointer. */
	text(key: string): string | null {
		const bytes = this.objects.get(key);
		return bytes === undefined ? null : new TextDecoder().decode(bytes);
	}

	private async write(key: string, body: ArrayBuffer | Uint8Array | string): Promise<void> {
		const bytes =
			typeof body === "string"
				? new TextEncoder().encode(body)
				: body instanceof Uint8Array
					? body.slice()
					: new Uint8Array(body.slice(0));
		if (this.onPut !== null) {
			await this.onPut(key, bytes);
		}
		this.writes += 1;
		if (this.breakAfter !== null && this.writes > this.breakAfter) {
			throw new Error("the store refused the write");
		}
		this.objects.set(key, bytes);
		this.puts.push({ key, bytes });
	}
}
