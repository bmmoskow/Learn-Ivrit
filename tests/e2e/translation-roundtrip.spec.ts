import { test } from '@playwright/test';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  makeAdmin,
  pasteMode,
  urlMode,
  bibleGenesis1,
  bibleIIChronicles36,
  runTranslationRoundtrip,
  type ActorSpec,
  type RoundtripModeWithReuse,
} from './support/translationRoundtrip';

// Cross-actor translation-roundtrip tests (REAL backend, REAL Gemini). Every test
// here is the SAME test — populate the caches once, then prove they're REUSED,
// including across users and across the guest/authenticated boundary (what PRs
// #327/#328 fixed server-side). The only things that vary are (a) the ORDER of the
// actors and (b) the input MODE. So the test is written ONCE below and every
// combination is generated as the CROSS-PRODUCT of two small lists.
//
// There are NO skips: every case always runs. If the backend service-role key is
// missing, or the url fixture isn't deployed, the relevant test FAILS (red) rather
// than quietly skipping — that is intended, so a missing prerequisite can't hide a
// regression.
//
// Modes: paste (translation_cache), url (sefaria_cache content + translation_cache),
// and bible (the sefaria_cache full-translation shortcut — a DIFFERENT cache AND a
// different endpoint, /sefaria-fetch, that is server-side for guests too). All real
// work lives in ./support/translationRoundtrip.ts.
//
// NOTE: passage GENERATION is deliberately NOT here. It has no self-recheck and no
// reuse (generation has no content cache — see generationMode / runPassageCreation
// in the harness), so it is a fundamentally different shape and does not belong in
// this >=2-actor roundtrip. If it ever gets a test, it is a separate one.

// ---------------------------------------------------------------------------
// Shared setup — one service-role admin client for the whole file. No try/catch:
// if the service-role backend isn't configured, makeAdmin throws and the suite
// fails loudly (red), by design.
// ---------------------------------------------------------------------------

let admin!: SupabaseClient;

test.beforeAll(() => {
  admin = makeAdmin();
});

// ---------------------------------------------------------------------------
// The two axes of the cross-product.
// ---------------------------------------------------------------------------

const user1: ActorSpec = { kind: 'authenticated', identity: 'user1' };
const user2: ActorSpec = { kind: 'authenticated', identity: 'user2' };
const guest: ActorSpec = { kind: 'guest' };

const ORDERINGS: { name: string; actors: ActorSpec[] }[] = [
  { name: 'user-initiated', actors: [user1, user2, guest] },
  { name: 'guest-initiated', actors: [guest, user1, user2] },
];

// Mode BUILDERS — each returns a fresh (pure, no-I/O) mode object.
//
// bible exercises a DIFFERENT cache (sefaria_cache) and endpoint (/sefaria-fetch),
// which is server-side for guests too, so it proves the mode abstraction really does
// decouple the orchestrator from the cache. It renders Sefaria's Hebrew WITHOUT
// NFC-normalizing, so bibleMode matches the on-screen word with a consonant-skeleton
// regex and declares its fresh sefaria_cache access_count of 1 — see
// translationRoundtrip.ts. Two passages run:
//   • Genesis 1          — the PATHOLOGICAL first chapter (book name == verse-1 word
//                          → nav-label collision; the <big> drop-cap).
//   • II Chronicles 36   — the ORDINARY counterpart AND the last chapter of the
//                          Tanach: a space in the book reference ("II Chronicles.36"
//                          → %20) and the far end of the corpus, with no collision.
// Caching itself is reference-agnostic, so these two cover the input/locator edges
// without an interior chapter adding anything the roundtrip would exercise.
const MODES: (() => RoundtripModeWithReuse)[] = [pasteMode, urlMode, bibleGenesis1, bibleIIChronicles36];

// ---------------------------------------------------------------------------
// The test, defined ONCE. One (ordering × mode) pair = one always-run test.
// ---------------------------------------------------------------------------

function defineRoundtripTest(
  ordering: { name: string; actors: ActorSpec[] },
  modeBuilder: () => RoundtripModeWithReuse,
): void {
  const mode = modeBuilder(); // pure object; also gives us the mode name for the label
  test(`${ordering.name} · ${mode.name}`, async ({ browser }) => {
    test.setTimeout(240_000); // three actors, several real-Gemini loads
    await runTranslationRoundtrip(browser, admin, mode, ordering.actors);
  });
}

test.describe('Translation roundtrip (cross-actor cache reuse)', () => {
  // Cross-product: for each actor ordering, for each mode, register one test.
  for (const ordering of ORDERINGS) {
    for (const modeBuilder of MODES) {
      defineRoundtripTest(ordering, modeBuilder);
    }
  }
});
