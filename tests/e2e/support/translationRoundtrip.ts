import { expect, type Browser, type BrowserContext, type Page, type Route } from '@playwright/test';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import {
  authFileForIdentity,
  resolveBackend,
  resolveServiceRoleKey,
  type AuthIdentity,
} from '../../setup/fixtureBackend';

// Shared cross-actor cache-roundtrip harness (REAL backend, REAL Gemini —
// nothing stubbed). It proves that the translation/definition caches are
// populated on first use and then REUSED — including ACROSS users and ACROSS the
// guest/authenticated boundary, which is exactly what PRs #327 (translate) and
// #328 (define) fixed server-side.
//
// ---------------------------------------------------------------------------
// The flow reads by FUNCTION NAME — operations are defined once and used once.
// ---------------------------------------------------------------------------
// Two "obtain Hebrew" primitives and two "define word" primitives, each owning
// its ACTION and the ASSERTION that matches it:
//
//   • obtainHebrewFirstTime     — load the source the FIRST time → MISS, populate,
//                                  DB-check, capture the produced Hebrew.
//   • obtainHebrewSubsequentTime — load the SAME Hebrew again → HIT (actor-aware).
//   • defineFirstTime            — click a word the FIRST time → define MISS, populate.
//   • defineSubsequentTime       — click the SAME word again → define HIT (actor-aware).
//
// runTranslationRoundtrip(browser, admin, mode, actors[]) is pure composition over
// those four: actors[0] is the INITIATOR (obtain+define first, then obtain+define
// subsequent as its own self-reuse); every later actor just reuses (obtain+define
// subsequent). The two scenarios differ ONLY in the actor list (they are two rows
// of the table in translation-roundtrip.spec.ts):
//   • user-initiated  — [user1, user2, guest]
//   • guest-initiated — [guest, user1, user2]
//
// HIT detection is ACTOR-ASYMMETRIC — the crux the harness encodes:
//   • MISS (any actor): the mode's translate edge fn is called AND a new row appears.
//   • HIT, authenticated: the client reads the cache itself (RLS SELECT is granted
//     to `authenticated`), so the edge fn is NOT called — assert zero new calls.
//   • HIT, guest: the client CANNOT read the cache (RLS), so the edge fn IS called,
//     but the server-side check serves the cached row instead of paying Gemini —
//     assert the edge WAS called AND the row's access_count was bumped. That bump
//     is the "served from cache" receipt.
//
// The ORCHESTRATOR IS MODE-AGNOSTIC: it never names a table or an endpoint. Which
// endpoint to count and which cache table to read/clear all live in the MODE
// object (RoundtripMode), so a new input method is just a new mode — never an
// orchestrator edit. That is how paste/url (translation_cache) and bible
// (sefaria_cache, a DIFFERENT cache + a different endpoint) coexist.
//
// MISS/HIT is measured by COUNTING real edge calls via page.route(...).continue()
// (count-and-forward, never fulfill-with-a-fake), per-actor, plus direct
// service-role reads of the cache tables.
//
// Flakiness note (accepted): the caches are keyed by content, not by user, so two
// CI runs exercising the SAME text at the SAME time could turn a MISS into a HIT.
// That only bites under concurrent runs (CI uses workers: 1), which is out of
// scope. The up-front clear + teardown make the spec robust to a PRIOR crashed run.

// ===========================================================================
// Actors
// ===========================================================================

// An actor is a guest, or one of two DISTINCT authenticated accounts. The
// identity slot is what makes "user2 reuses" a genuinely different account from
// "user1 populated" (not the same session twice).
export type ActorSpec =
  | { kind: 'authenticated'; identity: AuthIdentity }
  | { kind: 'guest' };

const PLACEHOLDER = /Translation will appear here|Translating\.\.\./;

// ---------------------------------------------------------------------------
// Service-role admin client (setup / teardown / direct cache-state reads).
// ---------------------------------------------------------------------------

export function makeAdmin(): SupabaseClient {
  const { url } = resolveBackend();
  return createClient(url, resolveServiceRoleKey(), { auth: { persistSession: false } });
}

export interface Actor {
  spec: ActorSpec;
  // 'user1' | 'user2' | 'guest' — for readable assertion messages.
  label: string;
  page: Page;
  context: BrowserContext;
  // Cumulative real-edge-call counters for THIS actor's page, per endpoint.
  counts: { translate: number; define: number; extract: number; sefariaFetch: number };
  // Exact request payloads captured off the wire, so cache-row keys never have to
  // be guessed: the `text` each /translate chunk sent, and the `word` /define sent.
  translateTexts: Set<string>;
  defineWord: string;
  // The exact, RAW (un-normalized) `word` key the app queried word_definitions
  // with, captured off the REST SELECT (which fires on a client-side cache HIT too,
  // when /define is NOT called). Byte-identical to what the client stores/queries,
  // so deleting by it clears a stale GLOBAL definition even when the vowel-point
  // ordering wouldn't survive an NFC round-trip.
  observedDefineKey: string;
  // Content extract-url returned (url mode), for a precise teardown.
  capturedContent: string;
  dispose(): Promise<void>;
}

export function actorLabel(spec: ActorSpec): string {
  return spec.kind === 'guest' ? 'guest' : spec.identity;
}

/** Build an actor: an authenticated context (real signed-in session via the auth
 *  fixture for the given identity) or a guest context (client-side guest mode). */
export async function makeActor(browser: Browser, spec: ActorSpec): Promise<Actor> {
  const context =
    spec.kind === 'authenticated'
      ? await browser.newContext({ storageState: authFileForIdentity(spec.identity) })
      : await browser.newContext();

  if (spec.kind === 'guest') {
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
    spec,
    label: actorLabel(spec),
    page,
    context,
    counts: { translate: 0, define: 0, extract: 0, sefariaFetch: 0 },
    translateTexts: new Set<string>(),
    defineWord: '',
    observedDefineKey: '',
    capturedContent: '',
    dispose: async () => {
      await context.close();
    },
  };
  await installCounters(actor);
  return actor;
}

/** Count real edge-function calls on this actor's page and capture payloads;
 *  forward every request to the real backend (never fulfill with a fake). All
 *  four endpoints are watched on every page; a mode reads only the counter it
 *  cares about (via mode.translateCountKey). */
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

  // word_definitions REST SELECT/UPDATE carry the EXACT key the client uses
  // (?word=eq.<currentWord>). Capture it RAW — this fires even on a client-side
  // cache HIT, when /define is NOT called — so a stale GLOBAL row can be deleted by
  // its real key. We DELIBERATELY do NOT .normalize() here: Hebrew vowel-point
  // ordering need not survive an NFC round-trip byte-for-byte, and Postgres `=` is
  // byte-exact, so a re-normalized key could silently miss the stored row.
  // URLSearchParams.get() already percent-decodes, so this is the exact bytes the
  // client sent and the DB stored.
  await page.route('**/rest/v1/word_definitions**', (route: Route) => {
    try {
      const w = new URL(route.request().url()).searchParams.get('word');
      if (w && w.startsWith('eq.')) actor.observedDefineKey = w.slice(3);
    } catch {
      /* unparseable URL — leave observedDefineKey as-is */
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

  // sefaria-fetch (bible mode): the full translation is served from sefaria_cache
  // by THIS endpoint, not /translate — so it's the "translate endpoint" bible
  // counts. GET with a ?reference= query, hence the trailing wildcard.
  await page.route('**/functions/v1/sefaria-fetch**', (route: Route) => {
    actor.counts.sefariaFetch += 1;
    return route.continue();
  });
}

// ===========================================================================
// Rendered-output readers (shared with the url spec).
// ===========================================================================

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
      // 45s, not 30s: a real multi-paragraph Gemini translation (url mode) can be
      // slow, and the url readTranslation poll timed out at 30s on a real run.
      { timeout: 45000 },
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

export const navButton = (page: Page, name: string) =>
  page.getByRole('button', { name, exact: true }).filter({ visible: true }).first();

// ===========================================================================
// Direct cache-state reads + deletes via the service role (table-specific
// primitives; the MODES decide which ones apply, so the orchestrator stays
// table-agnostic).
// ===========================================================================

export async function translationRowsPresent(admin: SupabaseClient, texts: string[]): Promise<number> {
  if (!texts.length) return 0;
  const { data } = await admin.from('translation_cache').select('id, translation').in('hebrew_text', texts);
  return (data ?? []).filter((r) => !!(r as { translation?: string }).translation).length;
}

/** Sum of access_count across the given translation rows — a guest HIT bumps it. */
export async function translationAccessSum(admin: SupabaseClient, texts: string[]): Promise<number> {
  if (!texts.length) return 0;
  const { data } = await admin.from('translation_cache').select('access_count').in('hebrew_text', texts);
  return (data ?? []).reduce((n, r) => n + (((r as { access_count?: number }).access_count) ?? 0), 0);
}

export async function sefariaRowPresent(admin: SupabaseClient, reference: string | null): Promise<boolean> {
  if (!reference) return false;
  const { data } = await admin.from('sefaria_cache').select('reference').eq('reference', reference).maybeSingle();
  return !!data;
}

/** access_count on a sefaria_cache row — a guest HIT (served by sefaria-fetch) bumps it. */
export async function sefariaAccessSum(admin: SupabaseClient, reference: string | null): Promise<number> {
  if (!reference) return 0;
  const { data } = await admin.from('sefaria_cache').select('access_count').eq('reference', reference).maybeSingle();
  return data ? (((data as { access_count?: number }).access_count) ?? 0) : 0;
}

export async function definitionAccess(admin: SupabaseClient, word: string): Promise<number | null> {
  if (!word) return null;
  const { data } = await admin.from('word_definitions').select('access_count').eq('word', word).maybeSingle();
  return data ? (((data as { access_count?: number }).access_count) ?? 0) : null;
}

/** Whether a word_definitions row exists for `word`. */
export async function definitionRowPresent(admin: SupabaseClient, word: string): Promise<boolean> {
  return (await definitionAccess(admin, word)) !== null;
}

/** Delete cache rows by their keys — the single delete primitive the modes'
 *  cleanup funnels through, so the delete logic lives in one place. */
export async function deleteCacheRows(
  admin: SupabaseClient,
  opts: { texts?: string[]; words?: string[]; rawWords?: string[]; reference?: string | null },
): Promise<void> {
  const texts = (opts.texts ?? []).map((t) => t.normalize('NFC')).filter(Boolean);
  if (texts.length) await admin.from('translation_cache').delete().in('hebrew_text', texts);

  const words = Array.from(new Set((opts.words ?? []).map((w) => w.normalize('NFC')).filter(Boolean)));
  if (words.length) await admin.from('word_definitions').delete().in('word', words);

  // EXACT, un-normalized word_definitions keys. The client stores/queries the raw
  // key and Postgres `in`/`=` is byte-exact, so NFC-normalizing here (as `words`
  // does) could miss the stored row — defeating the whole point of capturing it.
  const rawWords = Array.from(new Set((opts.rawWords ?? []).filter(Boolean)));
  if (rawWords.length) await admin.from('word_definitions').delete().in('word', rawWords);

  if (opts.reference) await admin.from('sefaria_cache').delete().eq('reference', opts.reference);
}

// ===========================================================================
// Modes — which cache serves the translation, and how the source is loaded.
// A mode owns ALL table/endpoint knowledge. Adding an input method = adding a
// mode object; the orchestrator never changes.
// ===========================================================================

export interface RoundtripMode {
  name: string;
  // A distinctive Hebrew word present in the source, clickable for the define step.
  // This is the CANONICAL (NFC) form used for cache-key seeding, define-row cleanup,
  // and assertion messages. For LOCATING/clicking the word on screen, prefer
  // targetWordPattern when set (see below) — the rendered bytes may not be NFC.
  targetWord: string;
  // OPTIONAL regex used to FIND the target word in the DOM, when the rendered bytes
  // can't be matched by the literal targetWord. bible needs this: Sefaria renders
  // niqqud/marks in a raw (non-NFC) combining-mark ORDER (e.g. dagesh before sheva),
  // so the fully-pointed word on screen is byte-different from the NFC literal even
  // though it looks identical — and Playwright's getByText is byte-exact. A
  // consonant-skeleton regex that tolerates any interspersed points matches
  // regardless of mark order or Sefaria version. paste/url render exactly the text
  // we authored, so they leave this unset and match by the literal.
  targetWordPattern?: RegExp;
  // Which per-actor counter tracks THIS mode's translation-producing edge call:
  //   'translate'    — paste/url (the panel translates each chunk via /translate).
  //   'sefariaFetch' — bible (the full translation is served by /sefaria-fetch).
  translateCountKey: 'translate' | 'sefariaFetch';
  // The EXACT access_count SUM this mode's cache row(s) hold immediately after a
  // brand-new first-time fill, BEFORE any reuse hit. It differs by table:
  //   • translation_cache (paste/url) inserts fresh at access_count = 0.
  //   • sefaria_cache (bible) inserts fresh at access_count = 1 (server insert AND
  //     the column default are 1).
  // obtainHebrewFirstTime asserts the fresh sum equals this, so the "fresh fill"
  // proof is exact per-mode rather than hard-coding one table's convention.
  freshTranslationAccess: number;
  // Load the Hebrew source into a FRESH page for the FIRST time (a MISS), leaving
  // the target word rendered and clickable.
  loadFirstTime(actor: Actor): Promise<void>;
  // Re-load the SAME Hebrew (should be a HIT). OPTIONAL: a mode without this
  // cannot be round-tripped (passage generation — see generationMode), and the
  // type system forbids handing such a mode to runTranslationRoundtrip.
  loadSubsequentTime?(actor: Actor): Promise<void>;
  // After a first-time obtain: assert this mode's translation cache row(s) exist.
  assertTranslationCached(admin: SupabaseClient, actors: Actor[]): Promise<void>;
  // Current access_count sum across this mode's translation cache row(s) — a guest
  // HIT bumps it, which is the "served from cache, not re-paid" receipt.
  translationAccessSum(admin: SupabaseClient, actors: Actor[]): Promise<number>;
  // How many translation cache rows this run's source occupies (paste = 1, url = N
  // paragraphs, bible = 1 sefaria row). Every HIT bumps EACH row by +1, so one reuse
  // raises the access SUM by exactly this count — the exact per-reuse delta.
  translationRowCount(admin: SupabaseClient, actors: Actor[]): Promise<number>;
  // Delete exactly this mode's translation cache rows (word_definitions is global
  // and handled generically by the orchestrator).
  cleanupTranslation(admin: SupabaseClient, actors: Actor[]): Promise<void>;
  // Teardown proof: assert this mode's translation cache rows are gone.
  assertTranslationCleared(admin: SupabaseClient, actors: Actor[]): Promise<void>;
}

// A mode that CAN be round-tripped: it provides a subsequent-obtain. Only these
// are accepted by runTranslationRoundtrip — so generation (no subsequent) is a
// compile error there, not a runtime surprise.
export type RoundtripModeWithReuse = RoundtripMode & {
  loadSubsequentTime(actor: Actor): Promise<void>;
};

// --- paste mode ------------------------------------------------------------

// A distinctive Hebrew sentence for paste mode — vocalised so the define key is
// stable, and uncommon enough to be unlikely to pre-exist in the cache (the
// up-front clear guarantees the first pass is a MISS regardless).
const PASTE_TEXT = 'הַצִּפּוֹר הַכְּחֻלָּה שָׁרָה שִׁיר יָפֶה בַּבֹּקֶר'.normalize('NFC');
const PASTE_TARGET_WORD = 'הַצִּפּוֹר'.normalize('NFC');

/** All translation_cache keys a paste/url run touches: the mode's base texts ∪
 *  every chunk the actors' /translate calls actually sent ∪ extracted content. */
function translationCacheKeys(baseTexts: string[], actors: Actor[]): string[] {
  const captured = actors.flatMap((a) => [...a.translateTexts]);
  const extracted = actors.flatMap((a) =>
    a.capturedContent ? a.capturedContent.trim().split(/\n\n+/).filter(Boolean) : [],
  );
  return Array.from(
    new Set([...baseTexts, ...captured, ...extracted].map((t) => t.normalize('NFC'))),
  ).filter(Boolean);
}

/** paste mode — translation_cache only, no fixture/deploy dependency. Primary. */
export function pasteMode(): RoundtripModeWithReuse {
  async function load(actor: Actor) {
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
    await expect(page.getByText(PASTE_TARGET_WORD).first()).toBeVisible({ timeout: 30000 });
  }
  return {
    name: 'paste',
    targetWord: PASTE_TARGET_WORD,
    translateCountKey: 'translate',
    freshTranslationAccess: 0, // translation_cache inserts fresh at 0
    loadFirstTime: load,
    loadSubsequentTime: load, // same known text each time
    async assertTranslationCached(admin, actors) {
      const keys = translationCacheKeys([PASTE_TEXT], actors);
      await expect.poll(() => translationRowsPresent(admin, keys), { timeout: 15000 }).toBeGreaterThan(0);
    },
    translationAccessSum(admin, actors) {
      return translationAccessSum(admin, translationCacheKeys([PASTE_TEXT], actors));
    },
    translationRowCount(admin, actors) {
      return translationRowsPresent(admin, translationCacheKeys([PASTE_TEXT], actors));
    },
    async cleanupTranslation(admin, actors) {
      await deleteCacheRows(admin, { texts: translationCacheKeys([PASTE_TEXT], actors) });
    },
    async assertTranslationCleared(admin, actors) {
      expect(await translationRowsPresent(admin, translationCacheKeys([PASTE_TEXT], actors))).toBe(0);
    },
  };
}

// --- url mode --------------------------------------------------------------

// The owned fixture page used by url mode.
export const FIXTURE_URL =
  process.env.FIXTURE_ARTICLE_URL || 'https://learn-ivrit.com/test-fixtures/hebrew-article.html';
export const FIXTURE_TARGET_WORD = 'פְּרָחִים'.normalize('NFC');

/** Is the owned fixture actually deployed? learn-ivrit.com is an SPA that serves
 *  its shell (HTTP 200) for ANY path, so a 200 is not enough — require the
 *  fixture's own JSON-LD AND the distinctive word, exactly like the url spec. */
export async function probeFixture(
  fixtureUrl = FIXTURE_URL,
): Promise<{ reachable: boolean; skipReason: string; paragraphs: string[] }> {
  let html: string;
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
 *  caller via probeFixture). */
export function urlMode(
  fixtureUrl: string = FIXTURE_URL,
  targetWord: string = FIXTURE_TARGET_WORD,
): RoundtripModeWithReuse {
  async function load(actor: Actor) {
    const { page } = actor;
    await page.goto('/');
    await navButton(page, 'Translate').click();
    await page.getByRole('button', { name: /Load from URL/ }).click();
    const input = page.getByPlaceholder(/Enter URL/);
    await expect(input).toBeVisible({ timeout: 15000 });
    await input.fill(fixtureUrl);
    await page.getByRole('button', { name: 'Load', exact: true }).click();
    await expect(page.getByText(targetWord).first()).toBeVisible({ timeout: 30000 });
  }
  return {
    name: 'url',
    targetWord,
    translateCountKey: 'translate',
    freshTranslationAccess: 0, // translation_cache inserts fresh at 0 (per row)
    loadFirstTime: load,
    loadSubsequentTime: load,
    async assertTranslationCached(admin, actors) {
      const keys = translationCacheKeys([], actors);
      await expect.poll(() => translationRowsPresent(admin, keys), { timeout: 15000 }).toBeGreaterThan(0);
      // The URL-content cache (sefaria_cache) is AUTHENTICATED-ONLY: useTranslationPanel
      // only writes it under `if (!isGuest && user)`, and there is no server-side guest
      // fallback (unlike translate/define #327/#328). So a guest's URL load legitimately
      // leaves no sefaria_cache row — only require it when an authenticated actor loaded.
      if (actors.some((a) => a.spec.kind === 'authenticated')) {
        await expect.poll(() => sefariaRowPresent(admin, fixtureUrl), { timeout: 15000 }).toBe(true);
      }
    },
    translationAccessSum(admin, actors) {
      return translationAccessSum(admin, translationCacheKeys([], actors));
    },
    translationRowCount(admin, actors) {
      return translationRowsPresent(admin, translationCacheKeys([], actors));
    },
    async cleanupTranslation(admin, actors) {
      await deleteCacheRows(admin, { texts: translationCacheKeys([], actors), reference: fixtureUrl });
    },
    async assertTranslationCleared(admin, actors) {
      expect(await translationRowsPresent(admin, translationCacheKeys([], actors))).toBe(0);
      expect(await sefariaRowPresent(admin, fixtureUrl)).toBe(false);
    },
  };
}

// --- bible mode (DIFFERENT cache) ------------------------------------------

// The Bible passage used by bible mode. sefaria-fetch keys sefaria_cache by
// `${book}.${chapter}` (see useTranslationPanel.loadFromBible). The full
// translation lives in sefaria_cache, so a reload renders WITHOUT any /translate
// call — the "sefaria shortcut". A guest reuse still works because sefaria-fetch
// checks sefaria_cache SERVER-SIDE and bumps access_count (it always has — unlike
// translate/define, which only got the server-side check in #327/#328).
// A Bible passage for bible mode. The matcher (targetWordPattern) is a consonant
// skeleton, NOT a literal: the app renders Sefaria's Hebrew WITHOUT NFC-normalizing,
// so the on-screen word carries its niqqud in Sefaria's raw combining-mark ORDER
// (e.g. dagesh U+05BC before sheva U+05B0) — byte-different from an NFC literal
// though visually identical, and getByText is byte-exact. A skeleton that tolerates
// ANY interspersed points/marks (U+0591–U+05C7) between the letters matches
// regardless of mark order, vocalisation, or Sefaria version. targetWord stays the
// NFC literal, used only for messages and (as a fallback) cache-key seeding.
interface BiblePassage {
  book: string;
  chapter: number;
  targetWord: string;
  targetWordPattern: RegExp;
}

// Genesis 1 — the PATHOLOGICAL case, kept on purpose. The book's Hebrew name IS
// its first word (בראשית), so the nav label "בראשית 1 / Genesis 1" collides with
// the target word's skeleton — which is exactly why the click locator must be
// scoped to clickable word spans (see targetWordLocator). Genesis 1:1 also carries
// the enlarged-letter <big> drop-cap, exercising stripHtml harder than a plain verse.
const GENESIS_1: BiblePassage = {
  book: 'Genesis',
  chapter: 1,
  targetWord: 'בְּרֵאשִׁית'.normalize('NFC'),
  targetWordPattern: /ב[֑-ׇ]*ר[֑-ׇ]*א[֑-ׇ]*ש[֑-ׇ]*י[֑-ׇ]*ת/,
};

// II Chronicles 36 — the last chapter of the Tanach: the ORDINARY (non-colliding)
// counterpart to Genesis 1, and distinct in two ways no Genesis chapter is. Its
// reference has a SPACE in the book name ("II Chronicles.36" → %20), exercising
// reference encoding end-to-end; and it is the far END of the corpus. Its book name
// (דברי הימים ב) does not match its first word's skeleton, so there is no nav-label
// collision. targetWord = וַיִּקְחוּ, the first word of II Chronicles 36:1.
const II_CHRONICLES_36: BiblePassage = {
  book: 'II Chronicles',
  chapter: 36,
  targetWord: 'וַיִּקְחוּ'.normalize('NFC'),
  targetWordPattern: /ו[֑-ׇ]*י[֑-ׇ]*ק[֑-ׇ]*ח[֑-ׇ]*ו/,
};

/** bible mode — the translation is served from sefaria_cache (a DIFFERENT cache
 *  and a DIFFERENT endpoint than paste/url), proving the mode abstraction really
 *  does decouple the orchestrator from the cache. Parameterized by passage so one
 *  implementation covers several chapters (the spec registers one mode per passage). */
export function bibleMode(passage: BiblePassage = GENESIS_1): RoundtripModeWithReuse {
  const { book, chapter, targetWord, targetWordPattern } = passage;
  const reference = `${book}.${chapter}`;
  async function load(actor: Actor) {
    const { page } = actor;
    await page.goto('/');
    await navButton(page, 'Translate').click();
    await page.getByRole('button', { name: /Load from Bible/ }).click();
    // Book + chapter are now filterable comboboxes (type-to-search), not a
    // <select>/<input>. Open each, type to filter, pick the exact option. For
    // the chapter, the prefix filter narrows typing "<chapter>" to that option.
    await page.getByRole('combobox', { name: 'Select book' }).click();
    await page.getByPlaceholder('Search books…').fill(book);
    await page.getByRole('option', { name: new RegExp(book) }).first().click();
    await page.getByRole('combobox', { name: 'Select chapter' }).click();
    await page.getByPlaceholder('Search chapter…').fill(String(chapter));
    await page.getByRole('option', { name: String(chapter), exact: true }).click();
    await page.getByRole('button', { name: 'Load', exact: true }).click();
    // Wait for the CLICKABLE verse word, not just any match: the nav label
    // (e.g. "בראשית 1 / Genesis 1") can also match the points-optional skeleton
    // pattern, so match the cursor-pointer word span to prove the verse rendered.
    await expect(
      page.locator('span.cursor-pointer').filter({ hasText: targetWordPattern }).first(),
    ).toBeVisible({ timeout: 30000 });
  }
  return {
    name: `bible ${book} ${chapter}`,
    targetWord,
    targetWordPattern, // match raw Sefaria mark order, not NFC
    translateCountKey: 'sefariaFetch',
    freshTranslationAccess: 1, // sefaria_cache inserts fresh at access_count = 1
    loadFirstTime: load,
    loadSubsequentTime: load,
    async assertTranslationCached(admin) {
      await expect.poll(() => sefariaRowPresent(admin, reference), { timeout: 15000 }).toBe(true);
    },
    translationAccessSum(admin) {
      return sefariaAccessSum(admin, reference);
    },
    async translationRowCount(admin) {
      // The bible shortcut uses ONE sefaria_cache row; each hit bumps it by +1.
      return (await sefariaRowPresent(admin, reference)) ? 1 : 0;
    },
    async cleanupTranslation(admin) {
      await deleteCacheRows(admin, { reference });
    },
    async assertTranslationCleared(admin) {
      expect(await sefariaRowPresent(admin, reference)).toBe(false);
    },
  };
}

/** Mode builders for the spec's MODES list — one per Bible passage under test. */
export const bibleGenesis1 = (): RoundtripModeWithReuse => bibleMode(GENESIS_1);
export const bibleIIChronicles36 = (): RoundtripModeWithReuse => bibleMode(II_CHRONICLES_36);

// --- generation mode (obtain-first ONLY; cannot be round-tripped) ----------

// AI passage generation has NO content cache: generate-hebrew-passage makes a
// fresh, non-deterministic, PAID Gemini call every time and hardcodes
// cache_hit:false — there is nothing to reuse, and "generate again" yields
// DIFFERENT Hebrew (a different cache key), never a HIT. So this mode implements
// ONLY a first-time obtain and deliberately omits loadSubsequentTime — which
// means TypeScript rejects it at runTranslationRoundtrip (RoundtripModeWithReuse).
// Use runPassageCreation for it instead: obtain once, then stop.
//
// NOTE: not wired into any running spec by default (it would add real cost +
// non-determinism, and the generate UI flow needs a live validation pass). It is
// here to PROVE the mode abstraction cleanly expresses "a mode that can't be
// round-tripped", per the design.
export function generationMode(): RoundtripMode {
  async function load(actor: Actor) {
    const { page } = actor;
    await page.goto('/');
    await navButton(page, 'Translate').click();
    await page.getByRole('button', { name: /Generate with AI/ }).click();
    // The generate UI varies; the single durable signal is that Hebrew lands in
    // the display. Live-validate the exact controls before enabling a spec.
    await expect(page.locator('div[lang="he"]').first()).toBeVisible({ timeout: 60000 });
  }
  return {
    name: 'generation',
    targetWord: '', // nothing stable to click — generation is non-deterministic
    translateCountKey: 'translate',
    freshTranslationAccess: 0, // caches nothing; never round-tripped
    loadFirstTime: load,
    // no loadSubsequentTime — cannot be round-tripped (see note above)
    async assertTranslationCached() {
      // Nothing is cached by generation itself; the obtain-first proof is simply
      // that fresh Hebrew was produced (asserted in loadFirstTime). No-op.
    },
    async translationAccessSum() {
      return 0;
    },
    async translationRowCount() {
      return 0; // generation caches nothing
    },
    async cleanupTranslation() {
      /* no generation cache to clear */
    },
    async assertTranslationCleared() {
      /* nothing to clear */
    },
  };
}

// ===========================================================================
// Primitives — defined once, used once. Each owns its action AND its assertion.
// ===========================================================================

/** Wait until the per-chunk translate calls stop climbing, then let the edge
 *  function finish writing the cache. Generic over the mode's translate counter. */
async function settleObtain(actor: Actor, mode: RoundtripMode): Promise<void> {
  const key = mode.translateCountKey;
  await expect
    .poll(
      async () => {
        const before = actor.counts[key];
        await actor.page.waitForTimeout(1500);
        return actor.counts[key] === before;
      },
      { timeout: 30000 },
    )
    .toBe(true);
  await actor.page.waitForTimeout(1500);
}

/** Obtain the Hebrew for the FIRST time → assert a MISS (mode's edge fn called),
 *  DB-check the cache was populated, and return the rendered translation so later
 *  reuse steps can prove byte-identical rendering. */
export async function obtainHebrewFirstTime(
  actor: Actor,
  mode: RoundtripMode,
  admin: SupabaseClient,
): Promise<{ translation: string; rowCount: number }> {
  const before = actor.counts[mode.translateCountKey];
  await mode.loadFirstTime(actor);
  const translation = await readTranslation(actor.page);
  expect(translation.length, `[${actor.label}] first-time translation should render`).toBeGreaterThan(0);
  expect(
    actor.counts[mode.translateCountKey],
    `[${actor.label}] first obtain must call the edge fn (MISS)`,
  ).toBeGreaterThan(before);
  await settleObtain(actor, mode);
  // PRESENT after the first call.
  await mode.assertTranslationCached(admin, [actor]);
  // FRESH-FILL VALUE: a brand-new MISS inserts at the mode's fresh access_count (0 for
  // translation_cache / paste+url, 1 for sefaria_cache / bible — see
  // freshTranslationAccess). Exact, polled (the write may land slightly after render).
  // Reliable for paste/bible (one row); best-effort for url (multiple rows / timing).
  await expect
    .poll(() => mode.translationAccessSum(admin, [actor]), { timeout: 15000 })
    .toBe(mode.freshTranslationAccess);
  // How many rows this run occupies — the exact per-reuse access-sum delta.
  const rowCount = await mode.translationRowCount(admin, [actor]);
  return { translation, rowCount };
}

/** Obtain the SAME Hebrew a SUBSEQUENT time → assert a HIT, actor-aware:
 *  authenticated reads the cache client-side (no edge call); a guest can't read
 *  it (RLS) so the edge fn IS called but serves the cached row (access_count
 *  bumped). Render must be byte-identical to the first pass. */
export async function obtainHebrewSubsequentTime(
  actor: Actor,
  mode: RoundtripModeWithReuse,
  admin: SupabaseClient,
  expectedTranslation: string,
  allActors: Actor[],
  rowCount: number,
): Promise<void> {
  const callsBefore = actor.counts[mode.translateCountKey];
  const accessBefore = await mode.translationAccessSum(admin, allActors);

  await mode.loadSubsequentTime(actor);
  expect(
    await readTranslation(actor.page),
    `[${actor.label}] cached translation must match the first render`,
  ).toBe(expectedTranslation);

  if (actor.spec.kind === 'authenticated') {
    // Client reads the cache itself → no edge call at all. (The guest's edge call,
    // by contrast, can slip past the browser counter, so we do NOT assert a guest
    // call count — the exact access-sum bump below is the authoritative hit proof.)
    await actor.page.waitForTimeout(1500);
    expect(
      actor.counts[mode.translateCountKey],
      `[${actor.label}] authenticated reuse must NOT call the edge fn`,
    ).toBe(callsBefore);
  }

  // EXACT per-reuse hit: every HIT (authenticated client RPC OR guest edge) bumps
  // EACH row's access_count by +1, so one reuse raises the sum by exactly rowCount.
  // Poll-to-EXACT: the bumps are fire-and-forget async, so polling waits for the
  // value to settle, and a double-count overshoots and correctly fails.
  await expect
    .poll(() => mode.translationAccessSum(admin, allActors), { timeout: 15000 })
    .toBe(accessBefore + rowCount);
}

/** Locate the CLICKABLE target word on screen. Uses the mode's mark-order-tolerant
 *  pattern when set (bible — see targetWordPattern), else the literal targetWord.
 *
 *  The pattern branch scopes to a CLICKABLE word span (`span.cursor-pointer`).
 *  SyncedTextDisplay renders each word as its own `<span onClick>` with the
 *  `cursor-pointer` class; decorative text is not. Two non-clickable things would
 *  otherwise be picked by `.first()` ahead of the verse word and swallow the click
 *  (so no popup ever opens):
 *    • the enclosing `<p>` — a bare regex getByText matches it too (its text
 *      contains the word), and it has no per-word onClick;
 *    • the Bible nav label "<hebrewName> <chapter> / <name> <chapter>", whose
 *      hebrewName for Genesis is בראשית — the UNVOCALISED consonant skeleton
 *      ב-ר-א-ש-י-ת, which the (points-optional) pattern matches, and which sits
 *      ABOVE the verses in the DOM. It is a plain <span>, not cursor-pointer.
 *  Constraining to `span.cursor-pointer` excludes both and resolves only to the
 *  clickable verse word. (The literal-string branch doesn't need this — getByText
 *  (string) returns the smallest matching element, i.e. the word span.) */
function targetWordLocator(actor: Actor, mode: RoundtripMode) {
  return mode.targetWordPattern
    ? actor.page.locator('span.cursor-pointer').filter({ hasText: mode.targetWordPattern }).first()
    : actor.page.getByText(mode.targetWord).first();
}

/** Click the target word and wait for the definition popup (actor-agnostic). */
async function clickWord(actor: Actor, mode: RoundtripMode): Promise<void> {
  await targetWordLocator(actor, mode).click();
  await expect(actor.page.getByTestId('word-definition-popup')).toBeVisible({ timeout: 30000 });
}

/** Define the word for the FIRST time → assert the definition RENDERS and the
 *  word_definitions row is PRESENT (the cache got populated). Returns the rendered
 *  definition and the app's exact raw key for the reuse steps.
 *
 *  We deliberately do NOT assert a network MISS here. word_definitions is GLOBAL +
 *  PERSISTENT, so the target word is usually already cached on the shared TEST
 *  backend, and an AUTHENTICATED client serves such a word from the cache
 *  CLIENT-SIDE with no /define call at all. Trying to force a guaranteed first-click
 *  network miss (delete the row, reload, re-click) proved unreliable — the client
 *  keeps serving the word without a round-trip even after the row is confirmed
 *  deleted. So population is proven by the row being PRESENT, and the real
 *  cache-reuse behaviour (#327/#328) is proven by defineSubsequentTime below, whose
 *  actor-aware HIT assertions don't fight the cache. */
export async function defineFirstTime(
  actor: Actor,
  mode: RoundtripMode,
  admin: SupabaseClient,
): Promise<{ definition: string; key: string }> {
  await clickWord(actor, mode);
  const definition = await readDefinition(actor.page);
  expect(definition.length, `[${actor.label}] first-time definition should render`).toBeGreaterThan(0);

  // The app's exact RAW word_definitions key, captured off the REST SELECT (fires
  // on hit or miss). Used for byte-exact DB reads in the reuse steps + teardown.
  const key = actor.observedDefineKey || actor.defineWord || mode.targetWord;

  // PRESENT + exact FRESH-FILL VALUE: a brand-new define inserts access_count = 1
  // (define.ts upsert). `.toBe(1)` both proves the row exists and that this was a
  // genuinely fresh fill. CAVEAT: this only holds if the up-front cleanup actually
  // cleared any pre-existing GLOBAL row for this word; if it surfaces as > 1 in CI,
  // the cleanup didn't match the stored key (the normalization issue) — that is a
  // real signal to report, NOT something to paper over.
  await expect.poll(() => definitionAccess(admin, key), { timeout: 15000 }).toBe(1);
  return { definition, key };
}

/** Define the SAME word a SUBSEQUENT time → assert a HIT, actor-aware. Render must
 *  be byte-identical in both cases.
 *   - authenticated: the client reads word_definitions itself (RLS allows it) and
 *     serves WITHOUT a /define POST → assert the browser call-counter is unchanged.
 *   - guest: the client's read is RLS-blocked, so it DOES POST /define and the edge
 *     fn serves it from the server-side cache (#328). We prove that server-side hit
 *     by the word_definitions.access_count BUMP, NOT by the browser /define call
 *     counter: a guest's unauthenticated POST can slip past the page.route counter
 *     (observed: the POST fires per the Playwright trace, yet the counter reads 0),
 *     so the counter is unreliable here while the server-side access_count bump is
 *     the authoritative signal that the guest reached the cache. */
export async function defineSubsequentTime(
  actor: Actor,
  mode: RoundtripMode,
  admin: SupabaseClient,
  expectedDefinition: string,
  key: string,
): Promise<void> {
  // `key` is the canonical RAW word_definitions key the initiator established, so
  // DB reads here are byte-exact against the stored row (not an NFC guess).
  const callsBefore = actor.counts.define;
  const accessBefore = (await definitionAccess(admin, key)) ?? 0;

  await clickWord(actor, mode);
  expect(
    await readDefinition(actor.page),
    `[${actor.label}] cached definition must match the first render`,
  ).toBe(expectedDefinition);

  if (actor.spec.kind === 'authenticated') {
    // Client reads word_definitions itself (RLS allows it) → no /define POST.
    await actor.page.waitForTimeout(1500);
    expect(actor.counts.define, `[${actor.label}] authenticated reuse must NOT call /define`).toBe(callsBefore);
  }

  // EXACT per-reuse hit: every HIT bumps the definition row by +1 — the authenticated
  // client's update (useWordDefinitionPopup) OR the guest edge serving from the
  // server-side cache (#328). This access_count bump is the authoritative hit proof
  // for BOTH kinds (the guest's unauthenticated /define POST can slip past the
  // browser counter, so we no longer assert that count — see #336). Poll-to-EXACT so
  // the async bump settles and a double-count overshoots and correctly fails.
  await expect.poll(() => definitionAccess(admin, key), { timeout: 15000 }).toBe(accessBefore + 1);
}

// ===========================================================================
// Orchestrator + cleanup — pure composition over the four primitives.
// ===========================================================================

/** Every word_definitions key a run might touch: the mode's target word ∪ every
 *  word the actors' /define calls actually sent. */
function definitionWords(mode: RoundtripMode, actors: Actor[]): string[] {
  return Array.from(
    new Set(
      [mode.targetWord, ...actors.flatMap((a) => [a.defineWord, a.observedDefineKey])].filter(Boolean),
    ),
  );
}

/** The RAW (un-normalized) word_definitions keys the actors actually queried —
 *  the byte-exact keys rows are stored under. Deleted/asserted exactly. */
function rawDefinitionKeys(actors: Actor[]): string[] {
  return Array.from(new Set(actors.map((a) => a.observedDefineKey).filter(Boolean)));
}

/** Delete this run's rows (mode's translation cache + the global word_definitions)
 *  via the service role. Run up front (robust to a prior crashed run) and in teardown.
 *  Deletes word_definitions both by NFC-normalized candidates AND by the raw keys
 *  the client actually used, so a non-NFC stored key can't survive. */
async function clearRun(admin: SupabaseClient, mode: RoundtripMode, actors: Actor[]): Promise<void> {
  await mode.cleanupTranslation(admin, actors);
  await deleteCacheRows(admin, {
    words: definitionWords(mode, actors),
    rawWords: rawDefinitionKeys(actors),
  });
}

/**
 * Run the full cross-actor roundtrip for `mode` over an ordered actor list.
 * actors[0] INITIATES (obtain+define first, then its own subsequent reuse);
 * every later actor reuses. The two scenarios differ ONLY in the list order.
 */
export async function runTranslationRoundtrip(
  browser: Browser,
  admin: SupabaseClient,
  mode: RoundtripModeWithReuse,
  specs: ActorSpec[],
): Promise<void> {
  if (specs.length < 2) throw new Error('runTranslationRoundtrip needs at least an initiator + one reuser');
  const actors: Actor[] = [];
  for (const spec of specs) actors.push(await makeActor(browser, spec));
  const [initiator, ...reusers] = actors;

  try {
    // Up-front clear so pass 1 is a guaranteed MISS even after a prior crashed run.
    await clearRun(admin, mode, actors);

    // ABSENT at the outset: the translation cache must be empty before we populate
    // it (proves the first obtain genuinely fills it rather than riding a stale row).
    await mode.assertTranslationCleared(admin, actors);

    // --- Initiator: obtain + define for the FIRST TIME (populate the caches) ---
    // rowCount = how many translation rows this source occupies (the exact per-reuse
    // access-sum delta). defineFirstTime returns the canonical RAW word_definitions
    // key, so every reuse check below reads the stored row byte-exactly.
    const { translation, rowCount } = await obtainHebrewFirstTime(initiator, mode, admin);
    const { definition, key: defineKey } = await defineFirstTime(initiator, mode, admin);

    // --- Initiator: SUBSEQUENT obtain + define (its own same-actor reuse) -------
    await obtainHebrewSubsequentTime(initiator, mode, admin, translation, actors, rowCount);
    await defineSubsequentTime(initiator, mode, admin, definition, defineKey);

    // --- Each later actor: SUBSEQUENT obtain + define (cross-actor reuse) -------
    // Net result after all H = actors.length hits: each translation row 0 → H
    // (sum = H × rowCount); the definition row 1 → 1 + H.
    for (const actor of reusers) {
      await obtainHebrewSubsequentTime(actor, mode, admin, translation, actors, rowCount);
      await defineSubsequentTime(actor, mode, admin, definition, defineKey);
    }
  } finally {
    await clearRun(admin, mode, actors);
    // Prove cleanup removed our rows (and that the deletes used the same keys as
    // the writes). Trivially satisfied when nothing was written.
    await mode.assertTranslationCleared(admin, actors);
    for (const w of [...definitionWords(mode, actors), ...rawDefinitionKeys(actors)]) {
      expect(await definitionAccess(admin, w), `word_definitions row for "${w}" should be cleared`).toBeNull();
    }
    for (const a of actors) await a.dispose();
  }
}

/**
 * Passage-generation flow: obtain Hebrew for the FIRST TIME, then STOP. There is
 * no subsequent obtain and no define — generation has no content cache (every
 * call is a fresh paid non-deterministic Gemini call; cache_hit hardcoded false),
 * so there is nothing to reuse. This exists to show the mode abstraction handles
 * a non-round-trippable input cleanly; it is not wired into CI by default.
 */
export async function runPassageCreation(
  browser: Browser,
  admin: SupabaseClient,
  mode: RoundtripMode,
  spec: ActorSpec,
): Promise<void> {
  const actor = await makeActor(browser, spec);
  try {
    await obtainHebrewFirstTime(actor, mode, admin);
  } finally {
    await actor.dispose();
  }
}
