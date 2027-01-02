/// <reference types="@cloudflare/vitest-pool-workers/types" />

// Only the test pool supplies the second installation used by the restore test.
import type { Env as ApothekeEnv } from "../src/env";

declare global {
	namespace Cloudflare {
		interface Env extends ApothekeEnv {
			RESTORE_DB: D1Database;
			RESTORE_BLOBS: R2Bucket;
		}
	}
}
