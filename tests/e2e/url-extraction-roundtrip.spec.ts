import { test, expect } from '@playwright/test';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  makeAdmin,
  readTranslation,
  readDefinition,
  probeFixture,
  navButton,
  deleteCacheRows,
  translationRowsPresent,
  sefariaRowPresent,
  definitionRowPresent,
  FIXTURE_URL,
  FIXTURE_TARGET_WORD as TARGET_WORD,
} from './support/cacheRoundtrip';

// URL-extraction roundtrip e2e (REAL backend, REAL Gemini — nothing is stubbed).
//
// This proves the whole URL feeder plumbing end-to-end against the real test
// backend, and that each of the three caches is populated on first use and
// served on the second:
//   1. extract  — enter a URL -> `gemini-translate/extract-url` fetches the page
//                 (sefaria_cache MISS), Hebrew lands in the panel.
//   2. translate— the panel auto-translates (translation_cache MISS -> real
//                 `/translate`); a fresh reload of the same URL serves it from
//                 cache (HIT, zero `/translate` calls).
//   3. define   — click a Hebrew word (word_definitions MISS -> real `/define`,
//                 popup opens); after a fresh reload, clicking it again is a HIT
//                 (zero `/define` calls).
//
// This is the SINGLE-ACTOR (authenticated), reload-based spec. It shares its
// generic machinery with the cross-actor scenarios via tests/e2e/support/
// cacheRoundtrip.ts — the rendered-output readers, the service-role admin + the
// direct cache-state readers, the owned-fixture constants and the SPA-200 skip
// probe, and the single delete primitive — so none of that is duplicated here.
// What stays local is everything SPECIFIC to URL extraction: the extract-url
// route + its call counting, the captured extracted content, and the
// sefaria_cache MISS->HIT assertions. (It is deliberately NOT run through the
// cross-actor runCacheRoundtrip orchestrator, which would change its behaviour.)
//
// MISS vs HIT is measured by COUNTING real calls to each edge function via
// page.route(...).continue() (count-and-forward, never fulfill-with-a-fake). The
// "second time" is a full page reload, not just a re-click, so the in-memory
// request deduplicator/SPA state is reset and the repeat genuinely exercises the
// DATABASE cache rather than an in-process shortcut.
//
// OWNED FIXTURE URL — IMPORTANT. `extract-url` runs on the REMOTE Supabase test
// project, so it can only fetch a PUBLIC url; it cannot reach the Playwright
// localhost web server. The fixture page (public/test-fixtures/hebrew-article.html)
// is therefore served from the app's own deploy and pointed at by its public
// URL. Until that page is actually deployed (it rides the gated prod deploy),
// the fixture isn't reachable and this spec SKIPS cleanly (see beforeAll) rather
// than failing — matching the repo's "skip until configured" convention.
//
// Override the target with FIXTURE_ARTICLE_URL (read by the harness).
//
// Flakiness note (accepted): translation/definition caches are keyed by content,
// not by user, so two CI runs translating the SAME fixture text at the SAME time
// could turn a MISS into a HIT. That only bites under concurrent runs, which is
// out of scope here. The teardown (and a start-of-run clear) make the spec robust
// to a PRIOR crashed run.

// Populated in beforeAll from the live fixture's own JSON-LD (via probeFixture),
// so the expected source text can never drift from the fixture file.
let fixtureParagraphs: string[] = [];
// The exact text `extract-url` returned this run (captured off the network), used
// for a precise teardown even if extraction normalises the prose.
let capturedContent = '';
let fixtureReachable = false;
let skipReason = '';
let admin: SupabaseClient | null = null;

// Real-call counters (cumulative across reloads within the test).
let extractCalls = 0;
let translateCalls = 0;
let defineCalls = 0;

/** The exact `hebrew_text` values our translation_cache rows are keyed under —
 *  the fixture's own paragraphs ∪ whatever extraction actually produced. Shared
 *  by cleanup (delete) and the direct-state assertions (count) so they agree. */
function ourTranslationTexts(extraChunks: string[] = []): string[] {
  return Array.from(
    new Set([...fixtureParagraphs, ...extraChunks].map((t) => t.normalize('NFC'))),
  ).filter(Boolean);
}

/** Delete only the rows this fixture is responsible for, via the service role —
 *  a thin wrapper over the harness delete primitive with this spec's keys. */
async function cleanupCaches(extraChunks: string[] = []): Promise<void> {
  if (!admin) return;
  await deleteCacheRows(admin, {
    texts: ourTranslationTexts(extraChunks),
    words: [TARGET_WORD], // word_definitions is global, keyed by the (nikud-bearing) word
    reference: FIXTURE_URL, // sefaria_cache row is keyed by the exact URL we entered
  });
}

test.beforeAll(async () => {
  // Service-role client used for setup/teardown of the shared caches.
  try {
    admin = makeAdmin();
  } catch (err) {
    skipReason = `backend/service-role not configured: ${(err as Error).message}`;
    return;
  }

  // Is the owned fixture actually published yet (and really the fixture, not the
  // SPA shell)? probeFixture also hands back the JSON-LD paragraphs, so the spec
  // and the fixture file can never disagree. If not reachable, skip (don't fail).
  const probe = await probeFixture();
  fixtureReachable = probe.reachable;
  skipReason = probe.skipReason;
  fixtureParagraphs = probe.paragraphs;

  // Clear anything a prior crashed run may have left, so the first pass is a MISS.
  if (fixtureReachable) await cleanupCaches();
});

test.afterAll(async () => {
  if (!admin) return;
  // Precise teardown even if the body failed partway: url + word + the paragraph
  // rows (fixture-derived and the ones extraction actually created this run).
  const chunks = capturedContent ? capturedContent.trim().split(/\n\n+/).filter(Boolean) : [];
  await cleanupCaches(chunks);
  // Prove cleanup actually removed our rows (also proves the deletes match the
  // same keys the writes used).
  expect(await translationRowsPresent(admin, ourTranslationTexts(chunks))).toBe(0);
  expect(await sefariaRowPresent(admin, FIXTURE_URL)).toBe(false);
  expect(await definitionRowPresent(admin, TARGET_WORD)).toBe(false);
});

test.describe('URL extraction roundtrip (real backend)', () => {
  test.use({ storageState: 'playwright/.auth/user.json' });

  test('extract -> translate(miss/hit) -> define(miss/hit) against an owned fixture URL', async ({
    page,
  }) => {
    test.skip(!fixtureReachable, skipReason || 'fixture not reachable');

    // Count real edge-function calls; forward every request to the real backend.
    // extract-url additionally captures the returned content for a precise teardown.
    await page.route('**/functions/v1/gemini-translate/extract-url', async (route) => {
      extractCalls += 1;
      const resp = await route.fetch();
      try {
        const json = (await resp.json()) as { content?: unknown };
        if (typeof json.content === 'string') capturedContent = json.content;
      } catch {
        /* non-JSON — leave capturedContent as-is; teardown falls back to fixture paragraphs */
      }
      await route.fulfill({ response: resp });
    });
    await page.route('**/functions/v1/gemini-translate/translate', (route) => {
      translateCalls += 1;
      return route.continue();
    });
    await page.route('**/functions/v1/gemini-translate/define', (route) => {
      defineCalls += 1;
      return route.continue();
    });

    // Drives Translate -> Load from URL -> enter the fixture URL -> Load, from a
    // fresh page each time so the DB cache (not an in-memory shortcut) is exercised.
    async function enterFixtureUrl() {
      await page.goto('/');
      await navButton(page, 'Translate').click();
      await page.getByRole('button', { name: /Load from URL/ }).click();
      const input = page.getByPlaceholder(/Enter URL/);
      await expect(input).toBeVisible({ timeout: 15000 });
      await input.fill(FIXTURE_URL);
      await page.getByRole('button', { name: 'Load', exact: true }).click();
      // Extraction landed when the distinctive source word is rendered.
      await expect(page.getByText(TARGET_WORD).first()).toBeVisible({ timeout: 30000 });
    }

    // --- Phase 1: first load — extract MISS + translate MISS ---------------
    await enterFixtureUrl();
    expect(extractCalls).toBe(1); // sefaria_cache miss -> one real extract-url call
    await expect.poll(() => translateCalls, { timeout: 30000 }).toBeGreaterThan(0);
    // The translate fires once per paragraph (concurrently), so wait until the
    // count STOPS climbing before snapshotting — otherwise a late paragraph could
    // land during Phase 2 and look like a cache miss. Then give the edge function
    // a moment to finish writing translation_cache.
    await expect
      .poll(
        async () => {
          const before = translateCalls;
          await page.waitForTimeout(1500);
          return translateCalls === before;
        },
        { timeout: 30000 },
      )
      .toBe(true);
    await page.waitForTimeout(1500);
    const translatesAfterFirst = translateCalls;
    // Snapshot the real, cache-populating translation so Phase 2 can prove the
    // cached reload renders the SAME text — the direct check that "the
    // translation is exactly the same once extraction takes place".
    const translationFirst = await readTranslation(page);
    expect(translationFirst.length).toBeGreaterThan(0);
    // Direct DB receipt: the caches were actually WRITTEN (not merely rendered).
    // `capturedContent` is the exact text extraction returned this run, so we look
    // for the rows under the same keys the app would have used.
    const chunks1 = capturedContent ? capturedContent.trim().split(/\n\n+/).filter(Boolean) : [];
    expect(await translationRowsPresent(admin!, ourTranslationTexts(chunks1))).toBeGreaterThan(0); // translation_cache populated
    expect(await sefariaRowPresent(admin!, FIXTURE_URL)).toBe(true); // sefaria_cache populated (extracted content)

    // --- Phase 2: reload the same URL — extract HIT + translate HIT --------
    await enterFixtureUrl();
    expect(extractCalls).toBe(1); // still one: served from sefaria_cache
    expect(translateCalls).toBe(translatesAfterFirst); // zero new: translation_cache hit
    // Byte-identical translation on reload. Present + equal + zero new /translate
    // calls ⇒ genuinely served from translation_cache (and not silently skipped,
    // which a call-count check alone could not distinguish).
    expect(await readTranslation(page)).toBe(translationFirst);

    // The word is clickable on this (cache-served) page. Click it — define MISS.
    await page.getByText(TARGET_WORD).first().click();
    await expect(page.getByRole('button', { name: /Add to Vocabulary/i })).toBeVisible({
      timeout: 30000,
    });
    expect(defineCalls).toBe(1); // word_definitions miss -> one real define call
    // Capture the real (cache-populating) definition for the Phase 3 comparison.
    const definitionFirst = await readDefinition(page);
    expect(definitionFirst.length).toBeGreaterThan(0);
    await page.waitForTimeout(1500); // let the edge function persist the definition
    expect(await definitionRowPresent(admin!, TARGET_WORD)).toBe(true); // word_definitions populated

    // --- Phase 3: fresh reload, click the same word — define HIT -----------
    await enterFixtureUrl();
    expect(extractCalls).toBe(1);
    expect(translateCalls).toBe(translatesAfterFirst);
    await page.getByText(TARGET_WORD).first().click();
    await expect(page.getByRole('button', { name: /Add to Vocabulary/i })).toBeVisible({
      timeout: 30000,
    });
    expect(defineCalls).toBe(1); // still one: served from word_definitions cache
    // Same definition rendered from word_definitions on the cached click.
    expect(await readDefinition(page)).toBe(definitionFirst);
  });
});
