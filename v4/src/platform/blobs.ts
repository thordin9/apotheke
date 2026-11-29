// The `Blobs` adapter (plan §3, §4): files, media and backups live in R2 hosted and in the disk
// bucket under `/data` self-host. The keys are the PHP app's, unchanged —
// `installations/<installation>/…` — so an existing bucket needs no migration and a backup ZIP
// contains the same names on both runtimes.
//
// The installation prefix is applied here, once, so no caller writes it and no caller can forget it.

/**
 * The installation every key is written under. Self-host and local dev are one installation per
 * process (`src/index.ts` builds the Durable Object from the same name); hosted resolves it per
 * request in S0.7. It is here rather than in the Worker entry because this file is what applies
 * the prefix: two spellings of it would be two key layouts.
 */
export const INSTALLATION_ID = "default";

export interface BlobOptions {
	/** `content-type` stored with the object, as the PHP `Files` layer does. */
	readonly contentType?: string;
}

/**
 * What `head()` answers: an object's size and its last change, without its bytes. `uploadedAt` is in
 * Unix **seconds**, which is the unit v3's cache busters hash (`BrandStore::modifiedAt()` is a Unix
 * time, and `filemtime()` is seconds); R2 reports milliseconds, so the adapter converts once, here.
 */
export interface BlobHead {
	readonly size: number;
	readonly uploadedAt: number;
}

export interface Blobs {
	get(key: string): Promise<ArrayBuffer | null>;
	put(key: string, body: ArrayBuffer | Uint8Array | string, options?: BlobOptions): Promise<void>;
	delete(key: string): Promise<void>;
	/**
	 * Every key under a prefix (without the installation prefix), for tests and housekeeping. The
	 * whole listing: R2 answers at most 1,000 keys per call, so the adapter pages until the bucket
	 * says there is nothing left. A caller who got a short list could not tell a small bucket from a
	 * truncated one (D210).
	 */
	list(prefix?: string): Promise<string[]>;
	/** Size and last change, or null when the key is not there. Added for the brand store's `?v=`. */
	head(key: string): Promise<BlobHead | null>;
}

export class R2Blobs implements Blobs {
	constructor(
		private readonly bucket: R2Bucket,
		private readonly installation: string,
	) {}

	private full(key: string): string {
		return `installations/${this.installation}/${key}`;
	}

	async get(key: string): Promise<ArrayBuffer | null> {
		const object = await this.bucket.get(this.full(key));
		return object === null ? null : object.arrayBuffer();
	}

	async put(key: string, body: ArrayBuffer | Uint8Array | string, options?: BlobOptions): Promise<void> {
		const init: R2PutOptions | undefined =
			options?.contentType === undefined ? undefined : { httpMetadata: { contentType: options.contentType } };
		await this.bucket.put(this.full(key), body, init);
	}

	async delete(key: string): Promise<void> {
		await this.bucket.delete(this.full(key));
	}

	async head(key: string): Promise<BlobHead | null> {
		const object = await this.bucket.head(this.full(key));
		if (object === null) {
			return null;
		}
		// `R2Object.uploaded` is a Date with millisecond precision; v3's modifiedAt is seconds.
		return { size: object.size, uploadedAt: Math.floor(object.uploaded.getTime() / 1000) };
	}

	async list(prefix = ""): Promise<string[]> {
		const full = this.full(prefix);
		const base = this.full("").length;
		const keys: string[] = [];
		let cursor: string | undefined;
		// `R2Objects.cursor` only means something while `truncated` is true, and R2 caps one page at
		// 1,000 keys whatever the caller asks for — v3 pages the same way in `StoredBackups::ids()`
		// and `::keysOf()`, and a listing that stopped at the first page would drop backups silently.
		do {
			const listed = await this.bucket.list({
				prefix: full,
				...(cursor === undefined ? {} : { cursor }),
			});
			for (const object of listed.objects) {
				keys.push(object.key.slice(base));
			}
			cursor = listed.truncated ? listed.cursor : undefined;
		} while (cursor !== undefined);
		return keys;
	}
}

/**
 * The same store, seen under one prefix — a `Blobs` whose keys are all inside `prefix`.
 *
 * There is one bucket: what v3 kept in a second root (`data/originals`) is a key prefix here, and a
 * view keeps that decision in one place instead of at every call site. Reads and writes both apply
 * the prefix, so a caller cannot half-apply it.
 */
export class PrefixedBlobs implements Blobs {
	constructor(
		private readonly inner: Blobs,
		private readonly prefix: string,
	) {}

	private full(key: string): string {
		return `${this.prefix}${key}`;
	}

	async get(key: string): Promise<ArrayBuffer | null> {
		return this.inner.get(this.full(key));
	}

	async put(key: string, body: ArrayBuffer | Uint8Array | string, options?: BlobOptions): Promise<void> {
		await this.inner.put(this.full(key), body, options);
	}

	async delete(key: string): Promise<void> {
		await this.inner.delete(this.full(key));
	}

	async head(key: string): Promise<BlobHead | null> {
		return this.inner.head(this.full(key));
	}

	async list(prefix = ""): Promise<string[]> {
		const keys = await this.inner.list(this.full(prefix));
		return keys.map((key) => key.slice(this.prefix.length));
	}
}

/** `prefixed(blobs, "originals/")`: the shorthand the backup writer uses. */
export const prefixed = (inner: Blobs, prefix: string): Blobs => new PrefixedBlobs(inner, prefix);
