import { useState, type FormEvent } from 'react';
import { Trash2, X } from 'lucide-react';
import { recordDiagnostic } from '@/platform/diagnostics';
import { vaultService } from '@/core/vaultService';
import { getErrorCode, getErrorMessage } from '@/store/errors';
import { useUiStore } from '@/store/uiStore';
import { useVaultStore } from '@/store/vaultStore';

const NOTEBOOK_COLORS = ['#2256A6', '#4CC99B', '#B84A39', '#D9B26F', '#7C6BC4', '#3C8DAD'];

export function NotebookDialog() {
  const dialog = useUiStore((state) => state.notebookDialog);
  if (!dialog) return null;
  return <NotebookDialogInner key={`${dialog.mode}:${dialog.notebookId ?? 'new'}`} mode={dialog.mode} notebookId={dialog.notebookId} />;
}

function NotebookDialogInner({ mode, notebookId }: { mode: 'create' | 'edit'; notebookId?: string }) {
  const notebook = useVaultStore((state) => state.notebooks.find((item) => item.id === notebookId));
  const [name, setName] = useState(notebook?.name ?? '');
  const [color, setColor] = useState(NOTEBOOK_COLORS[0]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const editing = mode === 'edit';
  const canDelete = editing && notebook && notebook.id !== 'inbox';

  const close = () => {
    if (!busy) useUiStore.getState().closeNotebookDialog();
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setError('请输入笔记本名称');
      return;
    }
    if (trimmed.length > 40) {
      setError('笔记本名称最多 40 个字符');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (editing) {
        if (notebookId) {
          await vaultService.renameNotebook(notebookId, trimmed);
          await useVaultStore.getState().loadLibrary();
          useUiStore.getState().showToast('已重命名笔记本', 'success');
        }
      } else {
        const created = await vaultService.createNotebook(trimmed, color);
        await useVaultStore.getState().loadLibrary();
        useVaultStore.getState().selectNotebook(created.id);
        useUiStore.getState().showToast(`已新建笔记本「${trimmed}」`, 'success');
      }
      useUiStore.getState().closeNotebookDialog();
    } catch (caught) {
      await recordDiagnostic('error', 'storage', `storage update failed code=${getErrorCode(caught)}`);
      setError(getErrorMessage(caught, editing ? '重命名失败，请重试' : '新建笔记本失败，请重试'));
    } finally {
      setBusy(false);
    }
  };

  const requestDelete = () => {
    if (!notebook || busy) return;
    const target = notebook;
    useUiStore.getState().openDialog({
      title: `删除笔记本「${target.name}」？`,
      message: '笔记本中的文稿不会删除，将全部移至收件箱。',
      confirmLabel: '删除笔记本',
      tone: 'danger',
      onConfirm: async () => {
        try {
          await vaultService.deleteNotebook(target.id, true);
        } catch (caught) {
          await recordDiagnostic('error', 'storage', `storage delete failed code=${getErrorCode(caught)}`);
          throw caught;
        }
        const vault = useVaultStore.getState();
        if (vault.selectedNotebook === target.id) vault.selectNotebook('all');
        await vault.loadLibrary();
        useUiStore.getState().closeNotebookDialog();
        useUiStore.getState().showToast('笔记本已删除，文稿已移至收件箱', 'success');
      },
    });
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-end justify-center p-4 sm:items-center" role="presentation">
      <div
        aria-hidden="true"
        data-testid="notebook-dialog-backdrop"
        className="ink-fade-in absolute inset-0 bg-[color:var(--overlay)]"
        onClick={close}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={editing ? '编辑笔记本' : '新建笔记本'}
        data-testid="notebook-dialog"
        className="relative z-10 w-full max-w-sm rounded-3xl border border-rule bg-paper p-5 text-ink shadow-2xl"
      >
        <div className="flex items-start justify-between gap-2">
          <div>
            <h2 className="font-display text-lg text-ink">{editing ? '编辑笔记本' : '新建笔记本'}</h2>
            <p className="mt-1 text-xs leading-relaxed text-ink-3">
              {editing ? '可重命名或删除；删除后文稿会移至收件箱。' : '砚台只有一层笔记本，用来轻轻收拢同一类文稿。'}
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭笔记本对话框"
            disabled={busy}
            onClick={close}
            className="ink-tap grid h-9 w-9 shrink-0 place-items-center rounded-full text-ink-3 active:bg-wash"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>
        <form className="mt-4" onSubmit={(event) => void submit(event)}>
          <label htmlFor="notebook-name-input" className="text-xs font-medium text-ink-3">笔记本名称</label>
          <input
            id="notebook-name-input"
            data-testid="notebook-name-input"
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={40}
            autoComplete="off"
            enterKeyHint="done"
            placeholder="例如：晨间随笔"
            className="mt-1.5 h-11 w-full rounded-xl border border-rule bg-wash px-3 text-sm text-ink outline-none placeholder:text-ink-3 focus:border-tint"
          />
          {!editing && (
            <div className="mt-3.5">
              <p className="text-xs font-medium text-ink-3">色标</p>
              <div className="mt-2 flex flex-wrap gap-2">
                {NOTEBOOK_COLORS.map((swatch) => (
                  <button
                    key={swatch}
                    type="button"
                    aria-label={`选择色标 ${swatch}`}
                    aria-pressed={color === swatch}
                    data-testid="notebook-color-button"
                    onClick={() => setColor(swatch)}
                    className={`ink-tap grid h-8 w-8 place-items-center rounded-full border-2 transition ${color === swatch ? 'border-ink scale-105' : 'border-transparent'}`}
                  >
                    <span className="h-5 w-5 rounded-full" style={{ backgroundColor: swatch }} aria-hidden="true" />
                  </button>
                ))}
              </div>
            </div>
          )}
          {error && (
            <p role="alert" className="mt-3 rounded-xl bg-[color:var(--seal-soft)] px-3 py-2 text-xs leading-relaxed text-seal">{error}</p>
          )}
          <div className="mt-5 flex items-center gap-2">
            {canDelete && (
              <button
                type="button"
                data-testid="delete-notebook-button"
                disabled={busy}
                onClick={requestDelete}
                className="ink-tap inline-flex h-10 items-center gap-1 rounded-xl px-2 text-xs font-medium text-seal active:bg-[color:var(--seal-soft)] disabled:opacity-50"
              >
                <Trash2 size={14} aria-hidden="true" />
                删除笔记本
              </button>
            )}
            <span className="flex-1" aria-hidden="true" />
            <button
              type="button"
              data-testid="notebook-cancel-button"
              disabled={busy}
              onClick={close}
              className="ink-tap h-10 rounded-xl border border-rule px-3 text-sm font-medium text-ink-2 disabled:opacity-50"
            >
              取消
            </button>
            <button
              type="submit"
              data-testid="notebook-save-button"
              disabled={busy}
              className="ink-tap inline-flex h-10 items-center gap-1.5 rounded-xl bg-tint px-4 text-sm font-semibold text-[color:var(--on-tint)] disabled:opacity-60"
            >
              {busy ? '保存中…' : editing ? '保存名称' : '创建笔记本'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
