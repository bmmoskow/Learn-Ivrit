import { test, expect, type Page } from '../support/mock-backend';

// UI suite (MOCKED backend): the Bible book + chapter COMBOBOXES — how the user
// picks a passage, in a real rendered browser, deterministic and backend-free.
//
// WHY THIS LIVES HERE (and is NOT a duplicate):
//   • BibleInput.unittest.tsx covers the prefix-filter logic at the component
//     level (which options survive a given query).
//   • bible-navigation.spec.ts covers Prev/Next NAVIGATION after a chapter loads.
// Neither proves the real-browser PICKER seam: opening each combobox, choosing a
// book straight from the list, narrowing it by typing, and the real cmdk filter
// hiding every option when the text can't be a front-anchored prefix (the shape
// of the old out-of-range/typo problem, now surfaced as "nothing to pick"). That
// interaction belongs in the mocked UI suite — fast, deterministic, no Sefaria.
//
// Guest mode + a per-chapter sefaria-fetch stub (same as bible-navigation) so the
// one happy-path case can actually load and render content; the pure
// selection/filter cases don't depend on it.

const navButton = (page: Page, name: string) =>
  page.getByRole('button', { name, exact: true }).filter({ visible: true }).first();

const bookCombobox = (page: Page) => page.getByRole('combobox', { name: 'Select book' });
const chapterCombobox = (page: Page) => page.getByRole('combobox', { name: 'Select chapter' });

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    try {
      localStorage.setItem('guestMode', 'true');
    } catch {
      /* storage unavailable */
    }
  });

  // Distinct content per chapter so a real load is PROVABLE: `מילה<chapter>` can
  // only appear if that chapter actually loaded.
  await page.route('**/functions/v1/sefaria-fetch*', (route) => {
    const url = new URL(route.request().url());
    const reference = url.searchParams.get('reference') ?? '';
    const chapter = reference.split('.')[1] ?? '?';
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ he: [`מילה${chapter}`] }),
    });
  });

  await page.goto('/');
  // Open the Bible input.
  await navButton(page, 'Translate').click();
  await page.getByRole('button', { name: /Load from Bible/ }).click();
});

test.describe('Bible book combobox (mocked backend)', () => {
  test('picks a book straight from the dropdown (no typing)', async ({ page }) => {
    await bookCombobox(page).click();
    // With nothing typed, every book is listed; choose one directly.
    await page.getByRole('option', { name: /Genesis/ }).click();
    await expect(bookCombobox(page)).toContainText('Genesis');
  });

  test('picks a book by typing a prefix filter', async ({ page }) => {
    await bookCombobox(page).click();
    await page.getByPlaceholder('Search books…').fill('Exod');
    await expect(page.getByRole('option', { name: /Exodus/ })).toBeVisible();
    // The prefix narrows to Exodus alone — no Genesis.
    await expect(page.getByRole('option', { name: /Genesis/ })).toHaveCount(0);
    await page.getByRole('option', { name: /Exodus/ }).click();
    await expect(bookCombobox(page)).toContainText('Exodus');
  });

  test('narrows a multi-match prefix, then picks (filter + choose)', async ({ page }) => {
    await bookCombobox(page).click();
    // "P" is a front-anchored prefix of both Psalms and Proverbs.
    await page.getByPlaceholder('Search books…').fill('P');
    await expect(page.getByRole('option', { name: /Psalms/ })).toBeVisible();
    await expect(page.getByRole('option', { name: /Proverbs/ })).toBeVisible();
    // Narrow to "Ps" → Psalms only.
    await page.getByPlaceholder('Search books…').fill('Ps');
    await expect(page.getByRole('option', { name: /Psalms/ })).toBeVisible();
    await expect(page.getByRole('option', { name: /Proverbs/ })).toHaveCount(0);
    await page.getByRole('option', { name: /Psalms/ }).click();
    await expect(bookCombobox(page)).toContainText('Psalms');
  });

  test('shows no options when the book filter matches nothing', async ({ page }) => {
    await bookCombobox(page).click();
    // Letters that are not a front-anchored prefix of any book name (or its
    // Hebrew) — the misuse case: the dropdown empties and says so.
    await page.getByPlaceholder('Search books…').fill('zzq');
    await expect(page.getByRole('option')).toHaveCount(0);
    await expect(page.getByText('No match')).toBeVisible();
  });
});

test.describe('Bible chapter combobox (mocked backend)', () => {
  // Pick Genesis (50 chapters) so the chapter combobox is enabled and bounded.
  test.beforeEach(async ({ page }) => {
    await bookCombobox(page).click();
    await page.getByRole('option', { name: /Genesis/ }).click();
    await expect(chapterCombobox(page)).toBeEnabled();
  });

  test('picks a valid chapter via the filter and loads it', async ({ page }) => {
    await chapterCombobox(page).click();
    await page.getByPlaceholder('Search chapter…').fill('12');
    await page.getByRole('option', { name: '12', exact: true }).click();
    await expect(chapterCombobox(page)).toContainText('12');

    await page.getByRole('button', { name: 'Load', exact: true }).click();
    // The dropdown/filter path culminates in a real load: chapter 12 renders.
    await expect(page.getByText('מילה12').first()).toBeVisible();
    await expect(page.getByText(/Genesis 12(?!\d)/)).toBeVisible();
  });

  test('shows no options when the chapter filter matches nothing (99 in Genesis)', async ({
    page,
  }) => {
    await chapterCombobox(page).click();
    // Genesis has 50 chapters; no chapter number starts with "99", so the
    // prefix filter empties the list — the structural replacement for the old
    // out-of-range (999) request.
    await page.getByPlaceholder('Search chapter…').fill('99');
    await expect(page.getByRole('option')).toHaveCount(0);
    await expect(page.getByText('No match')).toBeVisible();
  });
});
