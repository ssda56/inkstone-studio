import { getActiveDatabase } from './db';
import type { DiagnosticLevel, DiagnosticLogRecord, DiagnosticSource } from './types';

const MAX_DIAGNOSTIC_LOGS = 300;
const MAX_MESSAGE_LENGTH = 160;
const MAX_STACK_LENGTH = 480;

const VALID_LEVELS: ReadonlySet<string> = new Set(['info', 'warn', 'error']);
const VALID_SOURCES: ReadonlySet<string> = new Set(['editor', 'saver', 'storage', 'native', 'export', 'window']);

const sensitiveTokens = new Set<string>();

const STAGES = new Set(['prepared', 'temp_written', 'file_swapped']);
const CODE = /^(?:[A-Z][A-Z0-9]{0,15}(?:_[A-Z0-9]+)+|E[A-Z]{2,15}|window_error|unhandled_rejection)$/;

/** Compatibility only: callers may no longer whitelist arbitrary prose. */
export function registerSafeDiagnosticToken(token: string): void {
  void token;
}

/**
 * Registers private text (note title, body snippet, clipboard content) that
 * must never appear in diagnostic logs, even when passed by accident inside an error message.
 */
export function registerSensitiveDiagnosticText(text: string): void {
  const trimmed = text.trim();
  if (trimmed.length < 3) return;
  sensitiveTokens.add(trimmed);
  if (sensitiveTokens.size > 256) {
    const first = sensitiveTokens.values().next().value;
    if (first) sensitiveTokens.delete(first);
  }
}

export function clearDiagnosticTokenRegistry(): void {
  sensitiveTokens.clear();
}

export function sanitizeDiagnosticMessage(raw: unknown): string {
  let text = typeof raw === 'string' ? raw : raw instanceof Error ? raw.message : '';
  for (const secret of sensitiveTokens) text = text.split(secret).join(' ');
  const fields = text.split(/\s+/).filter((field) => {
    if (/^(?:revision|version|count|status)=\d{1,16}$/.test(field)) return true;
    if (/^(?:hash|contentHash|targetHash|baseHash)=[a-fA-F0-9]{6,64}$/.test(field)) return true;
    if (field.startsWith('stage=')) return STAGES.has(field.slice(6));
    const code = /^(?:code|errcode)=([^=]{1,48})$/.exec(field)?.[1];
    return !!code && CODE.test(code);
  });
  return fields.join(' ').slice(0, MAX_MESSAGE_LENGTH) || '[redacted]';
}

export function sanitizeDiagnosticStack(stack: unknown): string | undefined {
  if (typeof stack !== 'string' || !stack) return undefined;
  const safeLines: string[] = [];
  for (const rawLine of stack.split('\n').slice(0, 10)) {
    const line = rawLine.trim();
    const type = /^(Error|TypeError|RangeError|DexieError)(?::|$)/.exec(line)?.[1];
    if (type) safeLines.push(type);
    else if (/^at /.test(line)) safeLines.push('at (...)');
  }
  return safeLines.join('\n').slice(0, MAX_STACK_LENGTH) || undefined;
}

export interface DiagnosticContextMeta {
  stage?: string;
  revision?: number;
  code?: string;
}

export function formatSafeDiagnosticContext(meta: DiagnosticContextMeta): string {
  const parts: string[] = [];
  if (meta.stage && STAGES.has(meta.stage)) parts.push(`stage=${meta.stage}`);
  if (typeof meta.revision === 'number' && Number.isFinite(meta.revision)) parts.push(`revision=${Math.floor(meta.revision)}`);
  if (meta.code && CODE.test(meta.code)) parts.push(`code=${meta.code}`);
  return parts.join(' ');
}

export async function recordDiagnostic(
  level: DiagnosticLevel,
  source: DiagnosticSource,
  message: unknown,
  stack?: unknown,
): Promise<void> {
  try {
    const db = getActiveDatabase();
    const safeLevel: DiagnosticLevel = VALID_LEVELS.has(level) ? level : 'info';
    const safeSource: DiagnosticSource = VALID_SOURCES.has(source) ? source : 'window';
    const safeMessage = sanitizeDiagnosticMessage(message);
    const safeStack = sanitizeDiagnosticStack(stack);
    await db.diagnostic_logs.add({
      level: safeLevel,
      source: safeSource,
      message: safeMessage,
      ...(safeStack ? { stack: safeStack } : {}),
      createdAt: Date.now(),
    });
    const total = await db.diagnostic_logs.count();
    if (total > MAX_DIAGNOSTIC_LOGS) {
      const oldest = await db.diagnostic_logs.orderBy('id').limit(total - MAX_DIAGNOSTIC_LOGS).primaryKeys();
      await db.diagnostic_logs.bulkDelete(oldest);
    }
  } catch {
    // Diagnostic logging must never throw into app execution paths (including read-only safe mode).
  }
}

export async function listDiagnostics(limit = 100): Promise<DiagnosticLogRecord[]> {
  try {
    return await getActiveDatabase().diagnostic_logs.orderBy('id').reverse().limit(Math.max(1, Math.min(limit, MAX_DIAGNOSTIC_LOGS))).toArray();
  } catch {
    return [];
  }
}

export async function clearDiagnostics(): Promise<void> {
  try {
    await getActiveDatabase().diagnostic_logs.clear();
  } catch {
    // Never throw from diagnostics maintenance.
  }
}

export function formatDiagnosticsForExport(logs: DiagnosticLogRecord[]): string {
  return logs
    .slice()
    .sort((a, b) => (a.id ?? 0) - (b.id ?? 0))
    .map((entry) => {
      const time = new Date(entry.createdAt).toISOString();
      const line = `${time} [${entry.level}] [${entry.source}] ${sanitizeDiagnosticMessage(entry.message)}`;
      const stack = sanitizeDiagnosticStack(entry.stack);
      return stack ? `${line}\n${stack}` : line;
    })
    .join('\n');
}

export function installGlobalDiagnosticHandlers(): () => void {
  if (typeof window === 'undefined') return () => {};
  const onError = (event: ErrorEvent) => {
    void recordDiagnostic('error', 'window', 'window_error code=window_error', event.error?.stack);
  };
  const onRejection = (event: PromiseRejectionEvent) => {
    const err = event.reason instanceof Error ? event.reason : undefined;
    void recordDiagnostic('error', 'window', err ? `${err.name} code=unhandled_rejection` : 'Unhandled rejection code=unhandled_rejection', err?.stack);
  };
  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onRejection);
  return () => {
    window.removeEventListener('error', onError);
    window.removeEventListener('unhandledrejection', onRejection);
  };
}