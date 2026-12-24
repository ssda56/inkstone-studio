import { forwardRef, useImperativeHandle, useLayoutEffect, useRef } from 'react';
import { createEditorSession, type EditorSessionOptions, type LivePreviewEditorHandle } from './editorSession';
import './editor.css';

export type { LivePreviewEditorHandle } from './editorSession';
export interface LivePreviewEditorProps extends EditorSessionOptions {
  className?: string;
}

// The CM document is authoritative. A React render (including a status/theme
// update) must never rebuild the view or dispatch a body replacement.
export const LivePreviewEditor = forwardRef<LivePreviewEditorHandle, LivePreviewEditorProps>(
  function LivePreviewEditor(props, ref) {
    const { noteId, readOnly, className } = props;
    const latest = useRef(props);
    const host = useRef<HTMLDivElement>(null);
    const session = useRef<LivePreviewEditorHandle | null>(null);
    useLayoutEffect(() => { latest.current = props; });
    useLayoutEffect(() => {
      const editor = createEditorSession(host.current!, {
        ...latest.current,
        onChange: (content, revision) => latest.current.onChange(content, revision),
        onCompositionChange: active => latest.current.onCompositionChange?.(active),
        resolveAssetUrl: path => latest.current.resolveAssetUrl?.(path),
      });
      session.current = editor;
      return () => { session.current = null; editor.destroy(); };
    }, [noteId]);
    useLayoutEffect(() => { session.current?.setReadOnly(!!readOnly); }, [readOnly]);
    useImperativeHandle(ref, () => session.current!);
    return <div ref={host} className={`ink-editor ${className ?? ''}`} data-testid="live-preview-editor" />;
  },
);

export default LivePreviewEditor;
