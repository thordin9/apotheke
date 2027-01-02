import { expect, it } from "vitest";
import { cleanSvg } from "../../src/brand/logo";

it("keeps local SVG shapes and strips active content, external resources and foreign namespaces", () => {
	const svg = cleanSvg(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" onload="bad()">
 <defs><circle id="ok" cx="4" cy="5" r="3"/></defs>
 <use href="#ok"/><use href="https://invalid.example/path"/>
 <script>bad()</script><path d="M1 1" style="color:red" fill="url(https://invalid.example)"/>
 <g xmlns="urn:other"><text>bad()</text></g><title>Fruit &amp; veg</title></svg>`);
	expect(svg).toContain('<circle id="ok"');
	expect(svg).toContain('href="#ok"');
	expect(svg).toContain("Fruit &amp; veg");
	expect(svg).not.toMatch(/bad|script|invalid|onload|style=/);
});
it("refuses malformed SVG, missing dimensions and document declarations", () => {
	for (const bad of [
		"<svg/>",
		"<svg width='10' height='20'>",
		"<!DOCTYPE svg><svg viewBox='0 0 4 4'/>",
		"<html/>",
	])
		expect(() => cleanSvg(bad)).toThrow();
});
