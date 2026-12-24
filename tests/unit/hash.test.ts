import { describe, expect, it } from 'vitest';
import { sha256Hex, sha256HexSync } from '@/core/hash';

describe('sha256 offline hash helper', () => {
  it('computes standard SHA-256 hex digest for ASCII and Chinese text', async () => {
    const emptyHash = await sha256Hex('');
    expect(emptyHash).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');

    const cjk = '青花瓷白与墨玉夜读 · Inkstone Mobile';
    const asyncDigest = await sha256Hex(cjk);
    const syncDigest = sha256HexSync(cjk);
    expect(asyncDigest).toBe(syncDigest);
    expect(asyncDigest).toHaveLength(64);
  });
});
