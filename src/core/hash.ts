import { sha256 as nobleSha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';

const encoder = new TextEncoder();

/**
 * Computes SHA-256 hex digest using Web Crypto when available (HTTPS / localhost / native WebView),
 * automatically falling back to pure-JS @noble/hashes over LAN HTTP so saving is never blocked.
 */
export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === 'string' ? encoder.encode(input) : input;

  if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.subtle) {
    try {
      const copy = new Uint8Array(bytes);
      const digest = await globalThis.crypto.subtle.digest('SHA-256', copy);
      return bytesToHex(new Uint8Array(digest));
    } catch {
      // Fall through to pure-JS implementation in insecure contexts.
    }
  }

  return bytesToHex(nobleSha256(bytes));
}

export function sha256HexSync(input: string | Uint8Array): string {
  const bytes = typeof input === 'string' ? encoder.encode(input) : input;
  return bytesToHex(nobleSha256(bytes));
}
