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
  const core = (
    term as unknown as {
      _core?: {
        scrollLines?: (amount: number, suppressScrollEvent?: boolean, buffer?: number) => void;
      };
    }
  )._core;
  if (!core?.scrollLines) return false;
  core.scrollLines(amount, false, 1);
  return true;
}

/** Jump to the tail and resume following, immediately (see scrollBuffer). */
export function scrollToBottomNow(term: XTerm): void {
  markProgrammatic(term);
  const buffer = term.buffer.active;
  const amount = buffer.baseY - buffer.viewportY;
  if (!scrollBuffer(term, amount)) term.scrollToBottom();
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
  if (!scrollBuffer(term, amount)) term.scrollLines(amount);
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
  const buffer = term.buffer.active;
  const target = Math.max(0, Math.min(line, buffer.baseY));
  const core = (
    term as unknown as {
      _core?: { _bufferService?: { isUserScrolling?: boolean } };
    }
  )._core;
  if (core?._bufferService) {
    core._bufferService.isUserScrolling = detached || target < buffer.baseY;
  }
  if (!scrollBuffer(term, target - buffer.viewportY)) term.scrollToLine(target);
}
