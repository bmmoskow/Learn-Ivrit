import { describe, it, expect } from "vitest";
import { isEmptySefariaPassage, getSefariaUrl } from "./config.ts";

// The sefaria-fetch logic lives inside a Deno.serve() handler in index.ts, so
// the testable seam is the pure helper it calls before caching/returning. These
// cover the case that motivated it: Sefaria answers a bad reference (e.g. a
// chapter past the end of a book) with HTTP 200 and an { error } body rather
// than a non-2xx status, which must be treated as a miss so the client fails
// loudly and the error body never poisons the shared sefaria_cache.
describe("sefaria-fetch config", () => {
  describe("isEmptySefariaPassage", () => {
    it("is true for an { error } body (Sefaria's out-of-range 200)", () => {
      expect(isEmptySefariaPassage({ error: "Genesis ends at Chapter 50." })).toBe(true);
    });

    it("is true when there is no `he` field", () => {
      expect(isEmptySefariaPassage({ text: ["In the beginning"] })).toBe(true);
    });

    it("is true for an empty `he` array", () => {
      expect(isEmptySefariaPassage({ he: [] })).toBe(true);
    });

    it("is true for a `he` that is only whitespace/empty strings", () => {
      expect(isEmptySefariaPassage({ he: ["", "   "] })).toBe(true);
      expect(isEmptySefariaPassage({ he: "" })).toBe(true);
    });

    it("is true for null / non-object input", () => {
      expect(isEmptySefariaPassage(null)).toBe(true);
      expect(isEmptySefariaPassage(undefined)).toBe(true);
      expect(isEmptySefariaPassage("nope")).toBe(true);
    });

    it("is false for a real chapter (non-empty `he` array)", () => {
      expect(isEmptySefariaPassage({ he: ["בְּרֵאשִׁית", "וְהָאָרֶץ"] })).toBe(false);
    });

    it("is false for a single verse (`he` as a non-empty string)", () => {
      expect(isEmptySefariaPassage({ he: "וַיְהִי אוֹר" })).toBe(false);
    });

    it("is false when text is nested one level (complex refs)", () => {
      expect(isEmptySefariaPassage({ he: [["", "בְּרֵאשִׁית"]] })).toBe(false);
    });

    it("still treats an { error } body as empty even if `he` has text", () => {
      expect(isEmptySefariaPassage({ error: "boom", he: ["בְּרֵאשִׁית"] })).toBe(true);
    });
  });

  describe("getSefariaUrl", () => {
    it("builds the /texts URL with context=0", () => {
      expect(getSefariaUrl("Genesis.1")).toBe(
        "https://www.sefaria.org/api/texts/Genesis.1?context=0",
      );
    });
  });
});
