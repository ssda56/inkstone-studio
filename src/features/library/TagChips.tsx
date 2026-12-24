import { X } from 'lucide-react';
import { TRASH_NOTEBOOK, useVaultStore } from '@/store/vaultStore';

export function TagChips() {
  const tags = useVaultStore((state) => state.tags);
  const selectedTag = useVaultStore((state) => state.selectedTag);
  const selectedNotebook = useVaultStore((state) => state.selectedNotebook);
  const selectTag = useVaultStore((state) => state.selectTag);

  if (selectedNotebook === TRASH_NOTEBOOK || tags.length === 0) return null;

  return (
    <div
      role="group"
      aria-label="标签筛选"
      data-testid="tag-chips"
      className="ink-scrollbar-none flex items-center gap-2 overflow-x-auto px-4 pb-0.5"
    >
      <span className="shrink-0 text-[11px] font-medium tracking-wide text-ink-3">标签</span>
      {tags.map((summary) => {
        const active = selectedTag === summary.tag;
        return (
          <button
            key={summary.tag}
            type="button"
            data-testid="tag-chip"
            data-tag={summary.tag}
            aria-pressed={active}
            onClick={() => selectTag(summary.tag)}
            className={`ink-tap inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border px-2 text-[11px] transition active:scale-[0.97] ${
              active ? 'border-tint bg-tint-soft font-medium text-tint' : 'border-rule bg-transparent text-ink-3'
            }`}
          >
            <span aria-hidden="true">#</span>
            <span className="max-w-[8rem] truncate">{summary.tag}</span>
            <span className="opacity-70">{summary.count}</span>
          </button>
        );
      })}
      {selectedTag && (
        <button
          type="button"
          aria-label="清除标签筛选"
          data-testid="clear-tag-filter"
          onClick={() => selectTag(null)}
          className="ink-tap inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-3 active:bg-wash"
        >
          <X size={13} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
