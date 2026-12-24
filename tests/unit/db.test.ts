import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { InkstoneDatabase, safeOpenDatabase } from '@/platform/db';

describe('InkstoneDatabase 12-table schema', () => {
  it('opens cleanly and registers all 12 architecture tables', async () => {
    const testDb = new InkstoneDatabase(`inkstone_test_${Date.now()}`);
    const result = await safeOpenDatabase(testDb);
    expect(result.ok).toBe(true);
    expect(result.readOnlySafeMode).toBe(false);

    const tableNames = testDb.tables.map((t) => t.name).sort();
    expect(tableNames).toEqual([
      'asset_blobs',
      'assets',
      'diagnostic_logs',
      'note_assets',
      'note_contents',
      'note_tags',
      'notebooks',
      'notes',
      'pending_writes',
      'recovery_drafts',
      'settings',
      'snapshots',
    ]);

    testDb.close();
  });
});
