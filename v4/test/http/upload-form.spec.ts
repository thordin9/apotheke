import { expect, it } from "vitest";
import { formBody } from "../../src/http/form";

it("keeps repeated uploads in order for whole-batch validation", async () => {
	const data = new FormData();
	data.append("files[]", new Blob(["bad"]), "first.txt");
	data.append("files[]", new Blob(["good"]), "second.txt");
	const body = await formBody(new Request("https://example.test/", { method: "POST", body: data }));
	expect(body.files.map(([name, file]) => [name, file.name])).toEqual([
		["files[]", "first.txt"],
		["files[]", "second.txt"],
	]);
});
