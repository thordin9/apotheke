import qr from "nayuki-qr-code-generator";
import { e } from "../html/escape";

// Match v3's mask choice for existing labels. It scores runs, squares and balance
// (rules 1, 2 and 4) and breaks ties in favour of the lower mask.
function penalty(code: qr.QrCode) {
	const n = code.size;
	let score = 0,
		dark = 0;
	for (let y = 0; y < n; y++) {
		let row = 1,
			col = 1;
		for (let x = 0; x < n; x++) {
			const c = code.getModule(x, y);
			if (c) dark++;
			if (x > 0) {
				row = c === code.getModule(x - 1, y) ? row + 1 : 1;
				col = code.getModule(y, x) === code.getModule(y, x - 1) ? col + 1 : 1;
				for (const run of [row, col]) score += run === 5 ? 3 : run > 5 ? 1 : 0;
			}
			if (
				x > 0 &&
				y > 0 &&
				c === code.getModule(x - 1, y) &&
				c === code.getModule(x, y - 1) &&
				c === code.getModule(x - 1, y - 1)
			)
				score += 3;
		}
	}
	return score + 10 * Math.max(0, Math.ceil(Math.abs(dark * 20 - n * n * 10) / (n * n)) - 1);
}

export function labelQr(url: string, title: string) {
	const segments = [qr.QrSegment.makeBytes(Array.from(new TextEncoder().encode(url)))];
	const encode = (mask: number) =>
		qr.QrCode.encodeSegments(segments, qr.QrCode.Ecc.MEDIUM, 1, 40, mask, false);
	let best = encode(0),
		low = penalty(best);
	for (let mask = 1; mask < 8; mask++) {
		const candidate = encode(mask);
		const score = penalty(candidate);
		if (score < low) {
			low = score;
			best = candidate;
		}
	}
	const size = best.size + 8;
	let path = "";
	for (let y = 0; y < best.size; y++)
		for (let x = 0; x < best.size; x++)
			if (best.getModule(x, y)) path += "M" + (x + 4) + "," + (y + 4) + "h1v1h-1z";
	return `<svg class="qr" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" role="img" aria-label="QR code for ${e(title)}"><rect width="100%" height="100%" fill="#fff"/><path fill="#000" d="${path}"/></svg>`;
}
