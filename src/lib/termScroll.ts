import type { Terminal as XTerm } from '@xterm/xterm';

const programmaticUntil = new WeakMap<XTerm, number>();
const PROGRAMMATIC_WINDOW_MS = 120;

function markProgrammatic(term: XTerm): void {
  programmaticUntil.set(term, performance.now() + PROGRAMMATIC_WINDOW_MS);
}

/** True briefly after an explicit jump (top/bottom/line) so the follow logic
    does not mistake a lagging DOM scroll event for user input. */
export function isProgrammaticScroll(term: XTerm): boolean {
  return (programmaticUntil.get(term) ?? 0) > performance.now();
}

type CoreInternals = {
  scrollLines?: (amount: number, suppressScrollEvent?: boolean, buffer?: number) => void;
  _bufferService?: { isUserScrolling?: boolean };
  _renderService?: {
    dimensions?: {
      css?: { canvas?: { height?: number } };
      device?: { cell?: { height?: number } };
    };
  };
};

function getCore(term: XTerm): CoreInternals | undefined {
  return (term as unknown as { _core?: CoreInternals })._core;
}

/**
 * Viewport top row that puts the last used screen row against the viewport's
 * bottom edge. Xterm's normal buffer always ends with the full active screen:
 * a TUI that shrinks its frame (an ink menu closing, a clear without
 * scrollback wipe) leaves blank rows below its last line, and xterm's own
 * bottom (`baseY`) scrolls those rows into view. When enough scrollback exists
 * above the screen to fill them, the real bottom stops at the last used row —
 * the cursor row or the last non-blank row, whichever is lower — so the
 * content sits flush with the bottom. With less than one full screen of
 * content the viewport stays at 0 and the blank rows are unavoidable.
 */
export function contentBottomY(term: XTerm): number {
  const buffer = term.buffer.active;
  if (buffer.type === 'alternate') return buffer.baseY;
  const rows = term.rows;
  if (rows < 1) return buffer.baseY;
  const cursorAbs = Math.min(buffer.length - 1, buffer.baseY + buffer.cursorY);
  let lastUsed = cursorAbs;
  for (let y = buffer.length - 1; y >= buffer.baseY; y--) {
    const line = buffer.getLine(y);
    const text = line ? line.translateToString(true) : '';
    if (text.trim() !== '') {
      lastUsed = Math.max(lastUsed, y);
      break;
    }
  }
  return Math.max(0, Math.min(buffer.baseY, lastUsed - rows + 1));
}

/** Whether the viewport is at the real content bottom (see contentBottomY). */
export function isAtBottom(term: XTerm): boolean {
  const buffer = term.buffer.active;
  if (buffer.type === 'alternate') return buffer.viewportY >= buffer.baseY;
  return buffer.viewportY >= contentBottomY(term);
}

/**
 * Scroll the terminal's buffer synchronously by `amount` lines.
 *
 * Public scrollLines()/scrollToBottom() only move the DOM viewport and wait
 * for the browser's scroll event to reach the buffer. While output streams,
 * the buffer can advance in between, so a "jump to bottom" lands a line or
 * more short and stays detached. Passing the buffer-only flag through
 * xterm's internal terminal runs the same BufferService scroll its own
 * viewport handler uses, updating ydisp (and isUserScrolling) in this tick;
 * viewport.syncScrollArea() follows via the terminal's onScroll listener.
 */
function scrollBuffer(term: XTerm, amount: number): boolean {
  const core = getCore(term);
  if (!core?.scrollLines) return false;
  core.scrollLines(amount, false, 1);
  return true;
}

function setViewportY(term: XTerm, target: number, follow: boolean): void {
  const buffer = term.buffer.active;
  const amount = target - buffer.viewportY;
  if (amount !== 0 && !scrollBuffer(term, amount)) term.scrollToLine(target);
  const service = getCore(term)?._bufferService;
  if (service) service.isUserScrolling = !follow;
}

const scrollHeightCache = new WeakMap<XTerm, string>();

/**
 * The scrollbar's range must end at the real content bottom too, otherwise
 * dragging it to the end lands in the hidden blank tail and snaps back up.
 * xterm owns the inline height, so when a blank tail is trimmed we override
 * it through a CSS variable (see App.css) with the height xterm itself would
 * compute for a shorter buffer. The formula mirrors Viewport._innerRefresh.
 */
function syncContentScrollHeight(term: XTerm, target: number): void {
  const element = term.element;
  if (!element) return;
  const viewportEl = element.querySelector('.xterm-viewport') as HTMLElement | null;
  if (!viewportEl) return;
  const rows = term.rows;
  const dims = getCore(term)?._renderService?.dimensions;
  const rowHeight = dims?.device?.cell?.height
    ? dims.device.cell.height / window.devicePixelRatio
    : 0;
  const canvasHeight = dims?.css?.canvas?.height ?? 0;
  let height: number;
  if (rowHeight > 0 && canvasHeight > 0) {
    height = Math.round(rowHeight * (target + rows)) + (viewportEl.offsetHeight - canvasHeight);
  } else {
    const screen = element.querySelector('.xterm-screen') as HTMLElement | null;
    if (!screen) return;
    const rect = screen.getBoundingClientRect();
    if (rect.height <= 0) return;
    height =
      Math.round((rect.height / rows) * (target + rows)) +
      Math.max(0, viewportEl.offsetHeight - rect.height);
  }
  const key = `${target}:${rows}:${viewportEl.offsetHeight}:${Math.round(height)}`;
  if (scrollHeightCache.get(term) === key) return;
  scrollHeightCache.set(term, key);
  element.classList.add('clitab-content-bottom');
  element.style.setProperty('--clitab-scroll-height', `${height}px`);
}

/** Recompute the scrollbar range after a resolved content/geometry change. */
export function syncContentBottomHeight(term: XTerm): void {
  syncContentScrollHeight(term, contentBottomY(term));
}

/**
 * Put the viewport at the real content bottom after a parsed write or layout
 * change. A following viewport tracks the new bottom in both directions;
 * a detached viewport is left where the user is reading, unless its position
 * ended up inside the hidden blank tail.
 */
export function syncContentBottom(term: XTerm): void {
  const buffer = term.buffer.active;
  const target = contentBottomY(term);
  syncContentScrollHeight(term, target);
  if (buffer.type === 'alternate') return;
  const service = getCore(term)?._bufferService;
  const following = !service?.isUserScrolling;
  if (following) {
    if (buffer.viewportY !== target) setViewportY(term, target, true);
  } else if (buffer.viewportY > target) {
    setViewportY(term, target, true);
  }
}

/** Re-attach follow if the viewport reached the real bottom; also snaps out
    of the hidden blank tail. Leaves a detached viewport untouched. */
export function reattachContentBottom(term: XTerm): void {
  const buffer = term.buffer.active;
  if (buffer.type === 'alternate') return;
  const target = contentBottomY(term);
  if (buffer.viewportY < target) return;
  setViewportY(term, target, true);
}

/** Jump to the tail and resume following, immediately (see scrollBuffer). */
export function scrollToBottomNow(term: XTerm): void {
  markProgrammatic(term);
  const target = contentBottomY(term);
  syncContentScrollHeight(term, target);
  setViewportY(term, target, true);
}

/** Jump to the top of the scrollback, immediately (see scrollBuffer). */
export function scrollToTopNow(term: XTerm): void {
  markProgrammatic(term);
  const buffer = term.buffer.active;
  if (!scrollBuffer(term, -buffer.viewportY)) term.scrollToTop();
}

/** Move the viewport by `amount` lines, immediately (see scrollBuffer). */
export function scrollLinesNow(term: XTerm, amount: number): void {
  markProgrammatic(term);
  const buffer = term.buffer.active;
  const maxY = contentBottomY(term);
  syncContentScrollHeight(term, maxY);
  const target = Math.max(0, Math.min(buffer.viewportY + amount, maxY));
  setViewportY(term, target, target >= maxY);
}

/**
 * Park the viewport on an absolute buffer row, immediately.
 *
 * Restoring a detached position after a repaint needs isUserScrolling set
 * explicitly: scrolling down towards (but not reaching) the tail leaves it
 * false, and the next streamed line then snaps the viewport back to bottom.
 */
export function scrollToLineNow(
  term: XTerm,
  line: number,
  detached = false
): void {
  markProgrammatic(term);
  const maxY = contentBottomY(term);
  syncContentScrollHeight(term, maxY);
  const target = Math.max(0, Math.min(line, maxY));
  setViewportY(term, target, !(detached || target < maxY));
}
