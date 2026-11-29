// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// `GET /api/v1/openapi.json` (plan §5 Phase 2, D206): v3's
// `modules/Core/Controllers/ApiController.php:24-30`, ported. It is the API's own contract, served to
// whoever asks: 200, `application/json; charset=utf-8`, and the document's bytes **unchanged** — no
// re-encoding, no re-serialising, no trimming to the operations that answer today. v3 serves the file
// with `file_get_contents()` and nothing else, and the document is already JSON (its own header says
// it is "written in YAML's JSON form"), so "unchanged" is a byte comparison, not a parse.
//
// Public, and it reads nothing: no session, no database, no settings row. The route's permission is
// `public` (`routes.generated.ts:88`) and the handler is the first in the tree that needs neither a
// query nor a cookie — which is why `test/http/chain.spec.ts` uses this path as its database-free
// `/api` route.
//
// The bytes come from `openapi.generated.ts`, produced by `scripts/gen-openapi.mjs` from
// `docs/api/openapi.yaml`; `npm run openapi:check` fails if the two disagree, and
// `test/http/openapi.spec.ts` hashes the served body against that file's own sha256.
//
// The document is also the oracle for the parity assertion: `tests/Modules/Core/OpenApiTest.php:23`
// checks that the documented operations and the routed ones are the same set in both directions, and
// that test is ported here rather than weakened to "every route is documented" — the other direction
// is the half that catches a document promising an operation nobody routed.

import type { Ctx } from "./http/filters";
import { OPENAPI_DOCUMENT } from "./openapi.generated";

/** `ApiController::openapi()`: the document, byte for byte, at the API's JSON content type. */
export const openapi = (_ctx: Ctx): Response =>
	new Response(OPENAPI_DOCUMENT, {
		status: 200,
		headers: { "Content-Type": "application/json; charset=utf-8" },
	});
