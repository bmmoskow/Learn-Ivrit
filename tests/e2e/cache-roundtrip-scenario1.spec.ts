import { test } from '@playwright/test';
import type { SupabaseClient } from '@supabase/supabase-js';
import { makeAdmin, pasteMode, urlMode, probeFixture, runCacheRoundtrip } from './support/cacheRoundtrip';

// Cross-actor cache roundtrip — SCENARIO 1: a GUEST populates the caches, an
// AUTHENTICATED user reuses them. Real backend, real Gemini; the shared harness
// (tests/e2e/support/cacheRoundtrip.ts) does all the work — this file only pins
// the actor roles and the modes. Scenario 2 is the mirror (auth populates, guest
// reuses) and is the stronger test of #327/#328.
//
// Direction here exercises: a guest's translations/definitions (written via the
// edge function's service-role client) are visible to, and reused by, a signed-in
// user — i.e. the cache is genuinely shared across the auth boundary.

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

test.describe('Cache roundtrip — Scenario 1 (guest populates, authenticated reuses)', () => {
  test('paste (translation_cache): guest A → authenticated B', async ({ browser }) => {
    test.skip(!admin, setupSkip || 'admin not configured');
    test.setTimeout(180_000); // two actors, several real-Gemini loads
    await runCacheRoundtrip(browser, admin!, pasteMode(), 'guest', 'authenticated');
  });

  test('url (sefaria_cache content): guest A → authenticated B', async ({ browser }) => {
    test.skip(!admin, setupSkip || 'admin not configured');
    test.skip(!fixtureReachable, fixtureSkip || 'fixture not reachable');
    test.setTimeout(180_000);
    await runCacheRoundtrip(browser, admin!, urlMode(), 'guest', 'authenticated');
  });
});
