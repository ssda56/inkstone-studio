import { useEffect, useRef, type ReactNode } from 'react';
import { ChevronLeft, X } from 'lucide-react';

export interface BottomSheetProps {
  kind: string;
  title: string;
  subtitle?: string;
  onClose: () => void;
  onBack?: () => void;
  children: ReactNode;
  footer?: ReactNode;
}

/** Unified mobile Bottom Sheet: one overlay layer, scrollable body, safe-area aware. */
export function BottomSheet({ kind, title, subtitle, onClose, onBack, children, footer }: BottomSheetProps) {
  const panelRef = useRef<HTMLElement>(null);
  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    panelRef.current?.focus({ preventScroll: true });
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      previous?.focus?.({ preventScroll: true });
    };
  }, []);

  return (
    <div className="fixed inset-0 z-50 flex flex-col justify-end" data-testid={`sheet-layer-${kind}`}>
      <div
        aria-hidden="true"
        data-testid="sheet-backdrop"
        className="ink-fade-in absolute inset-0 bg-[color:var(--overlay)]"
        onClick={onClose}
      />
      <section
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-testid={`sheet-${kind}`}
        className="ink-sheet-panel ink-safe-bottom ink-safe-x relative z-10 flex w-full flex-col overflow-hidden rounded-t-[1.6rem] border-t border-rule outline-none"
      >
        <div className="shrink-0 px-3 pt-2.5">
          <div className="mx-auto mb-1.5 h-1 w-10 rounded-full bg-rule" aria-hidden="true" />
          <div className="flex items-center gap-1 pb-2.5">
            {onBack ? (
              <button
                type="button"
                aria-label="返回上一面板"
                onClick={onBack}
                className="ink-tap grid h-10 w-10 shrink-0 place-items-center rounded-full text-ink-2 transition active:bg-wash"
              >
                <ChevronLeft size={21} aria-hidden="true" />
              </button>
            ) : (
              <span className="h-10 w-10 shrink-0" aria-hidden="true" />
            )}
            <div className="min-w-0 flex-1 text-center">
              <h2 className="ink-clamp-1 font-display text-[17px] font-medium tracking-wide text-ink">{title}</h2>
              {subtitle && <p className="ink-clamp-1 mt-0.5 text-[11px] text-ink-3">{subtitle}</p>}
            </div>
            <button
              type="button"
              aria-label="关闭面板"
              data-testid="close-sheet"
              onClick={onClose}
              className="ink-tap grid h-10 w-10 shrink-0 place-items-center rounded-full text-ink-2 transition active:bg-wash"
            >
              <X size={20} aria-hidden="true" />
            </button>
          </div>
        </div>
        <div className="ink-scroll ink-scrollbar-none min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-4 pb-5 sm:px-5">{children}</div>
        {footer && <div className="shrink-0 border-t border-rule bg-paper px-4 py-3">{footer}</div>}
      </section>
    </div>
  );
}
