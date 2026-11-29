import { test } from '@playwright/test';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  makeAdmin,
  pasteMode,
  urlMode,
  bibleMode,
  probeFixture,
  runTranslationRoundtrip,
  type ActorSpec,
  type RoundtripModeWithReuse,
} from './support/translationRoundtrip';

// Cross-actor translation-roundtrip tests (REAL backend, REAL Gemini). Every test
// here is the SAME test — populate the caches once, then prove they're REUSED,
// including across users and across the guest/authenticated boundary (what PRs
// #327/#328 fixed server-side). The only things that vary are (a) the ORDER of the
// actors and (b) the input MODE. So the test is written ONCE below and driven by a
// table; there is no per-case copy-paste.
//
// Two actor orderings:
//   • user-initiated  — an authenticated user populates; a second user, then a
//                       guest, reuse.                      [user1, user2, guest]
//   • guest-initiated — a guest populates; two users reuse. [guest, user1, user2]
//     (This could logically STOP after user1 — once one authenticated user reuses
//     a guest-populated cache the cross-boundary case is proven — but user2 is kept
//     so both orderings share the exact same 3-actor shape and harness call.)
//
// Three modes: paste (translation_cache), url (sefaria_cache content +
// translation_cache), bible (sefaria_cache full-translation shortcut — a DIFFERENT
// cache + endpoint). All the real work lives in ./support/translationRoundtrip.ts.
//
// NOTE: passage GENERATION is deliberately NOT here. It has no self-recheck and no
// reuse (generation has no content cache — see generationMode / runPassageCreation
// in the harness), so it is a fundamentally different shape and does not belong in
// this >=2-actor roundtrip table. If it ever gets a test, it is a separate one.

// ---------------------------------------------------------------------------
// Shared setup — one service-role admin client + one fixture reachability probe
// for the whole file (url mode needs the owned fixture page deployed).
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// The two actor orderings.
// ---------------------------------------------------------------------------

const USER_INITIATED: ActorSpec[] = [
  { kind: 'authenticated', identity: 'user1' },
  { kind: 'authenticated', identity: 'user2' },
  { kind: 'guest' },
];

const GUEST_INITIATED: ActorSpec[] = [
  { kind: 'guest' },
  { kind: 'authenticated', identity: 'user1' },
  { kind: 'authenticated', identity: 'user2' },
];

// ---------------------------------------------------------------------------
// Per-case skip rules (evaluated at RUN time, inside the test, so they see the
// values beforeAll filled in). Returning a non-empty string skips with that
// reason; returning '' runs the test.
// ---------------------------------------------------------------------------

const alwaysRun = () => '';
const skipUnlessFixture = () => (fixtureReachable ? '' : fixtureSkip || 'fixture not reachable');
const skipUnlessBible = () =>
  process.env.RUN_BIBLE_ROUNDTRIP ? '' : 'bible roundtrip gated by RUN_BIBLE_ROUNDTRIP (needs live validation)';

// ---------------------------------------------------------------------------
// One table row = one test. `mode` is the mode BUILDER (called inside the test,
// never at collection time); `skip` is the per-case gate above.
// ---------------------------------------------------------------------------

interface RoundtripCase {
  label: string;
  actors: ActorSpec[];
  mode: () => RoundtripModeWithReuse;
  skip: () => string;
}

const CASES: RoundtripCase[] = [
  { label: 'user-initiated · paste', actors: USER_INITIATED, mode: pasteMode, skip: alwaysRun },
  { label: 'user-initiated · url', actors: USER_INITIATED, mode: urlMode, skip: skipUnlessFixture },
  { label: 'user-initiated · bible', actors: USER_INITIATED, mode: bibleMode, skip: skipUnlessBible },
  { label: 'guest-initiated · paste', actors: GUEST_INITIATED, mode: pasteMode, skip: alwaysRun },
  { label: 'guest-initiated · url', actors: GUEST_INITIATED, mode: urlMode, skip: skipUnlessFixture },
  { label: 'guest-initiated · bible', actors: GUEST_INITIATED, mode: bibleMode, skip: skipUnlessBible },
];

// ---------------------------------------------------------------------------
// The test, defined ONCE. Register one test per row.
// ---------------------------------------------------------------------------

function defineRoundtripTest(testCase: RoundtripCase): void {
  test(testCase.label, async ({ browser }) => {
    // The whole suite needs a service-role admin client.
    test.skip(!admin, setupSkip || 'admin not configured');
    // Per-case gate (fixture reachability / bible flag).
    const reason = testCase.skip();
    test.skip(reason !== '', reason);

    test.setTimeout(240_000); // three actors, several real-Gemini loads
    await runTranslationRoundtrip(browser, admin!, testCase.mode(), testCase.actors);
  });
}

test.describe('Translation roundtrip (cross-actor cache reuse)', () => {
  // For each case in the table, register a test. That is the whole file.
  for (const testCase of CASES) defineRoundtripTest(testCase);
});
