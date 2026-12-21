import type { IBufferLine, Terminal as XTerm } from '@xterm/xterm';

/**
 * One visual row of a terminal selection, ready for line-reflow decisions.
 * `text` is the selected slice of the row, already right-trimmed the same way
 * xterm's own selectionText trims it.
 */
export interface CopyRow {
  text: string;
  /** True when the terminal soft-wrapped this row from the previous one. */
  isWrapped: boolean;
  /** Right edge (exclusive, in cells) of the row's content, ignoring trailing blanks. */
  contentEnd: number;
}

/**
 * Collapse TUI hard-wrapped rows back into logical lines.
 *
 * Terminals only flag automatic soft wraps (`isWrapped`), so xterm's default
 * copy already joins those. Agent TUIs (Claude Code, Qoder CLI) wrap text in
 * their own layout and emit each visual row as a separate hard line: every
 * row's newline is real to the buffer, even when the paragraph simply ran past
 * the right edge. This rebuilds the paragraph while leaving genuine line
 * breaks, blank lines and block markers alone.
 *
 * Returns null when no hard-wrap join was applied, so the caller can defer to
 * xterm's untouched selection text.
 */
export function reflowCopyRows(rows: CopyRow[], cols: number): string | null {
  if (rows.length === 0) return null;
  let out = rows[0]!.text;
  let joined = false;
  const maxGap = wrapGapLimit(cols);
  for (let i = 1; i < rows.length; i++) {
    const prev = rows[i - 1]!;
    const next = rows[i]!;
    if (next.isWrapped) {
      out += next.text;
      continue;
    }
    if (shouldJoinHardWrap(prev, next, cols, maxGap)) {
      joined = true;
      out = joinWrappedFragments(out, next.text, cols - prev.contentEnd <= 1);
    } else {
      out += '\n' + next.text;
    }
  }
  if (!joined) return null;
  return out.replace(/\u00a0/g, ' ');
}

/** Maximum blank cells between a hard-wrapped row's content and the right
 * edge. Word wrap leaves a gap shorter than the word it moved to the next
 * row (plus the TUI's small right margin), so several cells of slack are
 * expected; too large and ordinary line endings would start joining. */
function wrapGapLimit(cols: number): number {
  return Math.max(5, Math.min(16, Math.round(cols * 0.2)));
}

function shouldJoinHardWrap(prev: CopyRow, next: CopyRow, cols: number, maxGap: number): boolean {
  if (!prev.text.trim() || !next.text.trim()) return false;
  if (startsNewBlock(next.text)) return false;
  if (looksLikeChrome(prev.text) || looksLikeChrome(next.text)) return false;
  const gap = cols - prev.contentEnd;
  if (gap < 0 || gap > maxGap) return false;
  return true;
}

/** Markers that begin a fresh block/list/UI row rather than continue a wrapped one. */
function startsNewBlock(text: string): boolean {
  const t = text.replace(/^[ \t]+/, '');
  return /^(?:[•●○◦·⏺❯▶▸▪▫✻✽✶]\s*|[-*+]\s|\d+[.)]\s|#{1,6}\s|>|\||│|┃|╭|╰|├|┌|└|─|═|┬|┴|┼)/.test(
    t
  );
}

/** Borders and table/frame rows are never prose continuations. */
function looksLikeChrome(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  return /^[╭╰├└┌┬┴┼─═━│┃║|]/.test(t) || /[╮╯┤┘┐─═━│┃║|]$/.test(t);
}

function joinWrappedFragments(prev: string, next: string, nearlyFull: boolean): string {
  const right = prev.replace(/[ \t]+$/, '');
  const left = next.replace(/^[ \t]+/, '');
  if (!right) return left;
  if (!left) return right;
  const last = [...right].pop()!;
  const first = [...left][0]!;
  return right + (needsSpaceBetween(last, first, nearlyFull) ? ' ' : '') + left;
}

function isCjk(ch: string): boolean {
  const cp = ch.codePointAt(0)!;
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

/**
 * A TUI word wrap drops the space at the break, so English fragments need
 * one put back. CJK text breaks between characters without a space; mixed
 * boundaries only get a space when the row broke noticeably before the edge
 * (which indicates a wrapped word boundary rather than a character break).
 */
function needsSpaceBetween(last: string, first: string, nearlyFull: boolean): boolean {
  const lastCjk = isCjk(last);
  const firstCjk = isCjk(first);
  if (lastCjk && firstCjk) return false;
  if (lastCjk || firstCjk) return !nearlyFull;
  return true;
}

function measureLine(line: IBufferLine, cols: number): number {
  let end = 0;
  for (let x = 0; x < cols; x++) {
    const cell = line.getCell(x);
    if (!cell) break;
    const chars = cell.getChars();
    if (chars !== '') {
      end = Math.max(end, x + (cell.getWidth() || 1));
    }
  }
  return Math.min(end, cols);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Column selections are rectangular by design; let xterm copy them verbatim. */
function isColumnSelection(term: XTerm): boolean {
  const service = (
    term as unknown as {
      _selectionService?: { _activeSelectionMode?: number };
    }
  )._selectionService;
  return service?._activeSelectionMode === 3;
}

function buildSmartSelectionText(term: XTerm): string | null {
  if (isColumnSelection(term)) return null;
  const pos = term.getSelectionPosition();
  if (!pos) return null;
  const buffer = term.buffer.active;
  const cols = term.cols;
  if (buffer.length === 0) return null;
  const startY = clamp(pos.start.y, 0, buffer.length - 1);
  const endY = clamp(pos.end.y, startY, buffer.length - 1);
  const startX = clamp(pos.start.x, 0, cols);
  const endX = clamp(pos.end.x, 0, cols);
  if (startY === endY && endX <= startX) return null;

  const rows: CopyRow[] = [];
  for (let y = startY; y <= endY; y++) {
    const line = buffer.getLine(y);
    if (!line) {
      rows.push({ text: '', isWrapped: false, contentEnd: 0 });
      continue;
    }
    const from = y === startY ? startX : 0;
    const text = line.translateToString(true, from, y === endY ? endX : undefined);
    rows.push({
      text,
      isWrapped: line.isWrapped,
      contentEnd: measureLine(line, cols),
    });
  }
  return reflowCopyRows(rows, cols);
}

/**
 * Intercept copy events inside the terminal container before xterm's own
 * handler sees them. When a TUI hard wrap was reflowed, the reconstructed
 * text replaces xterm's row-per-line selection; otherwise the event is left
 * untouched so xterm handles the copy exactly as before.
 */
export function attachSmartCopy(
  container: HTMLElement,
  term: XTerm,
  isTuiSession: () => boolean
): () => void {
  const onCopy = (event: ClipboardEvent) => {
    if (!isTuiSession()) return;
    if (!event.clipboardData || !term.hasSelection()) return;
    const text = buildSmartSelectionText(term);
    if (text === null) return;
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
    event.stopPropagation();
  };
  container.addEventListener('copy', onCopy, true);
  return () => container.removeEventListener('copy', onCopy, true);
}
