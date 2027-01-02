// Closed grammar for one-page, uncompressed ASCII text documents. Consume every byte;
// do not fall back to a permissive reader's xref repair or unknown dictionary handling.
export function passivePdf(bytes: Uint8Array): boolean {
	if (bytes.length > 1024 * 1024 || bytes.some((b) => b !== 10 && b !== 13 && (b < 32 || b > 126)))
		return false;
	const text = new TextDecoder().decode(bytes);
	const header = /^%PDF-1\.[4-7]\r?\n/.exec(text);
	if (!header) return false;
	let pos = header[0].length;
	const offsets = [0];
	const objects = [""];
	for (let id = 1; id <= 5; id++) {
		const start = `${id} 0 obj`;
		if (!text.startsWith(start, pos)) return false;
		offsets.push(pos);
		const end = text.indexOf("endobj", pos + start.length);
		if (end < 0) return false;
		objects.push(text.slice(pos + start.length, end).trim());
		pos = end + 6;
		if (text[pos] === "\r") pos++;
		if (text[pos++] !== "\n") return false;
	}
	const trailer = text.slice(pos);
	const xref = offsets
		.map((off, i) => `${String(off).padStart(10, "0")} ${i ? "00000 n" : "65535 f"} `)
		.join("\n");
	if (trailer !== `xref\n0 6\n${xref}\ntrailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${pos}\n%%EOF\n`)
		return false;
	if (
		!/^<<\s*\/Type\s+\/Catalog\s+\/Pages\s+2 0 R\s*>>$/.test(objects[1] ?? "") ||
		!/^<<\s*\/Type\s+\/Pages\s+\/Kids\s*\[3 0 R\]\s*\/Count\s+1\s*>>$/.test(objects[2] ?? "") ||
		!/^<<\s*\/Type\s+\/Page\s+\/Parent\s+2 0 R\s+\/MediaBox\s*\[0 0 [1-9]\d{0,3} [1-9]\d{0,3}\]\s*\/Resources\s*<<\s*\/Font\s*<<\s*\/F1\s+4 0 R\s*>>\s*>>\s*\/Contents\s+5 0 R\s*>>$/.test(
			objects[3] ?? "",
		) ||
		!/^<<\s*\/Type\s+\/Font\s+\/Subtype\s+\/Type1\s+\/BaseFont\s+\/(Helvetica|Courier|Times-Roman)\s*>>$/.test(
			objects[4] ?? "",
		)
	)
		return false;
	const stream = /^<<\s*\/Length\s+(\d{1,7})\s*>>\s*stream\r?\n([\s\S]*)\r?\nendstream$/.exec(
		objects[5] ?? "",
	);
	const commands = stream?.[2];
	if (!stream || !commands || Number(stream[1]) !== commands.length) return false;
	return /^BT\s+\/F1\s+[1-9]\d?\s+Tf(?:\s+-?\d{1,4}\s+-?\d{1,4}\s+Td\s+\([A-Za-z0-9 .,;:!?'-]{0,1024}\)\s+Tj)+\s+ET$/.test(
		commands,
	);
}
