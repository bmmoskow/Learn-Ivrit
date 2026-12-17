import { test, expect, type Page } from '../support/mock-backend';

// UI suite (MOCKED backend): Bible chapter navigation END-TO-END in a real
// rendered browser, deterministic and backend-free.
//
// WHY THIS LIVES HERE (and is NOT a duplicate of the unit tests):
//   • BibleNavigationBar.unittest.tsx already covers the BUTTONS in isolation —
//     their disabled state from canNavigatePrev/Next and that a click fires
//     navigateChapter('prev'|'next').
//   • useTranslationPanel.unittest.tsx already covers the NAV LOGIC — navigateChapter
//     incrementing/decrementing and calling loadFromBible, and the canNavigate*
//     boundary predicates.
// What NEITHER can prove (they mock loadFromBible / render the bar in isolation) is
// the INTEGRATION SEAM in a real browser: clicking the actual Next/Prev button →
// loadFromBible runs → the ADJACENT chapter's content re-renders AND the nav label
// updates → and the boundary buttons disable against the REAL book chapter count
// (Genesis = 50, from src/data/bibleBooks.ts). That seam belongs in the mocked UI
// suite — fast and deterministic, no real Sefaria — not e2e.
//
// The mock-backend fixture returns a guest (signed-out) session, so loadFromBible
// always takes the fetch() path to /sefaria-fetch (the client-side sefaria_cache
// read is authenticated-only). We OVERRIDE that route to return DISTINCT content
// per chapter — `מילה<chapter>` — so a correct re-render is PROVABLE: the token
// `מילה4` can only appear if chapter 4 actually loaded, not merely if a label ticked.

const navButton = (page: Page, name: string) =>
  page.getByRole('button', { name, exact: true }).filter({ visible: true }).first();

// Register the per-chapter sefaria-fetch stub + enter guest mode BEFORE navigating.
// This runs after the mock-backend fixture's broad `**/functions/v1/**` stub, so
// (last-registered wins in Playwright) this more specific route takes precedence.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    try {
      localStorage.setItem('guestMode', 'true');
    } catch {
      /* storage unavailable */
    }
  });

  await page.route('**/functions/v1/sefaria-fetch*', (route) => {
    const url = new URL(route.request().url());
    const reference = url.searchParams.get('reference') ?? '';
    const chapter = reference.split('.')[1] ?? '?';
    // One verse carrying a chapter-stamped Hebrew token. The app formats it as
    // "(1) מילה<chapter>" and renders each whitespace-split word as its own
    // clickable span, so `מילה<chapter>` becomes a findable word on screen.
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ he: [`מילה${chapter}`] }),
    });
  });

  await page.goto('/');
});

// Open the Bible input and load a specific Genesis chapter from a fresh page.
async function loadGenesisChapter(page: Page, chapter: number) {
  await navButton(page, 'Translate').click();
  await page.getByRole('button', { name: /Load from Bible/ }).click();
  // Book combobox: open, type to filter, pick Genesis.
  await page.getByRole('combobox', { name: 'Select book' }).click();
  await page.getByPlaceholder('Search books…').fill('Genesis');
  await page.getByRole('option', { name: /Genesis/ }).click();
  // Chapter combobox: open, type the number, pick the exact chapter. The prefix
  // filter means typing "50" narrows to the single "50" option.
  await page.getByRole('combobox', { name: 'Select chapter' }).click();
  await page.getByPlaceholder('Search chapter…').fill(String(chapter));
  await page.getByRole('option', { name: String(chapter), exact: true }).click();
  await page.getByRole('button', { name: 'Load', exact: true }).click();
}

// Precise label matcher: `Genesis 3(?!\d)` must not match "Genesis 30"/"Genesis 4".
const chapterLabel = (page: Page, chapter: number) =>
  page.getByText(new RegExp(`Genesis ${chapter}(?!\\d)`));
const chapterToken = (page: Page, chapter: number) => page.getByText(`מילה${chapter}`).first();
const prevButton = (page: Page) => page.getByTitle('Previous chapter');
const nextButton = (page: Page) => page.getByTitle('Next chapter');

test.describe('Bible chapter navigation (mocked backend)', () => {
  test('navigates Next/Prev through chapters, re-rendering content, and disables Prev at chapter 1', async ({
    page,
  }) => {
    // 1) Interior chapter: Genesis 3 loads; both directions available.
    await loadGenesisChapter(page, 3);
    await expect(chapterLabel(page, 3)).toBeVisible();
    await expect(chapterToken(page, 3)).toBeVisible();
    await expect(prevButton(page)).toBeEnabled();
    await expect(nextButton(page)).toBeEnabled();

    // 2) Next → Genesis 4. The token `מילה4` proves loadFromBible actually
    //    re-rendered the adjacent chapter, not just advanced a label.
    await nextButton(page).click();
    await expect(chapterLabel(page, 4)).toBeVisible();
    await expect(chapterToken(page, 4)).toBeVisible();

    // 3) Prev → back to Genesis 3.
    await prevButton(page).click();
    await expect(chapterLabel(page, 3)).toBeVisible();
    await expect(chapterToken(page, 3)).toBeVisible();

    // 4) Lower boundary: click Prev down to chapter 1 (3 → 2 → 1). At chapter 1,
    //    Prev is DISABLED (no chapter 0) and Next stays ENABLED.
    await prevButton(page).click();
    await expect(chapterLabel(page, 2)).toBeVisible();
    await expect(chapterToken(page, 2)).toBeVisible();

    await prevButton(page).click();
    await expect(chapterLabel(page, 1)).toBeVisible();
    await expect(chapterToken(page, 1)).toBeVisible();
    await expect(prevButton(page)).toBeDisabled();
    await expect(nextButton(page)).toBeEnabled();
  });

  test('disables Next at the last chapter (Genesis 50)', async ({ page }) => {
    // Upper boundary against the REAL chapter count (Genesis = 50). Loaded
    // directly through the input flow (fresh page per test).
    await loadGenesisChapter(page, 50);
    await expect(chapterLabel(page, 50)).toBeVisible();
    await expect(chapterToken(page, 50)).toBeVisible();
    await expect(nextButton(page)).toBeDisabled();
    await expect(prevButton(page)).toBeEnabled();
  });
});
