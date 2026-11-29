import { test } from '@playwright/test';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  makeAdmin,
  pasteMode,
  urlMode,
  bibleMode,
  probeFixture,
  runCacheRoundtrip,
  type ActorSpec,
} from './support/cacheRoundtrip';

// Cross-actor cache roundtrip — USER-INITIATED. An authenticated USER populates
// the caches; then a SECOND authenticated user and finally a GUEST reuse them:
//
//     user1  →  user2  →  guest
//   (populate) (reuse)   (reuse)
//
// Real backend, real Gemini. All the work lives in the shared harness
// (tests/e2e/support/cacheRoundtrip.ts); this file only pins the ordered actor
// list and the modes. The mirror scenario (guest-initiated) swaps the order.
//
// The GUEST step is the one that exercises #327/#328 (a guest reading another
// user's cached translation + definition — blocked by RLS before those PRs). The
// user2 step proves a genuinely different account reuses the cache.

const ACTORS: ActorSpec[] = [
  { kind: 'authenticated', identity: 'user1' },
  { kind: 'authenticated', identity: 'user2' },
  { kind: 'guest' },
];

let admin: SupabaseClient | null = null;
let setupSkip = '';
let fixtureReachable = false;
let fixtureSkip = '';

test.beforeAll(async () => {
  try {
    admin = makeAdmin();
  } catch (err) {
    setupSkip = `backend/service-role not configured: ${(err as Error).message}`;
    return;
  }
  const probe = await probeFixture();
  fixtureReachable = probe.reachable;
  fixtureSkip = probe.skipReason;
});

test.describe('Cache roundtrip — user-initiated (user1 → user2 → guest)', () => {
  test('paste (translation_cache)', async ({ browser }) => {
    test.skip(!admin, setupSkip || 'admin not configured');
    test.setTimeout(240_000); // three actors, several real-Gemini loads
    await runCacheRoundtrip(browser, admin!, pasteMode(), ACTORS);
  });

  test('url (sefaria_cache content + translation_cache)', async ({ browser }) => {
    test.skip(!admin, setupSkip || 'admin not configured');
    test.skip(!fixtureReachable, fixtureSkip || 'fixture not reachable');
    test.setTimeout(240_000);
    await runCacheRoundtrip(browser, admin!, urlMode(), ACTORS);
  });

  // Bible exercises a DIFFERENT cache (sefaria_cache full-translation shortcut via
  // the sefaria-fetch endpoint). Skip-guarded behind RUN_BIBLE_ROUNDTRIP until the
  // exact Bible render/click + Sefaria determinism are validated on a live run.
  test('bible (sefaria_cache shortcut)', async ({ browser }) => {
    test.skip(!admin, setupSkip || 'admin not configured');
    test.skip(!process.env.RUN_BIBLE_ROUNDTRIP, 'bible roundtrip gated by RUN_BIBLE_ROUNDTRIP (needs live validation)');
    test.setTimeout(240_000);
    await runCacheRoundtrip(browser, admin!, bibleMode(), ACTORS);
  });
});
