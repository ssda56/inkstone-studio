import {
  AlignmentType,
  BorderStyle,
  Document,
  HeadingLevel,
  ImageRun,
  Packer,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
  type ParagraphChild,
} from 'docx';
import type Token from 'markdown-it/lib/token.mjs';
import { parseMarkdown, renderMermaid, sanitizeMermaidSvg } from '../markdownEngine';
import type { ThemeMode } from '../../platform/types';
import {
  base64ToBytes,
  mimeToDocxImageType,
  normalizeAssetFileName,
  readImageDimensions,
} from './exportAssets';
import { THEME_PALETTES } from './exportStyles';
import { type LockSnapshotOptions, lockNoteExportSnapshot, buildNoteExportFileName } from './exportSnapshot';
import {
  ExportError,
  throwIfAborted,
  type ExportArtifact,
  type ExportCommonOptions,
  type ExportAssetSnapshot,
  type NoteExportSnapshot,
} from './exportTypes';

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const MAX_IMAGE_WIDTH_PX = 520;

type DocxImageType = 'png' | 'jpg' | 'gif' | 'bmp';

interface PreparedImage {
  type: DocxImageType;
  data: Uint8Array;
  width: number;
  height: number;
}

function toHexColor(value: string, fallback: string): string {
  const m = /^#([0-9a-f]{6})$/i.exec(value.trim());
  return m ? m[1].toUpperCase() : fallback;
}

async function convertBlobToPngBytes(bytes: Uint8Array, mimeType: string): Promise<{ data: Uint8Array; width: number; height: number } | null> {
  if (typeof document === 'undefined' || typeof Image === 'undefined' || typeof URL === 'undefined' || !URL.createObjectURL) return null;
  try {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const blob = new Blob([copy.buffer], { type: mimeType });
    const objectUrl = URL.createObjectURL(blob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Image decode failed'));
        el.src = objectUrl;
      });
      const w = img.naturalWidth || 1;
      const h = img.naturalHeight || 1;
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(img, 0, 0, w, h);
      const pngBlob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!pngBlob) return null;
      const buf = new Uint8Array(await pngBlob.arrayBuffer());
      return { data: buf, width: w, height: h };
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  } catch {
    return null;
  }
}

function buildPreparedImage(type: DocxImageType, data: Uint8Array): PreparedImage {
  const dims = readImageDimensions(data, type) ?? { width: 480, height: 320 };
  const scale = dims.width > MAX_IMAGE_WIDTH_PX ? MAX_IMAGE_WIDTH_PX / dims.width : 1;
  return {
    type,
    data,
    width: Math.max(1, Math.round(dims.width * scale)),
    height: Math.max(1, Math.round(dims.height * scale)),
  };
}

async function renderMermaidPng(svg: string): Promise<{ data: Uint8Array; width: number; height: number } | null> {
  if (typeof document === 'undefined' || typeof Image === 'undefined' || typeof XMLSerializer === 'undefined') return null;
  try {
    const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
    const svgEl = doc.documentElement as unknown as SVGSVGElement;
    const vb = svgEl.getAttribute('viewBox')?.split(/[\s,]+/).map(Number);
    const w = Number(svgEl.getAttribute('width')) || (vb && vb[2] ? vb[2] : 600);
    const h = Number(svgEl.getAttribute('height')) || (vb && vb[3] ? vb[3] : 400);
    if (!svgEl.getAttribute('xmlns')) svgEl.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    const serialized = new XMLSerializer().serializeToString(svgEl);
    const svgBytes = new TextEncoder().encode(serialized);
    const copy = new Uint8Array(svgBytes.byteLength);
    copy.set(svgBytes);
    const blob = new Blob([copy.buffer], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('SVG decode failed'));
        el.src = url;
      });
      const scale = w > MAX_IMAGE_WIDTH_PX ? MAX_IMAGE_WIDTH_PX / w : 1;
      const outW = Math.max(1, Math.round(w * scale));
      const outH = Math.max(1, Math.round(h * scale));
      const canvas = document.createElement('canvas');
      canvas.width = outW;
      canvas.height = outH;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, outW, outH);
      ctx.drawImage(img, 0, 0, outW, outH);
      const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!png) return null;
      const bytes = new Uint8Array(await png.arrayBuffer());
      return { data: bytes, width: outW, height: outH };
    } finally {
      URL.revokeObjectURL(url);
    }
  } catch {
    return null;
  }
}

interface InlineStyleState {
  bold: boolean;
  italics: boolean;
  strike: boolean;
  code: boolean;
  linkColor?: string;
}

function findCloseIndex(tokens: Token[], from: number, openType: string, closeType: string): number {
  let depth = 0;
  for (let i = from; i < tokens.length; i++) {
    if (tokens[i].type === openType) depth++;
    else if (tokens[i].type === closeType) {
      if (depth === 0) return i;
      depth--;
    }
  }
  return tokens.length;
}

function splitListItems(tokens: Token[]): Token[][] {
  const items: Token[][] = [];
  let cur: Token[] | null = null;
  for (const t of tokens) {
    if (t.type === 'list_item_open') {
      cur = [];
    } else if (t.type === 'list_item_close') {
      if (cur) items.push(cur);
      cur = null;
    } else if (cur) {
      cur.push(t);
    }
  }
  if (cur && cur.length > 0) items.push(cur);
  return items;
}

class DocxBuilder {
  private readonly snapshot: NoteExportSnapshot;
  private readonly options: ExportCommonOptions;
  private readonly theme: ThemeMode;
  private readonly warnings: string[] = [];
  private readonly assetsByName = new Map<string, ExportAssetSnapshot>();

  constructor(snapshot: NoteExportSnapshot, options: ExportCommonOptions) {
    this.snapshot = snapshot;
    this.options = options;
    this.theme = options.theme ?? snapshot.theme ?? 'cobalt';
    for (const asset of snapshot.assets) {
      this.assetsByName.set(asset.fileName.toLowerCase(), asset);
    }
  }

  private findAsset(rawSrc: string): ExportAssetSnapshot | undefined {
    const fileName = normalizeAssetFileName(rawSrc);
    if (!fileName) return undefined;
    return this.assetsByName.get(fileName.toLowerCase());
  }

  private palette() {
    return THEME_PALETTES[this.theme];
  }

  private async inlineChildren(token: Token): Promise<ParagraphChild[]> {
    return this.walkInlineTokens(token.children ?? [], { bold: false, italics: false, strike: false, code: false });
  }

  private async walkInlineTokens(tokens: Token[], state: InlineStyleState): Promise<ParagraphChild[]> {
    const out: Array<Promise<ParagraphChild> | ParagraphChild> = [];
    const p = this.palette();
    const nextStyle = (patch: Partial<InlineStyleState>): InlineStyleState => ({ ...state, ...patch });
    const segments: Array<{ type: 'text'; text: string; style: InlineStyleState } | { type: 'image'; token: Token } | { type: 'break' }> = [];
    const visit = (list: Token[], s: InlineStyleState) => {
      for (let i = 0; i < list.length; i++) {
        const t = list[i];
        if (t.type === 'text') {
          if (t.content) segments.push({ type: 'text', text: t.content, style: s });
        } else if (t.type === 'code_inline') {
          segments.push({ type: 'text', text: t.content, style: { ...s, code: true } });
        } else if (t.type === 'math_inline') {
          segments.push({ type: 'text', text: t.content, style: { ...s, italics: true } });
        } else if (t.type === 'softbreak' || t.type === 'hardbreak') {
          segments.push({ type: 'break' });
        } else if (t.type === 'image') {
          segments.push({ type: 'image', token: t });
        } else if (t.type === 'strong_open') {
          const end = findCloseIndex(list, i + 1, 'strong_open', 'strong_close');
          visit(list.slice(i + 1, end), nextStyle({ bold: true }));
          i = end;
        } else if (t.type === 'em_open') {
          const end = findCloseIndex(list, i + 1, 'em_open', 'em_close');
          visit(list.slice(i + 1, end), nextStyle({ italics: true }));
          i = end;
        } else if (t.type === 's_open') {
          const end = findCloseIndex(list, i + 1, 's_open', 's_close');
          visit(list.slice(i + 1, end), nextStyle({ strike: true }));
          i = end;
        } else if (t.type === 'link_open') {
          const closeIdx = findCloseIndex(list, i + 1, 'link_open', 'link_close');
          visit(list.slice(i + 1, closeIdx), nextStyle({ linkColor: p.tint }));
          i = closeIdx;
        } else if (t.content && !t.type.endsWith('_open') && !t.type.endsWith('_close')) {
          segments.push({ type: 'text', text: t.content, style: s });
        }
      }
    };
    visit(tokens, state);

    let textBuffer = '';
    let currentStyle = state;
    const flushText = () => {
      if (!textBuffer) return;
      out.push(new TextRun({
        text: textBuffer,
        bold: currentStyle.bold || undefined,
        italics: currentStyle.italics || undefined,
        strike: currentStyle.strike || undefined,
        color: currentStyle.linkColor ? toHexColor(p.tint, '2256A6') : currentStyle.code ? toHexColor(p.seal, 'B84A39') : undefined,
        font: currentStyle.code ? 'Consolas' : undefined,
        shading: currentStyle.code ? { type: ShadingType.CLEAR, color: 'auto', fill: 'EEF2F6' } : undefined,
      }));
      textBuffer = '';
    };
    for (const seg of segments) {
      if (seg.type === 'break') {
        flushText();
        out.push(new TextRun({ text: '', break: 1 }));
      } else if (seg.type === 'text') {
        if (textBuffer && JSON.stringify(currentStyle) !== JSON.stringify(seg.style)) flushText();
        currentStyle = seg.style;
        textBuffer += seg.text;
      } else {
        flushText();
        out.push(this.imageRunFor(seg.token));
      }
    }
    flushText();
    return Promise.all(out);
  }

  private async imageRunFor(token: Token): Promise<ParagraphChild> {
    const rawSrc = token.attrGet('src') ?? '';
    const alt = token.content || '图片';
    const asset = this.findAsset(rawSrc);
    if (!asset) {
      this.warnings.push(`DOCX 导出未找到本地图片，保留替代文本: ${alt}`);
      return new TextRun({ text: `[${alt}]`, color: '697D93' });
    }
    const bytes = base64ToBytes(asset.base64);
    const docxType = mimeToDocxImageType(asset.mimeType, asset.fileName);
    let prepared: PreparedImage | null = null;
    if (docxType) {
      prepared = buildPreparedImage(docxType, bytes);
    } else {
      const converted = await convertBlobToPngBytes(bytes, asset.mimeType);
      if (converted) {
        const scale = converted.width > MAX_IMAGE_WIDTH_PX ? MAX_IMAGE_WIDTH_PX / converted.width : 1;
        prepared = { type: 'png', data: converted.data, width: Math.round(converted.width * scale), height: Math.round(converted.height * scale) };
      }
    }
    if (!prepared) {
      this.warnings.push(`图片格式暂不支持直接嵌入 DOCX，已保留文字说明: ${asset.fileName}`);
      return new TextRun({ text: `[${alt}: ${asset.fileName}]`, color: '697D93', italics: true });
    }
    return new ImageRun({
      type: prepared.type,
      data: prepared.data,
      transformation: { width: prepared.width, height: prepared.height },
      altText: { title: alt, description: alt, name: asset.fileName },
    });
  }

  private makeCodeParagraph(content: string, label?: string): Paragraph {
    const sourceLines = label ? [label, ...content.split('\n')] : content.split('\n');
    const children: TextRun[] = [];
    sourceLines.forEach((line, idx) => {
      children.push(new TextRun({
        text: line.length > 0 ? line : ' ',
        font: 'Consolas',
        size: 19,
        color: '2F4257',
        ...(idx > 0 ? { break: 1 } : {}),
      }));
    });
    return new Paragraph({
      children,
      spacing: { before: 120, after: 120, line: 300 },
      indent: { left: 240, right: 120 },
      shading: { type: ShadingType.CLEAR, color: 'auto', fill: 'F2F5F9' },
      border: { left: { style: BorderStyle.SINGLE, size: 12, color: '2256A6', space: 8 } },
    });
  }

  async buildBlocks(): Promise<Array<Paragraph | Table>> {
    const tokens = parseMarkdown(this.snapshot.content);
    return this.buildBlockRange(tokens);
  }

  private async buildBlockRange(tokens: Token[], context: { blockquote?: boolean; listDepth?: number; ordered?: boolean } = {}): Promise<Array<Paragraph | Table>> {
    const out: Array<Paragraph | Table> = [];
    let i = 0;
    const orderedRef = `ink-ordered-${this.snapshot.noteId.slice(0, 6)}`;
    while (i < tokens.length) {
      throwIfAborted(this.options.signal);
      const t = tokens[i];
      if (t.type === 'heading_open') {
        const level = Number(t.tag.replace('h', '')) || 1;
        const inline = tokens[i + 1];
        const children = inline ? await this.inlineChildren(inline) : [new TextRun('')];
        const headingMap: Record<number, (typeof HeadingLevel)[keyof typeof HeadingLevel]> = {
          1: HeadingLevel.HEADING_1,
          2: HeadingLevel.HEADING_2,
          3: HeadingLevel.HEADING_3,
          4: HeadingLevel.HEADING_4,
          5: HeadingLevel.HEADING_5,
          6: HeadingLevel.HEADING_6,
        };
        out.push(new Paragraph({
          heading: headingMap[level] ?? HeadingLevel.HEADING_3,
          children,
          spacing: { before: level === 1 ? 120 : 260, after: 120 },
          keepNext: true,
        }));
        i += 3;
      } else if (t.type === 'paragraph_open') {
        const inline = tokens[i + 1];
        const children = inline ? await this.inlineChildren(inline) : [];
        const depth = context.listDepth ?? 0;
        const paraOpts: {
          children: ParagraphChild[];
          spacing: { after: number; line: number };
          numbering?: { reference: string; level: number };
          bullet?: { level: number };
          indent?: { left: number };
          border?: { left: { style: (typeof BorderStyle)[keyof typeof BorderStyle]; size: number; color: string; space: number } };
          shading?: { type: (typeof ShadingType)[keyof typeof ShadingType]; color: string; fill: string };
        } = {
          children: children.length > 0 ? children : [new TextRun('')],
          spacing: { after: 120, line: 360 },
        };
        if (depth > 0) {
          if (context.ordered) paraOpts.numbering = { reference: orderedRef, level: Math.min(8, depth - 1) };
          else paraOpts.bullet = { level: Math.min(8, depth - 1) };
        }
        if (context.blockquote) {
          paraOpts.indent = { left: 360 };
          paraOpts.border = { left: { style: BorderStyle.SINGLE, size: 12, color: '2256A6', space: 10 } };
          paraOpts.shading = { type: ShadingType.CLEAR, color: 'auto', fill: 'F6F8FB' };
        }
        out.push(new Paragraph(paraOpts));
        i += 3;
      } else if (t.type === 'bullet_list_open' || t.type === 'ordered_list_open') {
        const closeType = t.type === 'bullet_list_open' ? 'bullet_list_close' : 'ordered_list_close';
        const closeIdx = findCloseIndex(tokens, i + 1, t.type, closeType);
        const inner = tokens.slice(i + 1, closeIdx);
        const items = splitListItems(inner);
        for (const itemTokens of items) {
          const rendered = await this.buildBlockRange(itemTokens, {
            blockquote: context.blockquote,
            listDepth: (context.listDepth ?? 0) + 1,
            ordered: t.type === 'ordered_list_open',
          });
          out.push(...rendered);
        }
        i = closeIdx + 1;
      } else if (t.type === 'blockquote_open') {
        const closeIdx = findCloseIndex(tokens, i + 1, 'blockquote_open', 'blockquote_close');
        const inner = await this.buildBlockRange(tokens.slice(i + 1, closeIdx), { ...context, blockquote: true });
        out.push(...inner);
        i = closeIdx + 1;
      } else if (t.type === 'fence') {
        const info = (t.info ?? '').trim();
        if (/^mermaid(?:\s|$)/i.test(info)) {
          const png = await this.tryRenderMermaid(t.content);
          if (png) {
            out.push(new Paragraph({
              alignment: AlignmentType.CENTER,
              spacing: { before: 120, after: 120 },
              children: [new ImageRun({ type: 'png', data: png.data, transformation: { width: png.width, height: png.height } })],
            }));
          } else {
            out.push(this.makeCodeParagraph(t.content, '[Mermaid 图表源码]'));
          }
        } else {
          out.push(this.makeCodeParagraph(t.content, info ? `[${info}]` : undefined));
        }
        i += 1;
      } else if (t.type === 'math_block') {
        out.push(new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { before: 120, after: 120 },
          children: [new TextRun({ text: t.content, font: 'Cambria Math', italics: true, size: 24 })],
        }));
        i += 1;
      } else if (t.type === 'table_open') {
        const closeIdx = findCloseIndex(tokens, i + 1, 'table_open', 'table_close');
        const table = await this.buildTable(tokens.slice(i + 1, closeIdx));
        out.push(table);
        i = closeIdx + 1;
      } else if (t.type === 'hr') {
        out.push(new Paragraph({
          spacing: { before: 160, after: 160 },
          border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: 'C7D2DE', space: 1 } },
          children: [new TextRun('')],
        }));
        i += 1;
      } else {
        if (t.content && !t.type.endsWith('_close') && !t.type.endsWith('_open') && t.type !== 'list_item_open') {
          out.push(new Paragraph({ children: [new TextRun({ text: t.content })], spacing: { after: 100 } }));
        }
        i += 1;
      }
    }
    return out;
  }

  private async tryRenderMermaid(source: string): Promise<{ data: Uint8Array; width: number; height: number } | null> {
    try {
      const svg = sanitizeMermaidSvg(await renderMermaid(source, this.theme));
      return await renderMermaidPng(svg);
    } catch {
      return null;
    }
  }

  private async buildTable(tableTokens: Token[]): Promise<Table> {
    const rows: Array<{ header: boolean; cells: Token[][] }> = [];
    let current: { header: boolean; cells: Token[][] } | null = null;
    let cell: Token[] | null = null;
    for (const t of tableTokens) {
      if (t.type === 'tr_open') {
        current = { header: false, cells: [] };
      } else if (t.type === 'th_open') {
        if (current) current.header = true;
        cell = [];
      } else if (t.type === 'td_open') {
        cell = [];
      } else if (t.type === 'th_close' || t.type === 'td_close') {
        if (current && cell) current.cells.push(cell);
        cell = null;
      } else if (t.type === 'tr_close') {
        if (current) rows.push(current);
        current = null;
      } else if (cell) {
        cell.push(t);
      }
    }
    const tableRows: TableRow[] = [];
    for (const row of rows) {
      const cells: TableCell[] = [];
      for (const cellTokens of row.cells) {
        const paraChildren: ParagraphChild[] = [];
        for (const ct of cellTokens) {
          if (ct.type === 'inline') paraChildren.push(...await this.inlineChildren(ct));
          else if (ct.content) paraChildren.push(new TextRun(ct.content));
        }
        cells.push(new TableCell({
          width: { size: 0, type: WidthType.AUTO },
          shading: row.header ? { type: ShadingType.CLEAR, color: 'auto', fill: 'EBF1F8' } : undefined,
          margins: { top: 80, bottom: 80, left: 120, right: 120 },
          children: [new Paragraph({ children: paraChildren.length ? paraChildren : [new TextRun('')] })],
        }));
      }
      tableRows.push(new TableRow({ tableHeader: row.header, children: cells }));
    }
    return new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      rows: tableRows,
    });
  }

  async buildDocument(): Promise<{ doc: Document; warnings: string[] }> {
    const title = this.snapshot.meta.title || '未命名文稿';
    const blocks = await this.buildBlocks();
    const orderedRef = `ink-ordered-${this.snapshot.noteId.slice(0, 6)}`;
    const seal = (this.options.authorSeal ?? '砚台').slice(0, 8);
    const doc = new Document({
      creator: 'Inkstone Studio Mobile',
      title,
      description: 'Exported offline by Inkstone Studio Mobile',
      styles: {
        default: {
          document: {
            run: { font: 'Noto Serif SC', size: 22, color: '2F4257' },
            paragraph: { spacing: { line: 360 } },
          },
          heading1: { run: { font: 'Noto Serif SC', size: 36, bold: true, color: '172536' } },
          heading2: { run: { font: 'Noto Serif SC', size: 30, bold: true, color: '172536' } },
          heading3: { run: { font: 'Noto Serif SC', size: 26, bold: true, color: '172536' } },
        },
      },
      numbering: {
        config: [{
          reference: orderedRef,
          levels: [0, 1, 2].map((lvl) => ({
            level: lvl,
            format: 'decimal' as const,
            text: '%' + (lvl + 1) + '.',
            alignment: AlignmentType.LEFT,
            style: { paragraph: { indent: { left: 480 + lvl * 360, hanging: 240 } } },
          })),
        }],
      },
      sections: [{
        properties: {
          page: { margin: { top: 1080, bottom: 1080, left: 1080, right: 1080 } },
        },
        children: [
          ...blocks,
          new Paragraph({
            alignment: AlignmentType.RIGHT,
            spacing: { before: 480 },
            children: [
              new TextRun({ text: '砚台 · 离线导出   ', color: '697D93', size: 18 }),
              new TextRun({ text: `【${seal}】`, color: 'B84A39', bold: true, size: 22 }),
            ],
          }),
        ],
      }],
    });
    return { doc, warnings: this.warnings };
  }
}

export async function exportDocxFromSnapshot(
  snapshot: NoteExportSnapshot,
  options: ExportCommonOptions = {},
): Promise<ExportArtifact> {
  try {
    const builder = new DocxBuilder(snapshot, options);
    const { doc, warnings } = await builder.buildDocument();
    throwIfAborted(options.signal);
    const blob = await Packer.toBlob(doc);
    if (blob.size < 1000) throw new Error('DOCX archive unexpectedly small');
    return {
      format: 'docx',
      fileName: buildNoteExportFileName(snapshot.meta.title, 'docx'),
      mimeType: DOCX_MIME,
      data: blob,
      warnings: [...(snapshot.warnings ?? []), ...warnings],
      revision: snapshot.revision,
      contentHash: snapshot.contentHash,
    };
  } catch (err) {
    if (err instanceof ExportError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new ExportError('IMAGE_ENCODE_FAILED', `DOCX 生成失败: ${msg}`);
  }
}

export async function exportNoteDocx(
  noteId: string,
  options: ExportCommonOptions & LockSnapshotOptions = {},
): Promise<ExportArtifact> {
  const snapshot = await lockNoteExportSnapshot(noteId, options);
  return exportDocxFromSnapshot(snapshot, options);
}

export const exportToDocx = exportNoteDocx;
