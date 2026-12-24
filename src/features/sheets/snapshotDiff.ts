export interface DiffLine {
  type: 'same' | 'added' | 'removed';
  text: string;
}

export interface DiffSummary {
  added: number;
  removed: number;
  lines: DiffLine[];
  truncated: boolean;
}

const LCS_CELL_LIMIT = 1_000_000;

/** Line diff older snapshot -> current body. Falls back to a prefix/suffix block diff for huge manuscripts. */
export function computeLineDiff(before: string, after: string, maxLines = 160): DiffSummary {
  const a = before.replace(/\r\n/g, '\n').split('\n');
  const b = after.replace(/\r\n/g, '\n').split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA -= 1; endB -= 1; }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const middle: DiffLine[] = [];
  if (midA.length * midB.length > LCS_CELL_LIMIT) {
    for (const text of midA) middle.push({ type: 'removed', text });
    for (const text of midB) middle.push({ type: 'added', text });
  } else {
    const n = midA.length;
    const m = midB.length;
    const width = m + 1;
    const table = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        table[i * width + j] = midA[i] === midB[j]
          ? table[(i + 1) * width + j + 1] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        middle.push({ type: 'same', text: midA[i] });
        i += 1;
        j += 1;
      } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
        middle.push({ type: 'removed', text: midA[i] });
        i += 1;
      } else {
        middle.push({ type: 'added', text: midB[j] });
        j += 1;
      }
    }
    while (i < n) { middle.push({ type: 'removed', text: midA[i] }); i += 1; }
    while (j < m) { middle.push({ type: 'added', text: midB[j] }); j += 1; }
  }
  const lines: DiffLine[] = [];
  for (let k = 0; k < start; k += 1) lines.push({ type: 'same', text: a[k] });
  lines.push(...middle);
  for (let k = 0; k < a.length - endA; k += 1) lines.push({ type: 'same', text: a[endA + k] });
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.type === 'added') added += 1;
    else if (line.type === 'removed') removed += 1;
  }
  return { added, removed, lines: lines.slice(0, Math.max(1, maxLines)), truncated: lines.length > maxLines };
}
