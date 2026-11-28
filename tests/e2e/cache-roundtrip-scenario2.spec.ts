import { test } from '@playwright/test';
import type { SupabaseClient } from '@supabase/supabase-js';
import { makeAdmin, pasteMode, urlMode, probeFixture, runCacheRoundtrip } from './support/cacheRoundtrip';

// Cross-actor cache roundtrip — SCENARIO 2: an AUTHENTICATED user populates the
// caches, a GUEST reuses them. This is the STRONG test: the reuse step is a guest
// reading another user's cached translation (#327) and definition (#328) — the
// exact behaviour those PRs added to the edge functions. Before them, a guest
// could not read the caches at all (RLS SELECT is granted only to `authenticated`),
// so this step would have re-paid Gemini every time.
//
// Same harness, roles swapped vs Scenario 1 — the shared code lives in
// tests/e2e/support/cacheRoundtrip.ts; this file only pins the roles and modes.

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

test.describe('Cache roundtrip — Scenario 2 (authenticated populates, GUEST reuses)', () => {
  test('paste (translation_cache): authenticated A → guest B', async ({ browser }) => {
    test.skip(!admin, setupSkip || 'admin not configured');
    test.setTimeout(180_000); // two actors, several real-Gemini loads
    await runCacheRoundtrip(browser, admin!, pasteMode(), 'authenticated', 'guest');
  });

  test('url (sefaria_cache content): authenticated A → guest B', async ({ browser }) => {
    test.skip(!admin, setupSkip || 'admin not configured');
    test.skip(!fixtureReachable, fixtureSkip || 'fixture not reachable');
    test.setTimeout(180_000);
    await runCacheRoundtrip(browser, admin!, urlMode(), 'authenticated', 'guest');
  });
});
