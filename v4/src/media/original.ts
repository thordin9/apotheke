import { jpegSize, sniff } from "../backup/restore-media";
import { crc32 } from "../backup/zip";

const tag = (bytes: Uint8Array, at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));

// Verify segment boundaries through the last entropy scan, not just the dimensions in the frame header.
const jpeg = (bytes: Uint8Array): boolean => {
	if (!jpegSize(bytes)) return false;
	let at = 2,
		scan = false,
		scanned = false;
	while (at < bytes.length) {
		if (scan) {
			const next = bytes.indexOf(255, at);
			if (next < 0) return false;
			at = next;
		}
		if (bytes[at++] !== 255) return false;
		while (bytes[at] === 255) at++;
		const marker = bytes[at++];
		if (marker === undefined) return false;
		if (scan && (marker === 0 || (marker >= 208 && marker <= 215))) continue;
		scan = false;
		if (marker === 217) return scanned && at === bytes.length;
		if (marker < 192 || marker === 216 || (marker >= 208 && marker <= 215) || at + 2 > bytes.length)
			return false;
		const length = (bytes[at] ?? 0) * 256 + (bytes[at + 1] ?? 0);
		if (length < 2 || at + length > bytes.length) return false;
		if (marker === 218) {
			const channels = bytes[at + 2] ?? 0;
			if (
				!channels ||
				length !== 6 + 2 * channels ||
				at + length >= bytes.length ||
				(bytes[at + length] === 255 && bytes[at + length + 1] !== 0)
			)
				return false;
			scan = true;
			scanned = true;
		}
		at += length;
	}
	return false;
};
// Check the PNG container without inflating pixels: bounded chunks, CRCs, header, data and exact end.
const png = (bytes: Uint8Array): boolean => {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let data = false;
	for (let at = 8; at + 12 <= bytes.length; ) {
		const len = view.getUint32(at);
		const end = at + 8 + len;
		if (end + 4 > bytes.length || crc32(0, bytes.subarray(at + 4, end)) !== view.getUint32(end)) return false;
		const kind = tag(bytes, at + 4);
		if (at === 8 && kind !== "IHDR") return false;
		if (kind === "IHDR" && (at !== 8 || len !== 13 || !view.getUint32(at + 8) || !view.getUint32(at + 12)))
			return false;
		if (kind === "IDAT" && len > 0) data = true;
		if (kind === "IEND") return data && len === 0 && end + 4 === bytes.length;
		at = end + 4;
	}
	return false;
};

// Simple still WebP: accept one complete VP8 or VP8L chunk. Extended/animated containers stay unsupported.
const webp = (bytes: Uint8Array): boolean => {
	if (bytes.length < 25) return false;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const size = view.getUint32(16, true);
	if (view.getUint32(4, true) !== bytes.length - 8 || 20 + size + (size % 2) !== bytes.length) return false;
	if (tag(bytes, 12) === "VP8L")
		return size > 5 && bytes[20] === 0x2f && view.getUint32(21, true) >>> 29 === 0;
	return (
		tag(bytes, 12) === "VP8 " &&
		size > 10 &&
		(view.getUint8(20) & 1) === 0 &&
		bytes[23] === 0x9d &&
		bytes[24] === 1 &&
		bytes[25] === 0x2a &&
		(view.getUint16(26, true) & 16383) > 0 &&
		(view.getUint16(28, true) & 16383) > 0
	);
};
export const originalType = (bytes: Uint8Array) => {
	switch (sniff(bytes)) {
		case "jpg":
			return jpeg(bytes) ? "jpg" : null;
		case "png":
			return png(bytes) ? "png" : null;
		case "webp":
			return webp(bytes) ? "webp" : null;
		default:
			return null;
	}
};
