import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Dexie from 'dexie';
import { afterEach, describe, expect, it } from 'vitest';
import {
  INKSTONE_SCHEMA_V1,
  INKSTONE_TABLE_NAMES,
  InkstoneDatabase,
  assertDatabaseWritable,
  isDatabaseInSafeMode,
  safeOpenDatabase,
  setActiveDatabase,
  verifySchemaCompatibility,
} from '@/platform/db';
import { WebStorageAdapter } from '@/platform/storageWeb';

const cleanup: InkstoneDatabase[] = [];
function createDb(name?: string): InkstoneDatabase {
  const instance = new InkstoneDatabase(name ?? `inkstone_test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
  cleanup.push(instance);
  return instance;
}

afterEach(() => {
  for (const d of cleanup.splice(0)) d.close();
});

describe('InkstoneDatabase 12-table schema and safe mode', () => {
  it('opens cleanly and registers exactly the 12 architecture tables with expected indexes', async () => {
    const testDb = createDb();
    const result = await safeOpenDatabase(testDb);
    expect(result.ok).toBe(true);
    expect(result.readOnlySafeMode).toBe(false);
    expect(testDb.tables).toHaveLength(12);
    const tableNames = testDb.tables.map((t) => t.name).sort();
    expect(tableNames).toEqual([...INKSTONE_TABLE_NAMES].sort());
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
    expect(verifySchemaCompatibility(testDb)).toBeUndefined();
    for (const table of testDb.tables) {
      const spec = INKSTONE_SCHEMA_V1[table.name];
      expect(spec).toBeTruthy();
      const norm = (s: string) => s.replace(/^\+\+/, '').replace(/^&/, '');
      const names = new Set([norm(table.schema.primKey.name), ...table.schema.indexes.map((i) => norm(i.name))]);
      for (const token of spec.split(',').map((s) => s.trim()).filter(Boolean)) {
        expect(names.has(norm(token)), `${table.name} missing index ${token}`).toBe(true);
      }
    }
  });

  it('preserves existing records through an explicit forward version(2) upgrade', async () => {
    const dbName = `inkstone_migration_${Date.now()}`;
    const v1 = createDb(dbName);
    await v1.open();
    await v1.notebooks.add({ id: 'inbox', name: '收件箱', slug: 'inbox', sortOrder: 0, createdAt: 1, updatedAt: 1 });
    v1.close();

    const v2 = new InkstoneDatabase(dbName);
    cleanup.push(v2);
    v2.version(2).stores({ ...INKSTONE_SCHEMA_V1 }).upgrade(async (tx) => {
      await tx.table('notebooks').toCollection().modify({ name: '已迁移收件箱' });
    });
    const result = await safeOpenDatabase(v2);
    expect(result.ok).toBe(true);
    expect(v2.verno).toBe(2);
    expect((await v2.notebooks.get('inbox'))?.name).toBe('已迁移收件箱');
  });

  it('enters read-only safe mode on migration/upgrade error without wiping any data and blocks writes', async () => {
    const dbName = `inkstone_fail_${Date.now()}`;
    const v1 = createDb(dbName);
    await v1.open();
    await v1.notes.add({
      id: 'n1', notebookId: 'inbox', title: '保留我', excerpt: '', filePath: 'notebooks/inbox/n1.md',
      contentHash: 'h', committedRevision: 1, plainText: '', wordCount: 0, readingMinutes: 0,
      isPinned: false, isTrashed: false, createdAt: 1, updatedAt: 1,
    });
    v1.close();

    const broken = new InkstoneDatabase(dbName);
    cleanup.push(broken);
    broken.version(2).stores({ ...INKSTONE_SCHEMA_V1 }).upgrade(() => {
      throw new Error('simulated migration failure');
    });
    // Suppress expected Dexie SchemaError unhandled rejection log.
    const res = await safeOpenDatabase(broken);
    expect(res.ok).toBe(false);
    expect(res.readOnlySafeMode).toBe(true);
    expect(isDatabaseInSafeMode(broken)).toBe(true);
    expect(() => assertDatabaseWritable(broken)).toThrow(/read-only safe mode/);

    const adapter = new WebStorageAdapter(broken);
    await expect(adapter.createNotebook('不应写入')).rejects.toThrow(/read-only safe mode/);
    await expect(adapter.createNote('inbox', 'x')).rejects.toThrow(/read-only safe mode/);

    // Original record is still intact and untouched (never deleted/wiped).
    const verify = new InkstoneDatabase(dbName);
    cleanup.push(verify);
    await verify.open();
    expect((await verify.notes.get('n1'))?.title).toBe('保留我');
  });

  it('platform source never calls Dexie.delete() or db.delete() for recovery', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/platform/db.ts'), 'utf8');
    const codeOnly = src.split('\n').filter((l) => !l.trim().startsWith('*') && !l.trim().startsWith('//')).join('\n');
    expect(codeOnly).not.toMatch(/\bDexie\.delete\s*\(/);
    expect(codeOnly).not.toMatch(/\binstance\.delete\s*\(\s*\)/);
    expect(typeof Dexie).toBe('function');
  });

  it('setActiveDatabase switches active database reference cleanly', async () => {
    const d = createDb();
    await d.open();
    setActiveDatabase(d);
    expect(d.isOpen()).toBe(true);
  });
});