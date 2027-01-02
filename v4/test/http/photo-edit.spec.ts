import { expect, it } from "vitest";
import { crop, ordered } from "../../src/media/photo-edit";

it("orders only a full permutation of the selected item's photos", () => {
	const photos = [{ id: 7 }, { id: 5 }, { id: 9 }];
	expect(ordered(photos, [9, 7, 5])).toEqual([photos[2], photos[0], photos[1]]);
	for (const ids of [[7, 9], [7, 5, 5], [7, 9, 1], []])
		expect(() => ordered(photos, ids)).toThrow("not the list");
});
it("measures fractions after rotation and rejects invalid or unchanged crops", () => {
	const plan = (values: Record<string, string>) => crop(new Map(Object.entries(values)), 800, 600);
	expect(plan({ rotate: "90", crop_x: "25", crop_w: "50", crop_h: "30" })).toEqual({
		rotate: 90,
		trim: { left: 150, top: 0, width: 300, height: 240 },
	});
	expect(() => plan({})).toThrow("Nothing to change");
	expect(() => plan({ rotate: "-1" })).toThrow("90°");
	expect(() => plan({ crop_y: "2" })).toThrow("outside");
	expect(() => plan({ crop_w: "1" })).toThrow("too small");
	expect(() => plan({ crop_h: "NaN" })).toThrow("outside");
});
