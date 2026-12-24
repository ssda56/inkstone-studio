import { Plus, Pencil, Trash2 } from 'lucide-react';
import { ALL_NOTEBOOKS, INBOX_ID, TRASH_NOTEBOOK, useVaultStore } from '@/store/vaultStore';
import { useUiStore } from '@/store/uiStore';

const chipBase = 'ink-tap inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition active:scale-[0.97]';
const chipIdle = 'border-rule bg-paper text-ink-2';

export function NotebookChips() {
  const notebooks = useVaultStore((state) => state.notebooks);
  const selected = useVaultStore((state) => state.selectedNotebook);
  const selectNotebook = useVaultStore((state) => state.selectNotebook);
  const openNotebookDialog = useUiStore((state) => state.openNotebookDialog);

  const sorted = notebooks.slice().sort((a, b) => a.sortOrder - b.sortOrder);
  const inbox = sorted.find((notebook) => notebook.id === INBOX_ID);
  const custom = sorted.filter((notebook) => notebook.id !== INBOX_ID);

  return (
    <nav aria-label="笔记本筛选" className="ink-scrollbar-none flex items-center gap-2 overflow-x-auto px-4 py-1">
      <button
        type="button"
        data-testid="notebook-chip-all"
        aria-pressed={selected === ALL_NOTEBOOKS}
        onClick={() => selectNotebook(ALL_NOTEBOOKS)}
        className={`${chipBase} ${selected === ALL_NOTEBOOKS ? 'ink-chip-active' : chipIdle}`}
      >
        全部
      </button>
      {inbox && (
        <button
          type="button"
          data-testid="notebook-chip-inbox"
          aria-pressed={selected === INBOX_ID}
          onClick={() => selectNotebook(INBOX_ID)}
          className={`${chipBase} ${selected === INBOX_ID ? 'ink-chip-active' : chipIdle}`}
        >
          收件箱
        </button>
      )}
      {custom.map((notebook) => (
        <span key={notebook.id} className="inline-flex shrink-0 items-center">
          <button
            type="button"
            data-testid="notebook-chip"
            data-notebook-id={notebook.id}
            aria-pressed={selected === notebook.id}
            onClick={() => selectNotebook(notebook.id)}
            className={`${chipBase} ${selected === notebook.id ? 'ink-chip-active' : chipIdle} pr-2`}
          >
            <span
              aria-hidden="true"
              className="h-1.5 w-1.5 shrink-0 rounded-full"
              style={{ backgroundColor: notebook.color || 'var(--tint)' }}
            />
            <span className="max-w-[8.5rem] truncate">{notebook.name}</span>
          </button>
          <button
            type="button"
            data-testid="edit-notebook-button"
            data-notebook-id={notebook.id}
            aria-label={`编辑笔记本 ${notebook.name}`}
            onClick={() => openNotebookDialog({ mode: 'edit', notebookId: notebook.id })}
            className="ink-tap -ml-1 grid h-8 w-7 place-items-center rounded-full text-ink-3 active:bg-wash"
          >
            <Pencil size={12} aria-hidden="true" />
          </button>
        </span>
      ))}
      <button
        type="button"
        data-testid="notebook-create-button"
        aria-label="新建笔记本"
        onClick={() => openNotebookDialog({ mode: 'create' })}
        className={`${chipBase} border-dashed border-[color:var(--ink-3)] bg-transparent text-ink-3`}
      >
        <Plus size={13} aria-hidden="true" />
        新建
      </button>
      <button
        type="button"
        data-testid="notebook-chip-trash"
        aria-pressed={selected === TRASH_NOTEBOOK}
        onClick={() => selectNotebook(TRASH_NOTEBOOK)}
        className={`${chipBase} ${selected === TRASH_NOTEBOOK ? 'ink-chip-active' : chipIdle}`}
      >
        <Trash2 size={13} aria-hidden="true" />
        废纸篓
      </button>
    </nav>
  );
}
