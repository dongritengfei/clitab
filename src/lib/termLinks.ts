import { invoke } from '@tauri-apps/api/core';
import type { IBufferLine, ILink, ILinkProvider, Terminal } from '@xterm/xterm';
import { getCore } from './termScroll';

export type TermLinkKind = 'url' | 'file';

export interface TermLinkMatch {
  /** Index into the line string (inclusive). */
  start: number;
  /** Index into the line string (exclusive). */
  end: number;
  text: string;
  kind: TermLinkKind;
}

/** Half-open span overlap, shared by every link and candidate filter. */
function overlaps(
  spans: ReadonlyArray<{ start: number; end: number }>,
  start: number,
  end: number
): boolean {
  return spans.some((span) => start < span.end && end > span.start);
}

const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/gi;
// A path starts at `/` or `~/` and runs until whitespace or a character that
// commonly terminates a path in shell output. `\ ` keeps shell-escaped spaces
// inside the match.
const PATH_RE = /(?:~\/|\/)(?:\\ |[^\s"'`<>|])+/g;

// A relative path candidate: a run of path-ish ASCII characters (plus
// shell-escaped spaces) that ends at prose punctuation, CJK text, quotes and
// brackets. A run is only a *candidate* — it becomes a link once the backend
// confirms it exists under the tab's working directory.
const REL_RUN_RE = /(?:\\ |[A-Za-z0-9@+\-_./])+/g;
// The last segment must read as a filename whose extension dot is not its
// first character: keeps `README.md` and `.eslintrc.json`, drops `.claude`,
// `.qoder`, `.git`, `node_modules/.bin`, `f2cba46`, `v0.10.0`, `shift+tab`
// and `and/or`.
const LAST_SEGMENT_RE = /^.+\.[A-Za-z][A-Za-z0-9]{0,7}$/;
const MAX_SEGMENTS = 8;
const MAX_CANDIDATES = 48;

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
  const urls: TermLinkMatch[] = [];

  for (const m of text.matchAll(URL_RE)) {
    const trimmed = trimTrailingPunctuation(m[0]);
    if (!trimmed) continue;
    const start = m.index ?? 0;
    const end = start + trimmed.length;
    const match: TermLinkMatch = { start, end, text: trimmed, kind: 'url' };
    matches.push(match);
    urls.push(match);
  }

  for (const m of text.matchAll(PATH_RE)) {
    const start = m.index ?? 0;
    if (!isPathBoundary(start > 0 ? text[start - 1] : undefined)) continue;
    const trimmed = trimTrailingPunctuation(m[0]);
    if (trimmed === '/' || trimmed === '~/') continue;
    const end = start + trimmed.length;
    if (overlaps(urls, start, end)) continue;
    matches.push({ start, end, text: trimmed, kind: 'file' });
  }

  return matches.sort((a, b) => a.start - b.start);
}

/** Offsets of the `/`-separated segments of `run`, empty ones dropped. A `/`
 * can never be escaped inside a run: `\` only enters through `\ `. */
function splitSegments(run: string): Array<[number, number]> {
  const segments: Array<[number, number]> = [];
  let start = 0;
  for (let i = 0; i <= run.length; i++) {
    if (i !== run.length && run[i] !== '/') continue;
    if (i > start) segments.push([start, i]);
    start = i + 1;
  }
  return segments;
}

/**
 * Every span of `text` that could be a relative path, including the
 * `/`-joined sub-ranges of a longer run: prose writes
 * `README.md/README.zh-CN.md`, and when that whole token is not a real path
 * each side may still be one. `taken` holds the spans already claimed by URLs
 * and absolute paths, which keep their unchecked behavior.
 */
function findRelativeCandidates(
  text: string,
  taken: ReadonlyArray<{ start: number; end: number }>
): TermLinkMatch[] {
  const candidates: TermLinkMatch[] = [];
  for (const match of text.matchAll(REL_RUN_RE)) {
    const runStart = match.index ?? 0;
    const run = match[0];
    if (run.startsWith('/')) continue;
    const segments = splitSegments(run);
    if (segments.length === 0 || segments.length > MAX_SEGMENTS) continue;
    for (let i = 0; i < segments.length; i++) {
      for (let j = i; j < segments.length; j++) {
        const from = segments[i]?.[0] ?? 0;
        const to = segments[j]?.[1] ?? run.length;
        const candidate = trimTrailingPunctuation(run.slice(from, to));
        const lastSegment = candidate.slice(candidate.lastIndexOf('/') + 1);
        if (!LAST_SEGMENT_RE.test(lastSegment)) continue;
        const start = runStart + from;
        const end = start + candidate.length;
        if (overlaps(taken, start, end)) continue;
        candidates.push({ start, end, text: candidate, kind: 'file' });
      }
    }
    if (candidates.length >= MAX_CANDIDATES) break;
  }
  return candidates.slice(0, MAX_CANDIDATES);
}

/**
 * The resolved candidates that do not overlap a longer one, so an existing
 * whole path wins over the segments inside it while a prose-joined token falls
 * back to its parts.
 */
function selectRelativeLinks(
  candidates: TermLinkMatch[],
  resolved: Map<string, string>
): TermLinkMatch[] {
  const hits = candidates.filter((candidate) => resolved.has(candidate.text));
  hits.sort((a, b) => b.end - b.start - (a.end - a.start) || a.start - b.start);
  const picked: TermLinkMatch[] = [];
  for (const candidate of hits) {
    if (overlaps(picked, candidate.start, candidate.end)) continue;
    picked.push(candidate);
  }
  return picked.sort((a, b) => a.start - b.start);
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

export interface TerminalLinkProvider extends ILinkProvider {
  dispose(): void;
}

export function createTerminalLinkProvider(
  term: Terminal,
  activate: (event: MouseEvent, text: string, kind: TermLinkKind) => void,
  onHover?: (event: MouseEvent) => void,
  resolveRelative?: (candidates: string[]) => Promise<Map<string, string>>
): TerminalLinkProvider {
  let disposed = false;

  const toLink = (
    match: TermLinkMatch,
    target: string,
    cells: CellText,
    bufferLineNumber: number
  ): ILink => {
    const startCodeUnit = match.start;
    const endCodeUnit = match.end - 1;
    const startColumn = cells.columns[startCodeUnit] ?? 0;
    const endColumn = cells.columns[endCodeUnit] ?? startColumn;
    const endWidth = cells.widths[endCodeUnit] ?? 1;
    return {
      range: {
        start: { x: startColumn + 1, y: cells.lineNumbers[startCodeUnit] ?? bufferLineNumber },
        end: { x: endColumn + endWidth, y: cells.lineNumbers[endCodeUnit] ?? bufferLineNumber },
      },
      text: match.text,
      // Decorations are enabled by attachLinkCommandModifier only while ⌘
      // is held, so hover alone leaves the text untouched.
      decorations: { pointerCursor: false, underline: false },
      activate: (event) => activate(event, target, match.kind),
      hover: (event) => onHover?.(event),
    };
  };

  return {
    provideLinks(bufferLineNumber, callback) {
      const cells = buildLinkChain(term, bufferLineNumber);
      const base = findTermLinks(cells.text);
      const relative = resolveRelative ? findRelativeCandidates(cells.text, base) : [];

      const emit = (resolved: Map<string, string>) => {
        if (disposed) return;
        const entries: Array<{ match: TermLinkMatch; target: string }> = base.map((match) => ({
          match,
          target: match.text,
        }));
        for (const candidate of selectRelativeLinks(relative, resolved)) {
          const target = resolved.get(candidate.text);
          if (target) entries.push({ match: candidate, target });
        }
        entries.sort((a, b) => a.match.start - b.match.start);
        callback(
          entries.length === 0
            ? undefined
            : entries.map(({ match, target }) => toLink(match, target, cells, bufferLineNumber))
        );
      };

      if (!resolveRelative || relative.length === 0) {
        emit(new Map());
        return;
      }
      const unique = [...new Set(relative.map((candidate) => candidate.text))];
      void resolveRelative(unique).then(emit, () => emit(new Map()));
    },
    dispose() {
      disposed = true;
    },
  };
}

const RESOLVE_TTL_MS = 1000;
const RESOLVE_CACHE_LIMIT = 256;

export interface RelativeLinkResolver {
  resolve(candidates: string[]): Promise<Map<string, string>>;
  dispose(): void;
}

/**
 * Ask the backend which candidates exist under the tab's live working
 * directory. Results are cached per candidate for a second and only the
 * missing or stale ones are sent: hovering re-asks the provider on every line
 * change, while a `cd` must still be picked up promptly.
 */
export function createRelativeLinkResolver(tabId: string): RelativeLinkResolver {
  const cache = new Map<string, { path: string | null; at: number }>();
  let cwd: string | null = null;

  const remember = (candidate: string, path: string | null) => {
    cache.set(candidate, { path, at: Date.now() });
    if (cache.size > RESOLVE_CACHE_LIMIT) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  };

  const resolve = async (candidates: string[]): Promise<Map<string, string>> => {
    const now = Date.now();
    const hits = new Map<string, string>();
    const missing: string[] = [];
    for (const candidate of candidates) {
      const entry = cache.get(candidate);
      if (entry && now - entry.at < RESOLVE_TTL_MS) {
        if (entry.path) hits.set(candidate, entry.path);
      } else {
        missing.push(candidate);
      }
    }
    if (missing.length === 0) return hits;

    const response = await invoke<{ cwd: string; resolved: Record<string, string> }>(
      'resolve_terminal_links',
      { tabId, candidates: missing }
    );
    if (response.cwd !== cwd) {
      cache.clear();
      cwd = response.cwd;
      // Anything read from the cache was resolved against the old directory.
      if (missing.length < candidates.length) return resolve(candidates);
    }
    for (const candidate of missing) {
      const path = response.resolved[candidate] ?? null;
      remember(candidate, path);
      if (path) hits.set(candidate, path);
    }
    return hits;
  };

  return {
    resolve,
    dispose() {
      cache.clear();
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
    const link = getCore(term)?.linkifier?.currentLink?.link;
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
