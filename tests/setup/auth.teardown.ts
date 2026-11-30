import { test as teardown } from '@playwright/test';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import fs from 'fs';
import {
  AUTH_FILE,
  AUTH_FILE_2,
  FIXTURE_FILE,
  FIXTURE_FILE_2,
  resolveBackend,
  resolveServiceRoleKey,
  type FixtureRecord,
} from './fixtureBackend';

// Teardown for the real-backend e2e suite — the `cleanup` project, paired to
// `setup` via `teardown: 'cleanup'` in playwright.config.ts. Playwright runs it
// AFTER the `e2e` project finishes (pass OR fail), so the fixture user auth.setup
// created never outlives the run. This matters because the e2e suite targets a
// SHARED real backend (the hosted TEST project in CI, and locally too when you
// point .env.local at it via `npm run sandbox:test-env`): without this, every run
// — local and CI — would leak a fixture user and its data forever.
//
// Deleting the auth user is enough: every table the fixture touches
// (vocabulary_words, user_tests, test_responses, word_statistics, ...) is
// ON DELETE CASCADE on user_id -> auth.users, so one admin delete removes the
// user AND everything it created. Gemini is stubbed in e2e, so nothing reaches
// the global translation_cache / api_usage_logs.

/** Delete one fixture user (if its record exists) and drop its local artifacts.
 *  Safe to call for a user that was never created — a missing record is a no-op,
 *  so this works whether setup made one account or two. */
async function deleteFixtureUser(
  admin: SupabaseClient,
  fixtureFile: string,
  authFile: string,
): Promise<void> {
  let record: FixtureRecord;
  try {
    record = JSON.parse(fs.readFileSync(fixtureFile, 'utf8')) as FixtureRecord;
  } catch {
    // No fixture record: setup never finished creating this user (it writes the
    // record file last), so there is nothing to clean up.
    return;
  }

  const { error } = await admin.auth.admin.deleteUser(record.userId);
  if (error) {
    throw new Error(
      `e2e teardown failed to delete fixture user ${record.userId} (${record.email}): ${error.message}`,
    );
  }

  // Drop the local artifacts so a stale id/session can't be reused by a later
  // run that somehow skips setup. (setup regenerates both, since e2e depends on it.)
  for (const file of [fixtureFile, authFile]) {
    try {
      fs.rmSync(file);
    } catch {
      /* already gone */
    }
  }
}

teardown('delete the fixture users and all their data', async () => {
  const { url } = resolveBackend();
  const serviceRoleKey = resolveServiceRoleKey();

  const admin = createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // Delete both accounts setup may have created (user2 only exists for the
  // cross-actor roundtrip, but deletion is a no-op when its record is absent).
  await deleteFixtureUser(admin, FIXTURE_FILE, AUTH_FILE);
  await deleteFixtureUser(admin, FIXTURE_FILE_2, AUTH_FILE_2);
});
