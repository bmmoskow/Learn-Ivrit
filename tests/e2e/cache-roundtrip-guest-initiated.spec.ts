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

// Cross-actor cache roundtrip — GUEST-INITIATED. A GUEST populates the caches;
// then two authenticated users reuse them:
//
//     guest  →  user1  →  user2
//   (populate) (reuse)   (reuse)
//
// This is the strong direction for #327/#328: the guest's translations/definitions
// are written via the edge function's service-role client, and the authenticated
// users then read them back — proving the cache is genuinely shared across the
// auth boundary in both directions.
//
// Logically this could STOP after user1 (once one authenticated user has reused a
// guest-populated cache, the cross-boundary case is proven). user2 is kept purely
// so both scenarios share the same 3-actor shape and the same harness call.
//
// Same harness as user-initiated; only the actor ORDER differs.

const ACTORS: ActorSpec[] = [
  { kind: 'guest' },
  { kind: 'authenticated', identity: 'user1' },
  { kind: 'authenticated', identity: 'user2' },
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

test.describe('Cache roundtrip — guest-initiated (guest → user1 → user2)', () => {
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

  // Bible exercises a DIFFERENT cache (sefaria_cache shortcut). Skip-guarded
  // behind RUN_BIBLE_ROUNDTRIP until validated on a live run (see user-initiated).
  test('bible (sefaria_cache shortcut)', async ({ browser }) => {
    test.skip(!admin, setupSkip || 'admin not configured');
    test.skip(!process.env.RUN_BIBLE_ROUNDTRIP, 'bible roundtrip gated by RUN_BIBLE_ROUNDTRIP (needs live validation)');
    test.setTimeout(240_000);
    await runCacheRoundtrip(browser, admin!, bibleMode(), ACTORS);
  });
});
