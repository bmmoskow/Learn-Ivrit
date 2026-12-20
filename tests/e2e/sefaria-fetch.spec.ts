import { test, expect } from '@playwright/test';
import type { SupabaseClient } from '@supabase/supabase-js';
import { resolveBackend } from '../setup/fixtureBackend';
import { makeAdmin, sefariaRowPresent, deleteCacheRows } from './support/translationRoundtrip';

// e2e suite (REAL backend, REAL Sefaria): the sefaria-fetch EDGE FUNCTION contract.
//
// WHY THIS LIVES HERE (and is NOT a duplicate of translation-roundtrip):
//   • translation-roundtrip.spec.ts drives the Bible input through the UI and
//     proves the sefaria_cache is POPULATED then REUSED across actors — but only
//     ever for VALID chapters, and only via the browser.
//   • Nothing exercises the endpoint's own contract: that a VALID reference
//     returns real Hebrew and gets cached, and that a BAD reference — which
//     Sefaria answers with HTTP 200 + an { error } body, not a non-2xx — is
//     turned into a 404 and is NOT cached (the poison guard from #370). That is
//     a server-side contract, so it's tested against the function directly (via
//     the APIRequestContext with the anon key, exactly as the client calls it),
//     not through the UI.
//
// No skips (repo convention): if the service-role backend isn't configured,
// makeAdmin / resolveServiceRoleKey throw and the suite fails loudly (red).
//
// NOTE: the 404 case asserts behaviour added in #370; it passes once that guard
// is deployed to the test project (CI deploys functions on promotion). The 502
// "valid ref, empty he" path isn't reproducible on demand against real Sefaria,
// so it stays covered by the sefaria-fetch config unit tests.

let admin!: SupabaseClient;
let url!: string;
let anon!: string;

test.beforeAll(() => {
  admin = makeAdmin();
  ({ url, anon } = resolveBackend());
});

function fetchReference(
  request: import('@playwright/test').APIRequestContext,
  reference: string,
) {
  return request.get(`${url}/functions/v1/sefaria-fetch?reference=${encodeURIComponent(reference)}`, {
    // Mirror the client: it authenticates to the function with the anon key.
    headers: { Authorization: `Bearer ${anon}`, apikey: anon },
  });
}

// Pick references that the roundtrip spec does NOT use (it uses Genesis.1 and
// II Chronicles.36), so the two files never fight over cache state.
const VALID_REFERENCE = 'Ruth.1'; // a real, short, otherwise-unused chapter
const BAD_REFERENCE = 'Genesis.999'; // past the end of Genesis (50 chapters)

test.describe('sefaria-fetch edge function contract', () => {
  test.beforeEach(async () => {
    // Start from a clean slate so "a row appeared" / "no row" are meaningful,
    // and don't leave rows behind on a shared backend.
    await deleteCacheRows(admin, { reference: VALID_REFERENCE });
    await deleteCacheRows(admin, { reference: BAD_REFERENCE });
  });

  test.afterEach(async () => {
    await deleteCacheRows(admin, { reference: VALID_REFERENCE });
    await deleteCacheRows(admin, { reference: BAD_REFERENCE });
  });

  test('a valid reference returns real Hebrew and is cached', async ({ request }) => {
    const res = await fetchReference(request, VALID_REFERENCE);
    expect(res.status()).toBe(200);

    const body = (await res.json()) as { he?: unknown };
    const hebrew = Array.isArray(body.he) ? body.he.flat(Infinity).join(' ') : String(body.he ?? '');
    // Contains at least one Hebrew-block character — i.e. a real passage, not an
    // empty/error body.
    expect(hebrew).toMatch(/[֐-׿]/);

    // The successful fetch is written to the shared cache.
    await expect
      .poll(() => sefariaRowPresent(admin, VALID_REFERENCE), { timeout: 15000 })
      .toBe(true);
  });

  test('a bad reference returns 404 and is NOT cached (poison guard, #370)', async ({
    request,
  }) => {
    const res = await fetchReference(request, BAD_REFERENCE);
    // Sefaria replies 200 + { error } for an out-of-range chapter; the function
    // translates that into a 404 (the ref genuinely doesn't exist) instead of a
    // silent blank.
    expect(res.status()).toBe(404);

    // Crucially, the error/empty body must never enter the shared cache — give
    // any (incorrect) async insert a moment to show up, then assert it didn't.
    await expect
      .poll(() => sefariaRowPresent(admin, BAD_REFERENCE), { timeout: 5000 })
      .toBe(false);
  });
});
