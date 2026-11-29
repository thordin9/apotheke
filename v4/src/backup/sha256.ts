// SHA-256, incremental (plan §5 Phase 5 S2, D210's `store()`).
//
// `crypto.subtle.digest()` is one shot: it hashes a buffer it is handed and cannot be fed a stream.
// `store()` needs the digest of a zip it is *writing* — the parts go to the object store as they fill,
// so the whole file is never in memory to hand over. Hence this: FIPS 180-4's algorithm, which is
// small enough to read and is checked against `crypto.subtle` for every length that crosses a block
// boundary (`test/backup-writer.spec.ts`), rather than trusted because it is written down.
//
// `update()` takes bytes and `hex()` finishes. `update` twice with a split is the same as once with
// the join, which is the property the parts depend on.

const K = new Uint32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
	0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
	0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
	0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
	0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
	0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
	0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
	0xc67178f2,
]);

const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));

/** The hash of everything `update()` was given; `hex()` may be called once. */
export class Sha256 {
	private readonly h = new Uint32Array([
		0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
	]);
	private readonly block = new Uint8Array(64);
	private blockLength = 0;
	private total = 0;
	private readonly w = new Uint32Array(64);
	private finished = false;

	update(bytes: Uint8Array): this {
		if (this.finished) {
			throw new Error("Sha256: update after hex()");
		}
		this.total += bytes.length;
		let at = 0;
		if (this.blockLength > 0) {
			const take = Math.min(64 - this.blockLength, bytes.length);
			this.block.set(bytes.subarray(0, take), this.blockLength);
			this.blockLength += take;
			at = take;
			if (this.blockLength === 64) {
				this.compress(this.block, 0);
				this.blockLength = 0;
			}
		}
		while (at + 64 <= bytes.length) {
			this.compress(bytes, at);
			at += 64;
		}
		if (at < bytes.length) {
			this.block.set(bytes.subarray(at), 0);
			this.blockLength = bytes.length - at;
		}
		return this;
	}

	hex(): string {
		if (!this.finished) {
			const bits = this.total * 8;
			// 0x80, then zeros, then the length in bits as a 64-bit big-endian integer.
			const tail = new Uint8Array(this.blockLength < 56 ? 64 : 128);
			tail.set(this.block.subarray(0, this.blockLength), 0);
			tail[this.blockLength] = 0x80;
			const at = tail.length - 8;
			tail[at] = Math.floor(bits / 2 ** 56) & 0xff;
			tail[at + 1] = Math.floor(bits / 2 ** 48) & 0xff;
			tail[at + 2] = Math.floor(bits / 2 ** 40) & 0xff;
			tail[at + 3] = Math.floor(bits / 2 ** 32) & 0xff;
			tail[at + 4] = (bits >>> 24) & 0xff;
			tail[at + 5] = (bits >>> 16) & 0xff;
			tail[at + 6] = (bits >>> 8) & 0xff;
			tail[at + 7] = bits & 0xff;
			for (let i = 0; i < tail.length; i += 64) {
				this.compress(tail, i);
			}
			this.finished = true;
		}
		return [...this.h].map((word) => word.toString(16).padStart(8, "0")).join("");
	}

	private compress(bytes: Uint8Array, at: number): void {
		const w = this.w;
		for (let i = 0; i < 16; i += 1) {
			const j = at + i * 4;
			w[i] =
				((bytes[j] ?? 0) << 24) |
				((bytes[j + 1] ?? 0) << 16) |
				((bytes[j + 2] ?? 0) << 8) |
				(bytes[j + 3] ?? 0);
		}
		for (let i = 16; i < 64; i += 1) {
			const s0 = rotr(w[i - 15] ?? 0, 7) ^ rotr(w[i - 15] ?? 0, 18) ^ ((w[i - 15] ?? 0) >>> 3);
			const s1 = rotr(w[i - 2] ?? 0, 17) ^ rotr(w[i - 2] ?? 0, 19) ^ ((w[i - 2] ?? 0) >>> 10);
			w[i] = ((w[i - 16] ?? 0) + s0 + (w[i - 7] ?? 0) + s1) >>> 0;
		}
		let a = this.h[0] ?? 0;
		let b = this.h[1] ?? 0;
		let c = this.h[2] ?? 0;
		let d = this.h[3] ?? 0;
		let e = this.h[4] ?? 0;
		let f = this.h[5] ?? 0;
		let g = this.h[6] ?? 0;
		let h = this.h[7] ?? 0;
		for (let i = 0; i < 64; i += 1) {
			const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
			const ch = (e & f) ^ (~e & g);
			const t1 = (h + S1 + ch + (K[i] ?? 0) + (w[i] ?? 0)) >>> 0;
			const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
			const maj = (a & b) ^ (a & c) ^ (b & c);
			const t2 = (S0 + maj) >>> 0;
			h = g;
			g = f;
			f = e;
			e = (d + t1) >>> 0;
			d = c;
			c = b;
			b = a;
			a = (t1 + t2) >>> 0;
		}
		this.h[0] = ((this.h[0] ?? 0) + a) >>> 0;
		this.h[1] = ((this.h[1] ?? 0) + b) >>> 0;
		this.h[2] = ((this.h[2] ?? 0) + c) >>> 0;
		this.h[3] = ((this.h[3] ?? 0) + d) >>> 0;
		this.h[4] = ((this.h[4] ?? 0) + e) >>> 0;
		this.h[5] = ((this.h[5] ?? 0) + f) >>> 0;
		this.h[6] = ((this.h[6] ?? 0) + g) >>> 0;
		this.h[7] = ((this.h[7] ?? 0) + h) >>> 0;
	}
}

/** `hash('sha256', $bytes)`: the one-shot form, for a part already in memory. */
export const sha256Hex = (bytes: Uint8Array): string => new Sha256().update(bytes).hex();
