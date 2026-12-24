import { useLayoutEffect, useRef } from 'react';
import { enhanceMarkdown, renderMarkdown, type MarkdownRenderOptions } from '@/core/markdownEngine';
import './editor.css';

export interface ReadingViewProps extends Omit<MarkdownRenderOptions, 'signal'> {
  content: string;
  className?: string;
}

export function ReadingView({ content, theme, resolveAssetUrl, className }: ReadingViewProps) {
  const body = useRef<HTMLDivElement>(null);
  const resolver = useRef(resolveAssetUrl);
  useLayoutEffect(() => { resolver.current = resolveAssetUrl; }, [resolveAssetUrl]);
  useLayoutEffect(() => {
    const controller = new AbortController();
    const node = document.createElement('div');
    node.innerHTML = renderMarkdown(content);
    body.current!.replaceChildren(node);
    // Each render owns a separate subtree; late results never touch another note.
    void enhanceMarkdown(node, { theme, resolveAssetUrl: path => resolver.current?.(path), signal: controller.signal });
    return () => controller.abort();
  }, [content, theme]);
  return <article className={`ink-reading reading-prose ${className ?? ''}`} data-testid="reading-view" aria-label="纯阅读" ref={body} />;
}

export default ReadingView;
