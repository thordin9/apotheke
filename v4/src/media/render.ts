import { env } from "cloudflare:workers";
import { UserError } from "../auth/users";
import { jpegSize } from "../backup/restore-media";
import type { Blobs } from "../platform/blobs";
import { originalType } from "./original";

export type Options = Readonly<Record<string, unknown>>;
export const supportedPhotos = ["image/jpeg", "image/png", "image/webp"];

export async function render(bytes: Uint8Array, transform: ImageTransform, options: ImageOutputOptions) {
	try {
		const input = env.IMAGES.input(new Response(bytes).body as ReadableStream<Uint8Array>);
		const result = await input.transform(transform).output(options);
		return new Uint8Array(await result.response().arrayBuffer());
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === 9412)
			throw new UserError("Choose a valid photo.", 422);
		throw error;
	}
}

export async function storePhoto(
	store: Blobs,
	name: string,
	bytes: Uint8Array,
	settings: Options,
	written: string[],
) {
	const ext = originalType(bytes);
	if (!ext) throw new UserError("Choose a valid photo.", 422);
	const stem = name.slice(0, 32);
	const original = stem + crypto.randomUUID().replaceAll("-", "") + "." + ext;
	const resize = async (size: number) => {
		const output = await render(
			bytes,
			{ width: size, height: size, fit: "scale-down" },
			{ format: "image/jpeg", quality: Number(settings.jpeg_quality ?? 82), background: "#ffffff" },
		);
		if (originalType(output) !== "jpg") throw new UserError("The photo could not be processed.", 422);
		return output;
	};
	// Browser-facing keys only ever hold re-encoded pixels. Camera bytes stay private.
	const full = await resize(Number(settings.image_full_max ?? 2000));
	const thumbSize = Number(settings.image_thumb_max ?? 480);
	const dims = jpegSize(full);
	const thumb = dims && Math.max(dims.width, dims.height) <= thumbSize ? full : await resize(thumbSize);
	const put = async (key: string, data: string | Uint8Array) => {
		await store.put(key, data);
		written.push(key);
	};
	await put("originals/map/" + stem, original);
	await put("originals/" + original, bytes);
	await put("images/" + name, full);
	await put("thumbs/" + name, thumb);
}
