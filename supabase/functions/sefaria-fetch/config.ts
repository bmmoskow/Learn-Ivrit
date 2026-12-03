// Sefaria API configuration
export const SEFARIA_API_BASE_URL = "https://www.sefaria.org/api/texts";

// Cache configuration (in days) - values from Supabase secrets with sensible defaults
export const CACHE_CONFIG = {
  maxAgeDays: parseInt(Deno.env.get("SEFARIA_CACHE_MAX_AGE_DAYS") || "30", 10),
  staleAfterDays: parseInt(Deno.env.get("SEFARIA_CACHE_STALE_AFTER_DAYS") || "7", 10),
};

// CORS headers
export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

export function getSefariaUrl(reference: string): string {
  return `${SEFARIA_API_BASE_URL}/${reference}?context=0`;
}

/**
 * Does a Sefaria /texts response carry no usable Hebrew passage?
 *
 * Sefaria answers some bad references with HTTP 200 and an `{ error }` body
 * (and no verses) rather than a non-2xx status — e.g. a chapter past the end of
 * a book ("Genesis ends at Chapter 50."). Those must NOT be treated as a hit:
 * returning them would render a blank panel with no error, and caching them
 * would poison the shared sefaria_cache so every later reader gets the blank
 * too. This detects that case (and a genuinely empty `he`) so the caller can
 * fail loudly and skip the cache.
 */
export function isEmptySefariaPassage(data: unknown): boolean {
  if (!data || typeof data !== "object") return true;

  const record = data as { error?: unknown; he?: unknown };
  if (record.error) return true;

  return !hasHebrewText(record.he);
}

// `he` is an array of verse strings for a chapter, a string for a single
// segment, and can nest arrays for complex refs — true only if some leaf holds
// non-whitespace text.
function hasHebrewText(he: unknown): boolean {
  if (typeof he === "string") return he.trim().length > 0;
  if (Array.isArray(he)) return he.some(hasHebrewText);
  return false;
}
