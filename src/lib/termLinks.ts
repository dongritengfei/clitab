import type { IBufferLine, ILink, ILinkProvider, Terminal } from '@xterm/xterm';

export type TermLinkKind = 'url' | 'file';

export interface TermLinkMatch {
  /** Index into the line string (inclusive). */
  start: number;
  /** Index into the line string (exclusive). */
  end: number;
  text: string;
  kind: TermLinkKind;
}

const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/gi;
// A path starts at `/` or `~/` and runs until whitespace or a character that
// commonly terminates a path in shell output. `\ ` keeps shell-escaped spaces
// inside the match.
const PATH_RE = /(?:~\/|\/)(?:\\ |[^\s"'`<>|])+/g;

/** Characters that can legally precede an absolute path in a line of text.
 * Anything else (letters, digits, dots, `-`, `~`, `/`, `\`) means the slash is
 * part of a relative path, a URL, or some other token. */
function isPathBoundary(prev: string | undefined): boolean {
  return prev === undefined || !/[A-Za-z0-9_.~\-/\\]/.test(prev);
}

function countChar(text: string, end: number, ch: string): number {
  let n = 0;
  for (let i = 0; i < end; i++) if (text[i] === ch) n++;
  return n;
}

function trimTrailingPunctuation(text: string): string {
  let end = text.length;
  for (;;) {
    if (end === 0) break;
    const ch = text.charAt(end - 1);
    if ('.,;:!?'.includes(ch)) {
      end--;
      continue;
    }
    const closing = ch === ')' ? '(' : ch === ']' ? '[' : ch === '}' ? '{' : null;
    if (closing && countChar(text, end, closing) < countChar(text, end, ch)) {
      end--;
      continue;
    }
    break;
  }
  return text.slice(0, end);
}

/**
 * Find clickable links in one logical terminal line: http(s) URLs and absolute
 * filesystem paths (including `~/…`). Indices refer to `text`.
 */
export function findTermLinks(text: string): TermLinkMatch[] {
  const matches: TermLinkMatch[] = [];
  const urlSpans: Array<[number, number]> = [];

  for (const m of text.matchAll(URL_RE)) {
    const trimmed = trimTrailingPunctuation(m[0]);
    if (!trimmed) continue;
    const start = m.index ?? 0;
    const end = start + trimmed.length;
    matches.push({ start, end, text: trimmed, kind: 'url' });
    urlSpans.push([start, end]);
  }

  for (const m of text.matchAll(PATH_RE)) {
    const start = m.index ?? 0;
    if (!isPathBoundary(start > 0 ? text[start - 1] : undefined)) continue;
    const trimmed = trimTrailingPunctuation(m[0]);
    if (trimmed === '/' || trimmed === '~/') continue;
    const end = start + trimmed.length;
    if (urlSpans.some(([s, e]) => start < e && end > s)) continue;
    matches.push({ start, end, text: trimmed, kind: 'file' });
  }

  return matches.sort((a, b) => a.start - b.start);
}

interface CellText {
  text: string;
  /** 1-based buffer y for each UTF-16 code unit in `text`. */
  lineNumbers: number[];
  /** Zero-based start column of each code unit's cell. */
  columns: number[];
  /** Cell width of each code unit's cell. */
  widths: number[];
}

interface SoftGroup extends CellText {
  /** 0-based buffer line index of the first row. */
  first: number;
  /** 0-based buffer line index of the last row. */
  last: number;
}

/**
 * Read the soft-wrapped logical line containing `lineNumber` (1-based), while
 * remembering each character's buffer position so links stay aligned after
 * CJK/wide glyphs and may span rows. Only the final row is right-trimmed —
 * spaces before a soft wrap belong to the line. `skipLeadingWhitespace` drops
 * indentation on the first row, used when gluing a hard-wrapped continuation.
 */
function readSoftGroup(
  term: Terminal,
  lineNumber: number,
  skipLeadingWhitespace: boolean
): SoftGroup {
  const buffer = term.buffer.active;
  let first = lineNumber - 1;
  while (first > 0 && buffer.getLine(first)?.isWrapped) first--;
  let last = lineNumber - 1;
  while (buffer.getLine(last + 1)?.isWrapped) last++;

  const chars: string[] = [];
  const lineNumbers: number[] = [];
  const columns: number[] = [];
  const widths: number[] = [];

  for (let idx = first; idx <= last; idx++) {
    const line: IBufferLine | undefined = buffer.getLine(idx);
    if (!line) continue;
    const rowStart = chars.length;
    const y = idx + 1;
    let skipping = skipLeadingWhitespace && idx === first;
    for (let col = 0; col < line.length; col++) {
      const cell = line.getCell(col);
      if (!cell) continue;
      const width = cell.getWidth();
      const content = cell.getChars();
      if (skipping) {
        if (content.length === 0 || content === ' ') continue;
        skipping = false;
      }
      if (content.length > 0) {
        for (let i = 0; i < content.length; i++) {
          chars.push(content.charAt(i));
          lineNumbers.push(y);
          columns.push(col);
          widths.push(width);
        }
      } else if (width > 0) {
        chars.push(' ');
        lineNumbers.push(y);
        columns.push(col);
        widths.push(width);
      }
    }
    if (idx === last) {
      while (chars.length > rowStart && chars[chars.length - 1] === ' ') {
        chars.pop();
        lineNumbers.pop();
        columns.pop();
        widths.pop();
      }
    }
  }
  return { first, last, text: chars.join(''), lineNumbers, columns, widths };
}

interface ChainGroup {
  first: number;
  last: number;
}

function combineChain(term: Terminal, chain: ChainGroup[]): CellText {
  const parts: string[] = [];
  const lineNumbers: number[] = [];
  const columns: number[] = [];
  const widths: number[] = [];
  for (let i = 0; i < chain.length; i++) {
    const group = chain[i];
    if (!group) continue;
    const part = readSoftGroup(term, group.first + 1, i > 0);
    parts.push(part.text);
    for (let j = 0; j < part.lineNumbers.length; j++) {
      lineNumbers.push(part.lineNumbers[j] ?? 0);
      columns.push(part.columns[j] ?? 0);
      widths.push(part.widths[j] ?? 1);
    }
  }
  return { text: parts.join(''), lineNumbers, columns, widths };
}

function lastLinkEndingAt(text: string): TermLinkMatch | undefined {
  if (!text) return undefined;
  const matches = findTermLinks(text);
  for (let i = matches.length - 1; i >= 0; i--) {
    const match = matches[i];
    if (match && match.end === text.length) return match;
  }
  return undefined;
}

function firstToken(text: string): string {
  const trimmed = text.trimStart();
  return /^\S+/.exec(trimmed)?.[0] ?? '';
}

function lastToken(text: string): string {
  const trimmed = text.trimEnd();
  return /\S+$/.exec(trimmed)?.[0] ?? '';
}

const CONTINUATION_TOKEN_RE = /^[^\s"'`<>|]+$/;
const CONTINUATION_SIGNAL_RE = /[/?#&=%.]/;
const PROSE_WORD_RE = /^[A-Za-z]{1,20}[.,;:!?]?$/;
const NEW_URL_RE = /^https?:\/\//i;
const MIN_WRAP_LINE_LENGTH = 40;
const MIN_FRAGMENT_LENGTH = 8;

/**
 * Whether `nextToken` looks like the wrap continuation of the link fragment
 * ending `previousLine`. The previous token must carry URL/path punctuation
 * so ordinary prose is not stitched together, and the next token must not look
 * like a new URL or an ordinary sentence-start word.
 */
function canContinueLink(
  previousLineLength: number,
  previousToken: string,
  nextToken: string
): boolean {
  if (previousLineLength < MIN_WRAP_LINE_LENGTH) return false;
  if (previousToken.length < MIN_FRAGMENT_LENGTH) return false;
  if (!nextToken) return false;
  if (!CONTINUATION_TOKEN_RE.test(previousToken)) return false;
  if (!CONTINUATION_TOKEN_RE.test(nextToken)) return false;
  if (!CONTINUATION_SIGNAL_RE.test(previousToken)) return false;
  if (NEW_URL_RE.test(nextToken)) return false;
  if (PROSE_WORD_RE.test(nextToken)) return false;
  return true;
}

/**
 * Build the text for links around `bufferLineNumber`: xterm soft wraps plus
 * hard line breaks inserted by TUIs/CLIs that wrap long URLs or paths at a
 * width of their own. Hard continuations are glued only when the previous row
 * ends in a link-looking fragment and the next row starts with continuation
 * characters (preventing arbitrary adjacent prose lines from merging).
 */
function buildLinkChain(term: Terminal, bufferLineNumber: number): CellText {
  const buffer = term.buffer.active;
  const initial = readSoftGroup(term, bufferLineNumber, false);
  const chain: ChainGroup[] = [{ first: initial.first, last: initial.last }];

  // Walk upward through hard-wrapped continuation fragments.
  for (;;) {
    const head = chain[0];
    if (!head || head.first <= 0) break;
    const prevGroup = readSoftGroup(term, head.first, false);
    const currentCombined = combineChain(term, chain);
    const nextToken = firstToken(currentCombined.text);
    if (!nextToken) break;
    const prevText = prevGroup.text;
    const anchored = lastLinkEndingAt(prevText);
    const prevToken = anchored ? anchored.text : lastToken(prevText);
    if (!anchored) {
      if (prevToken.length < MIN_FRAGMENT_LENGTH) break;
      if (!CONTINUATION_TOKEN_RE.test(prevToken)) break;
      if (!CONTINUATION_SIGNAL_RE.test(prevToken)) break;
    }
    if (!canContinueLink(prevText.length, prevToken, nextToken)) break;
    chain.unshift({ first: prevGroup.first, last: prevGroup.last });
  }

  // Walk downward while the anchored link at the end reaches into the next row.
  for (;;) {
    const combined = combineChain(term, chain);
    const endMatch = lastLinkEndingAt(combined.text);
    if (!endMatch) break;
    const tail = chain[chain.length - 1];
    if (!tail) break;
    const nextStart = tail.last + 1;
    if (!buffer.getLine(nextStart)) break;
    const nextGroup = readSoftGroup(term, nextStart + 1, false);
    const tailText = readSoftGroup(term, tail.first + 1, false).text;
    const nextToken = firstToken(nextGroup.text);
    if (!canContinueLink(tailText.length, endMatch.text, nextToken)) break;

    const candidateChain = [...chain, { first: nextGroup.first, last: nextGroup.last }];
    const candidate = combineChain(term, candidateChain);
    const candidateMatch = lastLinkEndingAt(candidate.text);
    if (
      !candidateMatch ||
      candidateMatch.kind !== endMatch.kind ||
      candidateMatch.start !== endMatch.start ||
      candidateMatch.text.length <= endMatch.text.length
    ) {
      break;
    }
    chain.push({ first: nextGroup.first, last: nextGroup.last });
  }

  return combineChain(term, chain);
}

export function createTerminalLinkProvider(
  term: Terminal,
  activate: (event: MouseEvent, text: string, kind: TermLinkKind) => void,
  onHover?: (event: MouseEvent) => void
): ILinkProvider {
  return {
    provideLinks(bufferLineNumber, callback) {
      const { text, lineNumbers, columns, widths } = buildLinkChain(term, bufferLineNumber);
      const matches = findTermLinks(text);
      if (matches.length === 0) {
        callback(undefined);
        return;
      }
      const links: ILink[] = matches.map((match) => {
        const startCodeUnit = match.start;
        const endCodeUnit = match.end - 1;
        const startColumn = columns[startCodeUnit] ?? 0;
        const endColumn = columns[endCodeUnit] ?? startColumn;
        const endWidth = widths[endCodeUnit] ?? 1;
        return {
          range: {
            start: { x: startColumn + 1, y: lineNumbers[startCodeUnit] ?? bufferLineNumber },
            end: { x: endColumn + endWidth, y: lineNumbers[endCodeUnit] ?? bufferLineNumber },
          },
          text: match.text,
          // Decorations are enabled by attachLinkCommandModifier only while ⌘
          // is held, so hover alone leaves the text untouched.
          decorations: { pointerCursor: false, underline: false },
          activate: (event) => activate(event, match.text, match.kind),
          hover: (event) => onHover?.(event),
        };
      });
      callback(links);
    },
  };
}

export interface LinkCommandModifier {
  /** Re-evaluate the hovered link when it appears under the pointer. */
  onHover(event: MouseEvent): void;
  dispose(): void;
}

/**
 * Terminal links become underlined and clickable only while ⌘ is held. xterm
 * turns decorations on as soon as the pointer enters a link and installs the
 * decoration accessors right after the hover callback, so re-apply the
 * modifier state as soon as it changes (before the next paint).
 */
export function attachLinkCommandModifier(term: Terminal): LinkCommandModifier {
  let held = false;

  const sync = () => {
    const link = (
      term as unknown as {
        _core?: { linkifier?: { currentLink?: { link: ILink } } };
      }
    )._core?.linkifier?.currentLink?.link;
    if (!link?.decorations) return;
    link.decorations.underline = held;
    link.decorations.pointerCursor = held;
  };

  const setHeld = (value: boolean) => {
    if (held === value) return;
    held = value;
    sync();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Meta' || event.metaKey) setHeld(true);
  };
  const onKeyUp = (event: KeyboardEvent) => {
    if (event.key === 'Meta' || !event.metaKey) setHeld(false);
  };
  const onBlur = () => setHeld(false);

  const onHover = (event: MouseEvent) => {
    held = event.metaKey;
    queueMicrotask(sync);
  };

  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onKeyUp, true);
  window.addEventListener('blur', onBlur);

  return {
    onHover,
    dispose: () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', onBlur);
    },
  };
}
