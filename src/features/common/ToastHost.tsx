import { AlertCircle, CheckCircle2, Info } from 'lucide-react';
import { useUiStore } from '@/store/uiStore';

export function ToastHost() {
  const toast = useUiStore((state) => state.toast);
  if (!toast) return null;
  const Icon = toast.tone === 'error' ? AlertCircle : toast.tone === 'success' ? CheckCircle2 : Info;
  const toneClass = toast.tone === 'error'
    ? 'border-[color:var(--seal-line)] text-seal'
    : toast.tone === 'success'
      ? 'border-[color:var(--tint-line)] text-ink'
      : 'border-rule text-ink';
  return (
    <div className="pointer-events-none fixed inset-x-0 z-[80] flex justify-center px-4" style={{ bottom: 'calc(var(--safe-bottom) + 5.5rem)' }} role="status" aria-live="polite">
      <div
        data-testid="toast"
        data-tone={toast.tone}
        className={`flex max-w-[22rem] items-start gap-2 rounded-2xl border bg-paper px-3.5 py-2.5 text-[13px] leading-snug shadow-lg ${toneClass}`}
      >
        <Icon size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
        <span className="ink-break min-w-0">{toast.message}</span>
      </div>
    </div>
  );
}
