import { useEffect, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { useUiStore } from '@/store/uiStore';
import { getErrorMessage } from '@/store/errors';

/** Global confirm dialog backed by uiStore so the Android back key can close it as one layer. */
export function DialogHost() {
  const dialog = useUiStore((state) => state.dialog);
  const busy = useUiStore((state) => state.dialogBusy);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setError(null);
  }, [dialog?.id]);

  if (!dialog) return null;
  const danger = dialog.tone === 'danger';

  const run = async (action: () => void | Promise<void>) => {
    if (busy) return;
    setError(null);
    useUiStore.getState().setDialogBusy(true);
    try {
      await action();
      useUiStore.getState().finishDialog();
    } catch (caught) {
      useUiStore.getState().setDialogBusy(false);
      setError(getErrorMessage(caught));
    }
  };

  return (
    <div className="fixed inset-0 z-[70] flex items-end justify-center p-4 sm:items-center" role="presentation">
      <div
        aria-hidden="true"
        data-testid="dialog-backdrop"
        className="ink-fade-in absolute inset-0 bg-[color:var(--overlay)]"
        onClick={() => { if (!busy) useUiStore.getState().closeDialog(); }}
      />
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label={dialog.title}
        data-testid="confirm-dialog"
        className="relative z-10 w-full max-w-sm rounded-3xl border border-rule bg-paper p-5 text-ink shadow-2xl"
      >
        <div className="flex items-start gap-3">
          <span className={`grid h-10 w-10 shrink-0 place-items-center rounded-2xl ${danger ? 'bg-[color:var(--seal-soft)] text-seal' : 'bg-tint-soft text-tint'}`}>
            <AlertTriangle size={19} aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="font-display text-lg leading-snug text-ink">{dialog.title}</h2>
            {dialog.message && (
              <p className="mt-2 whitespace-pre-line text-[13px] leading-relaxed text-ink-2">{dialog.message}</p>
            )}
          </div>
        </div>
        {error && (
          <p role="alert" className="mt-3 rounded-xl bg-[color:var(--seal-soft)] px-3 py-2 text-xs leading-relaxed text-seal">{error}</p>
        )}
        <div className="mt-5 flex flex-col gap-2">
          {dialog.secondaryLabel && dialog.onSecondary && (
            <button
              type="button"
              disabled={busy}
              data-testid="dialog-secondary"
              onClick={() => void run(dialog.onSecondary!)}
              className="ink-tap w-full rounded-xl border border-rule bg-wash px-3 py-2.5 text-sm font-medium text-ink-2 disabled:opacity-50"
            >
              {dialog.secondaryLabel}
            </button>
          )}
          <div className="flex gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => useUiStore.getState().closeDialog()}
              className="ink-tap flex-1 rounded-xl border border-rule px-3 py-2.5 text-sm font-medium text-ink-2 disabled:opacity-50"
            >
              {dialog.cancelLabel ?? '取消'}
            </button>
            <button
              type="button"
              data-testid="dialog-confirm"
              disabled={busy}
              onClick={() => void run(dialog.onConfirm)}
              className={`ink-tap flex-1 rounded-xl px-3 py-2.5 text-sm font-semibold disabled:opacity-60 ${danger ? 'bg-seal text-[color:var(--on-tint)]' : 'bg-tint text-[color:var(--on-tint)]'}`}
            >
              {busy ? '处理中…' : (dialog.confirmLabel ?? '确认')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
