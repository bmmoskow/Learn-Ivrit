import { Loader2, Book } from "lucide-react";
import { BIBLE_BOOKS } from "../../../data/bibleBooks";
import { Combobox, type ComboboxItem } from "./Combobox";

interface BibleInputProps {
  selectedBook: string;
  selectedChapter: number;
  loadingBible: boolean;
  error?: string;
  setSelectedBook: (book: string) => void;
  setSelectedChapter: (chapter: number) => void;
  setShowBibleInput: (show: boolean) => void;
  loadFromBible: () => void;
}

export function BibleInput({
  selectedBook,
  selectedChapter,
  loadingBible,
  error,
  setSelectedBook,
  setSelectedChapter,
  setShowBibleInput,
  loadFromBible,
}: BibleInputProps) {
  const currentBook = BIBLE_BOOKS.find((b) => b.name === selectedBook);

  // Book options: filter on "hebrewName name" (so typing "gen" or hebrew both
  // work); render "hebrewName (name)" to match today's option text, keeping the
  // English name present so a test can target it by accessible name.
  const bookItems: ComboboxItem[] = BIBLE_BOOKS.map((book) => ({
    value: book.name,
    filterValue: `${book.hebrewName} ${book.name}`,
    label: `${book.hebrewName} (${book.name})`,
  }));

  // Chapter options: 1..chapters for the selected book. Bounded by the real
  // corpus (max 150), so an out-of-range value is simply not in the list.
  const chapterItems: ComboboxItem[] = currentBook
    ? Array.from({ length: currentBook.chapters }, (_, i) => {
        const n = String(i + 1);
        return { value: n, filterValue: n, label: n };
      })
    : [];

  // Prefix filter: an option matches only when the typed text is a prefix
  // starting at the FRONT OF A WORD (case-insensitive) — a real front-anchored
  // prefix, not cmdk's default fuzzy subsequence. So for books "p" → Psalms +
  // Proverbs, "ps" → Psalms only, and "sl" (letters out of order) → nothing.
  // Anchoring at each word boundary (not just the string start) keeps numbered
  // and Hebrew names findable ("sam" → I/II Samuel) and lets a full multi-word
  // name like "Song of Songs" match too. Chapters are a single token, so "1" →
  // 1, 10-19, 100-150 (not 21/31).
  const prefixFilter = (value: string, search: string) => {
    const q = search.trim().toLowerCase();
    if (!q) return 1;
    const name = value.toLowerCase();
    const anchors = [0];
    for (const m of name.matchAll(/\s+/g)) anchors.push((m.index ?? 0) + m[0].length);
    return anchors.some((i) => name.startsWith(q, i)) ? 1 : 0;
  };

  return (
    <div className="h-full flex flex-col items-center justify-center space-y-4">
      <div className="w-full max-w-md space-y-3">
        <div className="flex flex-col gap-3">
          <Combobox
            items={bookItems}
            value={selectedBook}
            selectedLabel={currentBook ? `${currentBook.hebrewName} (${currentBook.name})` : undefined}
            placeholder="Search books…"
            searchPlaceholder="Search books…"
            emptyText="No match"
            ariaLabel="Select book"
            onSelect={(book) => setSelectedBook(book)}
            filter={prefixFilter}
          />
          <div className="flex gap-2">
            <div className="flex-1">
              <Combobox
                items={chapterItems}
                value={selectedChapter ? String(selectedChapter) : ""}
                selectedLabel={selectedChapter ? String(selectedChapter) : undefined}
                placeholder="Type or pick a chapter…"
                disabledPlaceholder="Select a book first"
                searchPlaceholder="Search chapter…"
                emptyText="No match"
                ariaLabel="Select chapter"
                disabled={!selectedBook}
                onSelect={(n) => setSelectedChapter(Number(n))}
                filter={prefixFilter}
              />
            </div>
            <button
              onClick={() => loadFromBible()}
              disabled={!selectedBook || !selectedChapter || loadingBible}
              className="px-4 py-2 bg-purple-600 text-white rounded-lg hover:bg-purple-700 transition disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
            >
              {loadingBible ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  Loading...
                </>
              ) : (
                <>
                  <Book className="w-4 h-4" />
                  Load
                </>
              )}
            </button>
          </div>
        </div>
        {error && (
          <div className="mt-3 p-3 bg-red-50 border border-red-200 text-red-700 rounded-lg text-sm">
            {error}
          </div>
        )}
        <button
          onClick={() => {
            setShowBibleInput(false);
            setSelectedBook("");
            setSelectedChapter(1);
          }}
          className="text-sm text-gray-600 hover:text-gray-800"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}
