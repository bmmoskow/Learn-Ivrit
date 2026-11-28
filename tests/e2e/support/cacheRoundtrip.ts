import { expect, type Browser, type BrowserContext, type Page, type Route } from '@playwright/test';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { AUTH_FILE, resolveBackend, resolveServiceRoleKey } from '../../setup/fixtureBackend';

// Shared cross-actor cache-roundtrip harness (REAL backend, REAL Gemini —
// nothing stubbed). It proves that the translation/definition caches are
// populated on first use and then REUSED — including ACROSS users and ACROSS the
// guest/authenticated boundary, which is exactly what PRs #327 (translate) and
// #328 (define) fixed server-side.
//
// Scenario 1 and Scenario 2 are separate spec files; both drive this one
// orchestrator with the two actors' roles swapped:
//   • Scenario 1 — A = guest,          B = authenticated (guest populates, auth reuses)
//   • Scenario 2 — A = authenticated,  B = guest          (auth populates, GUEST reuses)
// Scenario 2 is the strong one: step "B reuses" is a guest reading another
// user's cached translation + definition, the precise thing #327/#328 enabled.
//
// The canonical roundtrip (mapped to physical page loads):
//   1. A loads source     → translate MISS (populates the mode's translation cache)
//   2. A clicks word W     → define MISS    (populates word_definitions)
//   3+4. A reloads + clicks → translate HIT + define HIT  (same-actor reuse)
//   5+6. B loads  + clicks  → translate HIT + define HIT  (cross-actor reuse)
//   7. cleanup (also run up front) → delete our rows via the service role, assert gone.
//
// HIT detection is ACTOR-ASYMMETRIC — the crux the harness encodes:
//   • MISS (any actor): the edge fn is called AND a new row appears.
//   • HIT, authenticated: the client reads the cache itself (RLS SELECT is granted
//     to `authenticated`), so the edge fn is NOT called — assert zero new calls.
//   • HIT, guest: the client CANNOT read the cache (RLS), so the edge fn IS called,
//     but post-#327/#328 it serves the cached row instead of paying Gemini —
//     assert the edge WAS called AND the row's access_count was bumped (a real
//     cache-serve bumps it; a Gemini re-translate would not, since the insert
//     conflicts on the unique key). That bump is the "served from cache" receipt.
//
// MISS/HIT is measured by COUNTING real edge calls via page.route(...).continue()
// (count-and-forward, never fulfill-with-a-fake), per-actor, plus direct
// service-role reads of the cache tables — the same proof style as
// url-extraction-roundtrip.spec.ts, generalised to two actors and parameterised
// by MODE so it works whether the translation is served from translation_cache
// (paste/url) or short-circuited by the sefaria_cache full translation (bible).
//
// Flakiness note (accepted, same as the url spec): the caches are keyed by
// content, not by user, so two CI runs exercising the SAME text at the SAME time
// could turn a MISS into a HIT. That only bites under concurrent runs (CI uses
// workers: 1), which is out of scope. The up-front clear + teardown make the spec
// robust to a PRIOR crashed run.

export type ActorKind = 'guest' | 'authenticated';

const PLACEHOLDER = /Translation will appear here|Translating\.\.\./;

// ---------------------------------------------------------------------------
// Service-role admin client (setup / teardown / direct cache-state reads).
// ---------------------------------------------------------------------------

export function makeAdmin(): SupabaseClient {
  const { url } = resolveBackend();
  return createClient(url, resolveServiceRoleKey(), { auth: { persistSession: false } });
}

// ---------------------------------------------------------------------------
// Actors — a guest or authenticated browser context with per-page edge counters.
// ---------------------------------------------------------------------------

export interface Actor {
  kind: ActorKind;
  page: Page;
  context: BrowserContext;
  // Cumulative real-edge-call counters for THIS actor's page.
  counts: { translate: number; define: number; extract: number };
  // Exact request payloads captured off the wire, so cache-row keys never have to
  // be guessed: the `text` each /translate chunk sent, and the `word` /define sent.
  translateTexts: Set<string>;
  defineWord: string;
  // Content extract-url returned (url mode), for a precise teardown.
  capturedContent: string;
  dispose(): Promise<void>;
}

/** Build an actor: an authenticated context (real signed-in session via the auth
 *  fixture) or a guest context (client-side guest mode via localStorage). */
export async function makeActor(browser: Browser, kind: ActorKind): Promise<Actor> {
  const context =
    kind === 'authenticated'
      ? await browser.newContext({ storageState: AUTH_FILE })
      : await browser.newContext();

  if (kind === 'guest') {
    // Guest mode is fully client-side: AuthContext short-circuits on
    // localStorage.guestMode === 'true' with no backend auth call.
    await context.addInitScript(() => {
      try {
        localStorage.setItem('guestMode', 'true');
      } catch {
        /* storage unavailable */
      }
    });
  }

  const page = await context.newPage();
  const actor: Actor = {
    kind,
    page,
    context,
    counts: { translate: 0, define: 0, extract: 0 },
    translateTexts: new Set<string>(),
    defineWord: '',
    capturedContent: '',
    dispose: async () => {
      await context.close();
    },
  };
  await installCounters(actor);
  return actor;
}

/** Count real edge-function calls on this actor's page and capture payloads;
 *  forward every request to the real backend (never fulfill with a fake). */
async function installCounters(actor: Actor): Promise<void> {
  const { page } = actor;

  await page.route('**/functions/v1/gemini-translate/translate', (route: Route) => {
    actor.counts.translate += 1;
    try {
      const body = JSON.parse(route.request().postData() || '{}') as { text?: string };
      if (typeof body.text === 'string') actor.translateTexts.add(body.text.normalize('NFC'));
    } catch {
      /* non-JSON — leave captured texts as-is */
    }
    return route.continue();
  });

  await page.route('**/functions/v1/gemini-translate/define', (route: Route) => {
    actor.counts.define += 1;
    try {
      const body = JSON.parse(route.request().postData() || '{}') as { word?: string };
      if (typeof body.word === 'string') actor.defineWord = body.word.normalize('NFC');
    } catch {
      /* non-JSON — leave defineWord as-is */
    }
    return route.continue();
  });

  // extract-url (url mode only): count + capture the returned content for teardown.
  await page.route('**/functions/v1/gemini-translate/extract-url', async (route: Route) => {
    actor.counts.extract += 1;
    const resp = await route.fetch();
    try {
      const json = (await resp.json()) as { content?: unknown };
      if (typeof json.content === 'string') actor.capturedContent = json.content;
    } catch {
      /* non-JSON — teardown falls back to the mode's base texts */
    }
    await route.fulfill({ response: resp });
  });
}

// ---------------------------------------------------------------------------
// Rendered-output readers (shared with the url spec's approach).
// ---------------------------------------------------------------------------

/** The settled English translation out of the synced display. The English cells
 *  are `<div lang="en">` (the `<html lang="en">` root is not a div). Polls past
 *  the placeholder so a transient state is never snapshotted. */
export async function readTranslation(page: Page): Promise<string> {
  const cells = page.locator('div[lang="en"]');
  await expect
    .poll(
      async () => {
        const text = (await cells.allInnerTexts()).join('\n').trim();
        return text.length > 0 && !PLACEHOLDER.test(text);
      },
      { timeout: 30000 },
    )
    .toBe(true);
  return (await cells.allInnerTexts()).map((t) => t.trim().normalize('NFC')).join('\n');
}

/** The definition popup's full text (tagged data-testid="word-definition-popup"
 *  — works for both guest and authenticated, unlike the auth-only Add-to-Vocab button). */
export async function readDefinition(page: Page): Promise<string> {
  const popup = page.getByTestId('word-definition-popup');
  await expect(popup).toBeVisible({ timeout: 30000 });
  return (await popup.innerText()).trim().normalize('NFC');
}

// ---------------------------------------------------------------------------
// Modes — which cache serves the translation, and how the source is loaded.
// ---------------------------------------------------------------------------

export interface RoundtripMode {
  name: string;
  // Where a translation HIT comes from:
  //   'translation_cache' — paste/url (the panel translates each chunk).
  //   'sefaria_shortcut'  — bible (sefaria_cache holds the full translation, so a
  //                         reload renders it WITHOUT ever calling /translate).
  translationVia: 'translation_cache' | 'sefaria_shortcut';
  // sefaria_cache key for this mode, or null (paste never touches sefaria_cache).
  sefariaReference: string | null;
  // A distinctive Hebrew word present in the source, clickable for the define step.
  targetWord: string;
  // Base translation-cache keys known up front (used for the pre-run clear before
  // any payload is captured); the captured chunks are unioned in afterwards.
  baseTexts: string[];
  // Load the Hebrew source into a FRESH page for `actor` (fresh nav each call, so
  // the DB cache — not an in-memory shortcut — is exercised), leaving the source
  // word rendered and clickable.
  loadSource(actor: Actor): Promise<void>;
}

export const navButton = (page: Page, name: string) =>
  page.getByRole('button', { name, exact: true }).filter({ visible: true }).first();

// A distinctive Hebrew sentence for paste mode — vocalised so the define key is
// stable, and uncommon enough to be unlikely to pre-exist in the cache (the
// up-front clear guarantees the first pass is a MISS regardless).
const PASTE_TEXT = 'הַצִּפּוֹר הַכְּחֻלָּה שָׁרָה שִׁיר יָפֶה בַּבֹּקֶר'.normalize('NFC');
const PASTE_TARGET_WORD = 'הַצִּפּוֹר'.normalize('NFC');

/** paste mode — translation_cache only, no fixture/deploy dependency. Primary. */
export function pasteMode(): RoundtripMode {
  return {
    name: 'paste',
    translationVia: 'translation_cache',
    sefariaReference: null,
    targetWord: PASTE_TARGET_WORD,
    baseTexts: [PASTE_TEXT],
    async loadSource(actor: Actor) {
      const { page } = actor;
      await page.goto('/');
      await navButton(page, 'Translate').click();
      const paste = page.getByRole('button', { name: 'Paste or Type' });
      await expect(paste).toBeVisible({ timeout: 15000 });
      await paste.click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();
      await dialog.getByPlaceholder('Type or paste your text here...').fill(PASTE_TEXT);
      await dialog.getByRole('button', { name: 'Translate' }).click();
      // Source rendered when the distinctive target word is on the page.
      await expect(page.getByText(PASTE_TARGET_WORD).first()).toBeVisible({ timeout: 30000 });
    },
  };
}

// The owned fixture used by url mode (same page the url-extraction spec uses).
export const FIXTURE_URL =
  process.env.FIXTURE_ARTICLE_URL || 'https://learn-ivrit.com/test-fixtures/hebrew-article.html';
export const FIXTURE_TARGET_WORD = 'פְּרָחִים'.normalize('NFC');

/** Is the owned fixture actually deployed? learn-ivrit.com is an SPA that serves
 *  its shell (HTTP 200) for ANY path, so a 200 is not enough — require the
 *  fixture's own JSON-LD AND the distinctive word, exactly like the url spec. */
export async function probeFixture(
  fixtureUrl = FIXTURE_URL,
): Promise<{ reachable: boolean; skipReason: string; paragraphs: string[] }> {
  let html = '';
  try {
    const res = await fetch(fixtureUrl);
    if (!res.ok) {
      return { reachable: false, skipReason: `fixture URL not reachable (HTTP ${res.status}): ${fixtureUrl}`, paragraphs: [] };
    }
    html = await res.text();
  } catch (err) {
    return { reachable: false, skipReason: `fixture URL fetch failed: ${fixtureUrl} — ${(err as Error).message}`, paragraphs: [] };
  }
  // Derive the expected source paragraphs from the fixture's own JSON-LD, so a
  // consumer's cache keys can never drift from the fixture file.
  const m = html.match(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/i);
  let paragraphs: string[] = [];
  if (m) {
    try {
      const body = (JSON.parse(m[1]) as { articleBody?: string }).articleBody || '';
      paragraphs = body.trim().split(/\n\n+/).filter(Boolean);
    } catch {
      /* not JSON — paragraphs stay empty, handled by the content guard below */
    }
  }
  if (paragraphs.length === 0 || !html.normalize('NFC').includes(FIXTURE_TARGET_WORD)) {
    return {
      reachable: false,
      skipReason: `fixture URL returned HTTP 200 but not the fixture content (SPA shell?) — deploy public/test-fixtures/ first: ${fixtureUrl}`,
      paragraphs: [],
    };
  }
  return { reachable: true, skipReason: '', paragraphs };
}

/** url mode — sefaria_cache stores the extracted CONTENT, translation still via
 *  translation_cache. Needs the owned fixture page deployed (skip-guarded by the
 *  caller via probeFixture), exactly like url-extraction-roundtrip.spec.ts. */
export function urlMode(fixtureUrl: string = FIXTURE_URL, targetWord: string = FIXTURE_TARGET_WORD): RoundtripMode {
  return {
    name: 'url',
    translationVia: 'translation_cache',
    sefariaReference: fixtureUrl,
    targetWord,
    baseTexts: [],
    async loadSource(actor: Actor) {
      const { page } = actor;
      await page.goto('/');
      await navButton(page, 'Translate').click();
      await page.getByRole('button', { name: /Load from URL/ }).click();
      const input = page.getByPlaceholder(/Enter URL/);
      await expect(input).toBeVisible({ timeout: 15000 });
      await input.fill(fixtureUrl);
      await page.getByRole('button', { name: 'Load', exact: true }).click();
      await expect(page.getByText(targetWord).first()).toBeVisible({ timeout: 30000 });
    },
  };
}

// ---------------------------------------------------------------------------
// Direct cache-state reads + cleanup via the service role.
// ---------------------------------------------------------------------------

function translationKeys(mode: RoundtripMode, actors: Actor[]): string[] {
  const captured = actors.flatMap((a) => [...a.translateTexts]);
  const extracted = actors.flatMap((a) =>
    a.capturedContent ? a.capturedContent.trim().split(/\n\n+/).filter(Boolean) : [],
  );
  return Array.from(new Set([...mode.baseTexts, ...captured, ...extracted].map((t) => t.normalize('NFC')))).filter(
    Boolean,
  );
}

export async function translationRowsPresent(admin: SupabaseClient, texts: string[]): Promise<number> {
  if (!texts.length) return 0;
  const { data } = await admin.from('translation_cache').select('id, translation').in('hebrew_text', texts);
  return (data ?? []).filter((r) => !!(r as { translation?: string }).translation).length;
}

/** Sum of access_count across our translation rows — a guest HIT bumps it. */
async function translationAccessSum(admin: SupabaseClient, texts: string[]): Promise<number> {
  if (!texts.length) return 0;
  const { data } = await admin.from('translation_cache').select('access_count').in('hebrew_text', texts);
  return (data ?? []).reduce((n, r) => n + (((r as { access_count?: number }).access_count) ?? 0), 0);
}

export async function sefariaRowPresent(admin: SupabaseClient, reference: string | null): Promise<boolean> {
  if (!reference) return false;
  const { data } = await admin.from('sefaria_cache').select('reference').eq('reference', reference).maybeSingle();
  return !!data;
}

async function definitionAccess(admin: SupabaseClient, word: string): Promise<number | null> {
  if (!word) return null;
  const { data } = await admin.from('word_definitions').select('access_count').eq('word', word).maybeSingle();
  return data ? (((data as { access_count?: number }).access_count) ?? 0) : null;
}

/** Whether a word_definitions row exists for `word`. */
export async function definitionRowPresent(admin: SupabaseClient, word: string): Promise<boolean> {
  return (await definitionAccess(admin, word)) !== null;
}

/** Delete cache rows by their keys — the single delete primitive shared by the
 *  harness cleanup and any consumer spec, so the delete logic lives in one place. */
export async function deleteCacheRows(
  admin: SupabaseClient,
  opts: { texts?: string[]; words?: string[]; reference?: string | null },
): Promise<void> {
  const texts = (opts.texts ?? []).map((t) => t.normalize('NFC')).filter(Boolean);
  if (texts.length) await admin.from('translation_cache').delete().in('hebrew_text', texts);

  const words = Array.from(new Set((opts.words ?? []).map((w) => w.normalize('NFC')).filter(Boolean)));
  if (words.length) await admin.from('word_definitions').delete().in('word', words);

  if (opts.reference) await admin.from('sefaria_cache').delete().eq('reference', opts.reference);
}

/** Delete exactly the rows this run is responsible for; assert-after in teardown. */
export async function cleanup(
  admin: SupabaseClient,
  mode: RoundtripMode,
  actors: Actor[],
  extraWords: string[] = [],
): Promise<void> {
  await deleteCacheRows(admin, {
    texts: translationKeys(mode, actors),
    words: [mode.targetWord, ...actors.map((a) => a.defineWord), ...extraWords],
    reference: mode.sefariaReference,
  });
}

// ---------------------------------------------------------------------------
// The shared orchestrator — both scenario specs call this.
// ---------------------------------------------------------------------------

/** Run the full cross-actor roundtrip for `mode`, with actor A populating and
 *  actor B reusing. `aKind`/`bKind` are what make Scenario 1 vs 2 differ. */
export async function runCacheRoundtrip(
  browser: Browser,
  admin: SupabaseClient,
  mode: RoundtripMode,
  aKind: ActorKind,
  bKind: ActorKind,
): Promise<void> {
  const A = await makeActor(browser, aKind);
  const B = await makeActor(browser, bKind);
  const actors = [A, B];

  try {
    // Up-front clear so pass 1 is a guaranteed MISS even after a prior crashed run.
    await cleanup(admin, mode, actors);

    // --- Step 1: A loads source → translate MISS -------------------------------
    await mode.loadSource(A);
    const translationFirst = await readTranslation(A.page);
    expect(translationFirst.length).toBeGreaterThan(0);
    expect(A.counts.translate).toBeGreaterThan(0); // edge called = miss
    await settleTranslate(A); // let per-chunk calls finish + the cache be written

    const keys = translationKeys(mode, actors);
    if (mode.translationVia === 'translation_cache') {
      await expect.poll(() => translationRowsPresent(admin, keys), { timeout: 15000 }).toBeGreaterThan(0);
    }
    if (mode.sefariaReference) {
      await expect.poll(() => sefariaRowPresent(admin, mode.sefariaReference), { timeout: 15000 }).toBe(true);
    }

    // --- Step 2: A clicks word W → define MISS ---------------------------------
    const defineBefore = A.counts.define;
    await clickWord(A, mode);
    const definitionFirst = await readDefinition(A.page);
    expect(definitionFirst.length).toBeGreaterThan(0);
    expect(A.counts.define).toBeGreaterThan(defineBefore); // edge called = miss
    await A.page.waitForTimeout(1500); // let the edge fn persist the definition
    await expect.poll(() => definitionAccess(admin, A.defineWord), { timeout: 15000 }).not.toBeNull();

    // --- Steps 3+4: A reloads → translate HIT + define HIT (same-actor) ---------
    await assertTranslateHitOnReload(admin, A, mode, keys, translationFirst);
    await assertDefineHit(admin, A, mode, definitionFirst);

    // --- Steps 5+6: B loads → translate HIT + define HIT (CROSS-actor) ----------
    await assertTranslateHitOnReload(admin, B, mode, keys, translationFirst);
    await assertDefineHit(admin, B, mode, definitionFirst);
  } finally {
    await cleanup(admin, mode, actors);
    // Prove cleanup removed our rows (and that the deletes used the same keys as
    // the writes). Trivially satisfied when nothing was written.
    const keys = translationKeys(mode, actors);
    expect(await translationRowsPresent(admin, keys)).toBe(0);
    expect(await sefariaRowPresent(admin, mode.sefariaReference)).toBe(false);
    for (const w of new Set([mode.targetWord, A.defineWord, B.defineWord])) {
      if (w) expect(await definitionAccess(admin, w)).toBeNull();
    }
    await A.dispose();
    await B.dispose();
  }
}

/** Wait until the per-chunk translate calls stop climbing, then let the edge
 *  function finish writing the cache (mirrors the url spec's settle logic). */
async function settleTranslate(actor: Actor): Promise<void> {
  await expect
    .poll(
      async () => {
        const before = actor.counts.translate;
        await actor.page.waitForTimeout(1500);
        return actor.counts.translate === before;
      },
      { timeout: 30000 },
    )
    .toBe(true);
  await actor.page.waitForTimeout(1500);
}

/** Click the target word and wait for the definition popup (actor-agnostic). */
async function clickWord(actor: Actor, mode: RoundtripMode): Promise<void> {
  await actor.page.getByText(mode.targetWord).first().click();
  await expect(actor.page.getByTestId('word-definition-popup')).toBeVisible({ timeout: 30000 });
}

/** Reload the source for `actor` and assert the translation is served from cache,
 *  actor-aware, with byte-identical render. */
async function assertTranslateHitOnReload(
  admin: SupabaseClient,
  actor: Actor,
  mode: RoundtripMode,
  keys: string[],
  expectedTranslation: string,
): Promise<void> {
  const callsBefore = actor.counts.translate;
  const accessBefore = await translationAccessSum(admin, keys);

  await mode.loadSource(actor);
  expect(await readTranslation(actor.page)).toBe(expectedTranslation); // render equality

  if (mode.translationVia === 'sefaria_shortcut') {
    // Bible: the full translation lives in sefaria_cache, so a reload renders it
    // WITHOUT any /translate call, and no translation_cache row is involved.
    await actor.page.waitForTimeout(1500);
    expect(actor.counts.translate).toBe(callsBefore);
    expect(await translationRowsPresent(admin, keys)).toBe(0);
    return;
  }

  if (actor.kind === 'authenticated') {
    // Client reads translation_cache itself → no edge call at all.
    await actor.page.waitForTimeout(1500);
    expect(actor.counts.translate).toBe(callsBefore);
  } else {
    // Guest can't read the cache → edge IS called, but #327 serves the cached row
    // (access_count bumped) instead of re-paying Gemini.
    expect(actor.counts.translate).toBeGreaterThan(callsBefore);
    await expect
      .poll(() => translationAccessSum(admin, keys), { timeout: 15000 })
      .toBeGreaterThan(accessBefore);
  }
}

/** Click the word on the just-reloaded page and assert the definition is served
 *  from cache, actor-aware, with byte-identical render. */
async function assertDefineHit(
  admin: SupabaseClient,
  actor: Actor,
  mode: RoundtripMode,
  expectedDefinition: string,
): Promise<void> {
  const callsBefore = actor.counts.define;
  const word = actor.defineWord || mode.targetWord;
  const accessBefore = (await definitionAccess(admin, word)) ?? 0;

  await clickWord(actor, mode);
  expect(await readDefinition(actor.page)).toBe(expectedDefinition); // render equality

  if (actor.kind === 'authenticated') {
    // Client reads word_definitions itself → no edge call.
    await actor.page.waitForTimeout(1500);
    expect(actor.counts.define).toBe(callsBefore);
  } else {
    // Guest can't read → edge IS called, but #328 serves the cached row
    // (access_count bumped) instead of re-paying Gemini.
    expect(actor.counts.define).toBeGreaterThan(callsBefore);
    await expect
      .poll(() => definitionAccess(admin, word), { timeout: 15000 })
      .toBeGreaterThan(accessBefore);
  }
}
