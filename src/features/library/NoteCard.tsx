import { Pin, RotateCcw, Trash2 } from 'lucide-react';
import { formatWordCount } from '@/core/metrics';
import { formatReadingLabel, formatRelativeTime } from '@/features/common/format';
import { useUiStore } from '@/store/uiStore';
import { useVaultStore, type NoteSummary } from '@/store/vaultStore';

export interface SearchHighlight {
  titleHtml: string;
  snippetHtml: string;
}

export interface NoteCardProps {
  note: NoteSummary;
  tags: string[];
  trashMode: boolean;
  searchHit?: SearchHighlight;
}

export function NoteCard({ note, tags, trashMode, searchHit }: NoteCardProps) {
  const setPinned = useVaultStore((state) => state.setPinned);
  const moveToTrash = useVaultStore((state) => state.moveToTrash);
  const restoreNote = useVaultStore((state) => state.restoreNote);
  const openNote = useVaultStore((state) => state.openNote);
  const openDialog = useUiStore((state) => state.openDialog);

  const askPermanentDelete = () => {
    openDialog({
      title: '永久删除这篇文稿？',
      message: `“${note.title}”及其历史快照、未落盘草稿将被永久删除，无法恢复。仅当所有文稿与快照都不再引用某张图片时，才会清理对应图片。`,
      confirmLabel: '永久删除',
      tone: 'danger',
      onConfirm: async () => { await useVaultStore.getState().permanentlyDeleteNote(note.id); },
    });
  };

  return (
    <article
      data-testid="note-card"
      data-note-id={note.id}
      data-pinned={note.isPinned ? 'true' : 'false'}
      className="ink-card relative flex min-w-0 flex-col overflow-hidden rounded-2xl"
    >
      {trashMode ? (
        <div className="min-w-0 px-4 pb-3 pt-4">
          <h3 className="ink-clamp-2 font-display text-[17px] font-medium leading-snug text-ink">{note.title}</h3>
          <p className="ink-clamp-2 mt-1.5 text-[13px] leading-relaxed text-ink-3">
            {note.excerpt || '（无正文摘要）'}
          </p>
        </div>
      ) : (
        <button
          type="button"
          data-testid="open-note-button"
          aria-label={`打开文稿：${note.title}`}
          onClick={() => openNote(note.id)}
          className="ink-tap block w-full min-w-0 px-4 pb-3 pt-4 text-left"
        >
          <div className="flex items-start gap-2">
            {searchHit ? (
              <h3
                className="ink-note-body ink-clamp-2 min-w-0 flex-1 font-display text-[17px] font-medium leading-snug text-ink"
                dangerouslySetInnerHTML={{ __html: searchHit.titleHtml }}
              />
            ) : (
              <h3 className="ink-clamp-2 min-w-0 flex-1 font-display text-[17px] font-medium leading-snug text-ink">{note.title}</h3>
            )}
            {note.isPinned && (
              <span
                data-testid="pin-badge"
                className="mt-0.5 inline-flex shrink-0 items-center gap-0.5 rounded-full bg-tint-soft px-1.5 py-0.5 text-[10px] font-medium text-tint"
              >
                <Pin size={10} fill="currentColor" aria-hidden="true" />
                置顶
              </span>
            )}
          </div>
          {searchHit ? (
            <p
              className="ink-note-body ink-clamp-3 mt-1.5 text-[13px] leading-[1.75] text-ink-2"
              dangerouslySetInnerHTML={{ __html: searchHit.snippetHtml }}
            />
          ) : note.excerpt ? (
            <p className="ink-clamp-3 mt-1.5 text-[13px] leading-[1.75] text-ink-2">{note.excerpt}</p>
          ) : (
            <p className="mt-1.5 text-[13px] italic leading-relaxed text-ink-3">空白稿纸，等你落笔…</p>
          )}
          {tags.length > 0 && (
            <div className="mt-2.5 flex max-w-full flex-wrap gap-1.5">
              {tags.slice(0, 5).map((tag) => (
                <span key={tag} className="max-w-full truncate rounded-md bg-wash px-1.5 py-0.5 text-[11px] leading-4 text-tint">
                  #{tag}
                </span>
              ))}
              {tags.length > 5 && <span className="text-[11px] leading-4 text-ink-3">+{tags.length - 5}</span>}
            </div>
          )}
        </button>
      )}
      <div className="flex min-w-0 items-center justify-between gap-2 border-t border-rule px-4 py-2">
        <div className="ink-clamp-1 min-w-0 text-[11px] leading-5 text-ink-3">
          <span data-testid="note-word-count">{formatWordCount(note.wordCount)}</span>
          <span aria-hidden="true"> · </span>
          <span>{formatReadingLabel(note.readingMinutes)}</span>
          <span aria-hidden="true"> · </span>
          <span>{formatRelativeTime(note.updatedAt)}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {trashMode ? (
            <>
              <button
                type="button"
                data-testid="restore-note-button"
                aria-label={`恢复文稿：${note.title}`}
                onClick={() => void restoreNote(note.id)}
                className="ink-tap inline-flex h-8 items-center gap-1 rounded-lg px-2 text-xs font-medium text-tint active:bg-tint-soft"
              >
                <RotateCcw size={14} aria-hidden="true" />
                恢复
              </button>
              <button
                type="button"
                data-testid="delete-note-button"
                aria-label={`永久删除：${note.title}`}
                onClick={askPermanentDelete}
                className="ink-tap inline-flex h-8 items-center gap-1 rounded-lg px-2 text-xs font-medium text-seal active:bg-[color:var(--seal-soft)]"
              >
                <Trash2 size={14} aria-hidden="true" />
                删除
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                data-testid="pin-note-button"
                aria-label={note.isPinned ? `取消置顶：${note.title}` : `置顶：${note.title}`}
                aria-pressed={note.isPinned}
                onClick={() => void setPinned(note.id, !note.isPinned)}
                className={`ink-tap grid h-8 w-8 place-items-center rounded-full transition active:bg-tint-soft ${note.isPinned ? 'text-tint' : 'text-ink-3'}`}
              >
                <Pin size={15} fill={note.isPinned ? 'currentColor' : 'none'} aria-hidden="true" />
              </button>
              <button
                type="button"
                data-testid="trash-note-button"
                aria-label={`移入废纸篓：${note.title}`}
                onClick={() => void moveToTrash(note.id)}
                className="ink-tap grid h-8 w-8 place-items-center rounded-full text-ink-3 transition active:bg-[color:var(--seal-soft)] active:text-seal"
              >
                <Trash2 size={15} aria-hidden="true" />
              </button>
            </>
          )}
        </div>
      </div>
    </article>
  );
}
