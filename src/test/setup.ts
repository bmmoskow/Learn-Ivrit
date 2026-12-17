import { configure } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { vi } from "vitest";

// Give async queries (findBy*/waitFor) a generous default timeout. A few heavy
// in-process integration tests cold-import large deps (e.g. react-markdown for
// the Markdown pages) and legitimately take several seconds on a loaded machine
// (e.g. with the local Supabase Docker stack running); the Testing Library
// default of 1000ms — and even the per-test 5000ms some tests set — flakes under
// that load although the element does eventually appear. Kept below vitest's
// testTimeout (15s, see vitest.unit.config.ts) so a genuinely-missing element
// still fails as a clear "unable to find" error rather than a vitest timeout.
configure({ asyncUtilTimeout: 10000 });

// Minimal Deno shim so Supabase Edge Function code can run under Vitest/Node.
// Deno.env.get() returns undefined, so config constants fall through to their defaults.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).Deno = { env: { get: () => undefined } };

// Mock environment variables
import.meta.env.VITE_SUPABASE_URL = "https://test.supabase.co";
import.meta.env.VITE_SUPABASE_ANON_KEY = "test-anon-key";

// Mock localStorage for jsdom
const localStorageMock = {
  getItem: vi.fn(),
  setItem: vi.fn(),
  removeItem: vi.fn(),
  clear: vi.fn(),
  length: 0,
  key: vi.fn(),
};

Object.defineProperty(globalThis, "localStorage", {
  value: localStorageMock,
  writable: true,
});

// Polyfill for Radix UI components that use pointer capture
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}

if (!Element.prototype.releasePointerCapture) {
  Element.prototype.releasePointerCapture = () => {};
}

// Polyfill for scrollIntoView used by Radix UI Select
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

// Polyfill ResizeObserver, which cmdk (Command/Combobox) instantiates on mount.
// jsdom doesn't implement it, so a no-op class is enough to let it render.
if (!("ResizeObserver" in globalThis)) {
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  (globalThis as unknown as { ResizeObserver: typeof ResizeObserverStub }).ResizeObserver =
    ResizeObserverStub;
}

// Mock Supabase client
vi.mock("../../supabase/client", () => ({
  supabase: {
    auth: {
      getSession: vi.fn(() => Promise.resolve({ data: { session: null }, error: null })),
      onAuthStateChange: vi.fn(() => ({ data: { subscription: { unsubscribe: vi.fn() } } })),
    },
    from: vi.fn(() => ({
      select: vi.fn(() => ({
        eq: vi.fn(() => ({
          maybeSingle: vi.fn(() => Promise.resolve({ data: null, error: null })),
        })),
        order: vi.fn(() => ({
          limit: vi.fn(() => ({
            maybeSingle: vi.fn(() => Promise.resolve({ data: null, error: null })),
          })),
        })),
      })),
      insert: vi.fn(() => Promise.resolve({ data: null, error: null })),
      update: vi.fn(() => ({
        eq: vi.fn(() => Promise.resolve({ data: null, error: null })),
      })),
    })),
  },
}));
