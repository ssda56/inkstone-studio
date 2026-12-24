import { afterEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex, sha256HexSync } from '@/core/hash';

describe('sha256 offline hash helper', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('computes standard SHA-256 hex digest for ASCII and Chinese text', async () => {
    const emptyHash = await sha256Hex('');
    expect(emptyHash).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');

    const cjk = '青花瓷白与墨玉夜读 · Inkstone Mobile';
    const asyncDigest = await sha256Hex(cjk);
    const syncDigest = sha256HexSync(cjk);
    expect(asyncDigest).toBe(syncDigest);
    expect(asyncDigest).toHaveLength(64);
  });

  it('falls back to pure-JS @noble/hashes when crypto.subtle is unavailable over LAN HTTP', async () => {
    const input = '局域网 HTTP 降级测试正文';
    const expected = sha256HexSync(input);
    const originalCrypto = globalThis.crypto;
    vi.stubGlobal('crypto', { getRandomValues: originalCrypto.getRandomValues.bind(originalCrypto) });
    expect(await sha256Hex(input)).toBe(expected);
    expect(await sha256Hex(new TextEncoder().encode(input))).toBe(expected);
  });

  it('falls back when crypto.subtle.digest rejects', async () => {
    vi.stubGlobal('crypto', {
      subtle: { digest: vi.fn().mockRejectedValue(new Error('insecure context')) },
      getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto),
    });
    expect(await sha256Hex('fallback body')).toBe(sha256HexSync('fallback body'));
  });
});