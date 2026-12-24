import { db } from './db';
import type { DiagnosticLevel, DiagnosticLogRecord, DiagnosticSource } from './types';

const MAX_DIAGNOSTIC_LOGS = 300;
const MAX_MESSAGE_LENGTH = 240;

/**
 * Redacts diagnostic messages so note bodies or clipboard text can never leak into logs.
 */
export function sanitizeDiagnosticMessage(raw: string): string {
  return raw
    .replace(/[\r\n]+/g, ' ')
    .replace(/data:[^;\s]+;base64,[A-Za-z0-9+/=]+/g, '[redacted-data-uri]')
    .slice(0, MAX_MESSAGE_LENGTH)
    .trim();
}

export async function recordDiagnostic(
  level: DiagnosticLevel,
  source: DiagnosticSource,
  message: string,
  stack?: string,
): Promise<void> {
  try {
    await db.diagnostic_logs.add({
      level,
      source,
      message: sanitizeDiagnosticMessage(message),
      stack: stack ? stack.slice(0, 600) : undefined,
      createdAt: Date.now(),
    });
    const total = await db.diagnostic_logs.count();
    if (total > MAX_DIAGNOSTIC_LOGS) {
      const oldest = await db.diagnostic_logs
        .orderBy('id')
        .limit(total - MAX_DIAGNOSTIC_LOGS)
        .primaryKeys();
      await db.diagnostic_logs.bulkDelete(oldest);
    }
  } catch {
    // Diagnostic logging must never throw into app execution paths.
  }
}

export async function listDiagnostics(limit = 100): Promise<DiagnosticLogRecord[]> {
  return db.diagnostic_logs.orderBy('id').reverse().limit(limit).toArray();
}

export function installGlobalDiagnosticHandlers(): void {
  window.addEventListener('error', (event) => {
    void recordDiagnostic('error', 'window', event.message || 'Unhandled window error', event.error?.stack);
  });
  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason instanceof Error ? event.reason.message : String(event.reason);
    const stack = event.reason instanceof Error ? event.reason.stack : undefined;
    void recordDiagnostic('error', 'window', `Unhandled rejection: ${reason}`, stack);
  });
}
