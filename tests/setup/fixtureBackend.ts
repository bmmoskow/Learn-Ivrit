// Shared backend resolution for the real-backend e2e fixture (auth.setup.ts)
// and its teardown (auth.teardown.ts). Keeping it in one place means setup and
// teardown always agree on WHICH backend they target and HOW they authenticate —
// so the run can never create a user against one project and try to delete it
// against another.
//
// Resolution order matches playwright.config's build: prefer .env.local (written
// locally by `npm run sandbox:start` for the Docker stack, or `npm run
// sandbox:test-env` to point at the hosted TEST project), then process.env (how
// CI supplies the pipeline environment's secrets).
import fs from 'fs';
import path from 'path';

// Playwright runs from the repo root (where playwright.config.ts lives), so cwd
// is the project root. Using it keeps these files ESM-safe (no __dirname).
export const REPO_ROOT = process.cwd();
const AUTH_DIR = path.resolve(REPO_ROOT, 'playwright/.auth');

// The Playwright storageState — a genuine signed-in Supabase session.
export const AUTH_FILE = path.join(AUTH_DIR, 'user.json');

// A SECOND distinct authenticated fixture user. The cross-actor cache-roundtrip
// scenarios (tests/e2e/cache-roundtrip-*.spec.ts) need two different signed-in
// accounts — "user1" and "user2" — so "another user reuses the cache" is a
// genuinely different account, not the same session twice. Provisioned exactly
// like user1 (programmatic signUp; no extra secret), and deleted by the same
// teardown. The single-actor suites only ever use AUTH_FILE, so this is inert
// for them.
export const AUTH_FILE_2 = path.join(AUTH_DIR, 'user2.json');

// Records the fixture user(s) so the teardown project can delete them (and, via
// ON DELETE CASCADE on user_id -> auth.users, everything they created) after the
// e2e run. Lives alongside user.json under the gitignored playwright/.auth dir.
export const FIXTURE_FILE = path.join(AUTH_DIR, 'fixture.json');
export const FIXTURE_FILE_2 = path.join(AUTH_DIR, 'fixture2.json');

export type FixtureRecord = { userId: string; email: string };

// Maps the roundtrip harness's authenticated-actor identity to its storageState
// file, so the harness never hard-codes a path per identity.
export type AuthIdentity = 'user1' | 'user2';
export function authFileForIdentity(identity: AuthIdentity): string {
  return identity === 'user2' ? AUTH_FILE_2 : AUTH_FILE;
}

function parseEnvFile(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      out[line.slice(0, eq).trim()] = val;
    }
  } catch {
    /* no .env.local — fall through to process.env */
  }
  return out;
}

function localEnv(): Record<string, string> {
  return parseEnvFile(path.resolve(REPO_ROOT, '.env.local'));
}

/**
 * The backend URL + anon key the app and fixture authenticate against. The e2e
 * suite targets a REAL backend, so a real anon key is required — the build's
 * 'local-anon-key' placeholder cannot authenticate.
 */
export function resolveBackend(): { url: string; anon: string } {
  const fromFile = localEnv();
  // .trim() is load-bearing, not cosmetic: a secret pasted into GitHub (e.g. the
  // repo-level TEST_SUPABASE_ANON_KEY the heartbeat uses) often carries a trailing
  // newline. The supabase-js client trims internally, so client-authenticated
  // specs never noticed — but a spec that puts the key into a RAW HTTP header
  // (`Authorization: Bearer <key>`) throws "Invalid character in header content"
  // on that newline. Trimming here fixes it centrally for every caller.
  const url = (fromFile.VITE_SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').trim();
  const anon = (fromFile.VITE_SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || '').trim();
  if (!url || !anon || anon === 'local-anon-key') {
    throw new Error(
      'e2e auth fixture needs a real backend: set VITE_SUPABASE_URL + ' +
        'VITE_SUPABASE_ANON_KEY in .env.local (`npm run sandbox:start` for the local ' +
        'Docker stack, or `npm run sandbox:test-env` for the hosted TEST project) or ' +
        'in the environment. The build placeholder key cannot authenticate.',
    );
  }
  return { url, anon };
}

/**
 * The service-role key the TEARDOWN uses to delete the fixture user via the admin
 * API. Required: we refuse to create a fixture user we cannot later delete, so
 * both setup and teardown assert this up front. In CI it comes from the pipeline
 * environment's SUPABASE_SERVICE_ROLE_KEY secret; locally from .env.local.
 */
export function resolveServiceRoleKey(): string {
  const fromFile = localEnv();
  // Trimmed for the same reason as resolveBackend's keys: a pasted secret may
  // carry trailing whitespace that breaks raw-header use.
  const key = (fromFile.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!key) {
    throw new Error(
      'e2e auth fixture needs SUPABASE_SERVICE_ROLE_KEY so the fixture user can be ' +
        'deleted after the run (auth.admin.deleteUser cascades away all its data). ' +
        'Set it in .env.local (local) or the pipeline environment (CI). Refusing to ' +
        'create a user that cannot be cleaned up.',
    );
  }
  return key;
}
