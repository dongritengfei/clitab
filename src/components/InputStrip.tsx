import React, { useEffect, useRef, useState } from 'react';
import { Terminal as XTerm } from '@xterm/xterm';
import { SerializeAddon } from '@xterm/addon-serialize';
import {
  attachImeRecovery,
  attachKeyEncoding,
  attachTerminalPaste,
  attachTrackpadFilter,
  TERM_FONT_FAMILY,
  TERM_THEME,
  type SendBytes,
} from '../lib/termInput';
import { scrollToBottomNow, scrollToTopNow } from '../lib/termScroll';
import { clamp } from '../lib/num';

/**
 * Imperative bridge to the parent (Terminal.tsx). The mirror only exists
 * while the strip is mounted; the parent feeds live PTY chunks through
 * `feed` and follows the primary's grid through `resize`.
 */
export interface InputStripHandle {
  /** Queue a live PTY chunk; buffered internally until the snapshot lands. */
  feed(chunk: Uint8Array): void;
  /** Move the caret into the mirror (strip click, ⌘⇧B). */
  focus(): void;
  /** Track the primary's cols/rows so the mirror stays line-for-line equal. */
  resize(cols: number, rows: number): void;
  /** Re-run the height scan; the parent pokes this at its re-evaluation
   * points (scroll etc.), where the viewport may have crossed the
   * scroll-bottom boundary that switches the height mode. */
  remeasure(): void;
}

interface InputStripProps {
  /** The terminal whose screen bottom this strip mirrors and feeds. */
  primary: XTerm;
  fontSize: number;
  /** Byte path into the PTY — the same one the primary's onData uses. */
  send: SendBytes;
  /** Mirror lifecycle handshake, called synchronously at mount (handle) and
   * in teardown (null). Chunks the parent buffered *before* the handshake are
   * dropped, not fed: they were written to the primary before this
   * component's snapshot fence, so the snapshot already contains them.
   * Chunks arriving after it go through `feed`, which buffers internally
   * until the snapshot lands. */
  onReady: (handle: InputStripHandle | null) => void;
  /** The mirror gained/lost keyboard focus. The parent pins the strip
   * visible while it is focused, even at the bottom of the scrollback. */
  onPinnedChange: (pinned: boolean) => void;
  /** Rendered strip height in px, for overlays positioned above it. */
  onHeightChange?: (height: number) => void;
  /** Paste failures surface through the terminal's error banner. */
  onError?: (message: string) => void;
}

/* Automatic height: the strip shows the live input region — the contiguous
   non-blank block around the mirror's cursor — and nothing else, so it grows
   with a multi-line prompt or a "/"-completion menu and shrinks back to the
   single input line at rest. Two scan rules make that work across both agent
   TUIs and plain shells:
   - downward from the cursor, blank runs of up to SCAN_DOWN_GAP rows are
     stepped over (ink chrome can have a blank row between box and hints);
   - upward, the scan runs only when chrome was found below the cursor, and
     stops at the first blank: an agent input box always has border/hint rows
     under the caret, while a bare shell prompt sits flush against the output
     above it — scanning up there would swallow the output tail. Upward
     coverage is what picks up the box's top border; a "/" completion menu
     renders *below* the box, flush with it (probe-verified), and rides the
     downward scan.
   What the strip does with the block's extent depends on the primary's
   viewport (both probe-verified):
   - scrolled up (the strip's reason to exist) it shows exactly rows
     top..bottom, shifting the mirror down inside the clip to crop the blank
     tail: ink erases a filtered/closed "/" menu *in place* and leaves the
     block stranded over blank rows — it does not reflow down — so without
     the crop the strip would stay at menu height, mostly blank, long after
     the menu is gone;
   - at the scroll bottom (⌘⇧B-pinned) the crop is off: the strip extends
     to the screen's last row and pixel-matches the view underneath (a crop
     there would shift the block down and double its top row at the seam).
   The raw extent is not applied directly: while output streams it breathes
   by a row as text scrolls past the block's top boundary, and a repaint split
   across PTY chunks can blank the chrome for one measurement. Live bytes are
   coalesced into one mirror write per frame and the extent is stabilized
   before it reaches the DOM (see considerGeometry), so the strip's height
   holds steady instead of flickering. */
const SCAN_DOWN_GAP = 1;
/** Minimum interval between geometry measurements. A trailing throttle (not a
    reset-on-every-write debounce): while output streams continuously the strip
    still re-measures every interval instead of starving until output stops. */
const SCAN_MIN_INTERVAL_MS = 30;
/** Bytes arriving within this window mean the producer is still painting. */
const STREAM_QUIET_MS = 120;
/** While idle, a changed geometry must persist this long before it is applied:
    a repaint split across PTY chunks can momentarily blank the box's chrome,
    and applying that transient would blink the strip. */
const CHANGE_CONFIRM_MS = 90;
/** While streaming, a growth must appear on this many consecutive measurements
    before it is applied (a half-applied frame can also invent extra rows). */
const GROW_CONFIRM_SCANS = 2;
/** A move of the block's *bottom* (a "/" menu opening/closing, chrome changing)
    is a real layout change, not scrolling noise: apply it once it survives this
    many consecutive measurements, which outlasts a half-applied repaint. */
const BOTTOM_CONFIRM_SCANS = 3;
/** Live chunks are coalesced into one mirror write per frame; this caps the
    latency when frames are throttled (occluded window) or arrive in a burst. */
const WRITE_FLUSH_MAX_MS = 60;
const WRITE_FLUSH_MAX_BYTES = 256 * 1024;
const textEncoder = new TextEncoder();
/** Row ceiling, further bounded to 70% of the grid: a strip taller than that
    would cover the very history the user scrolled up to read. Sized against
    the real thing (PTY probe, Claude Code 2.1.308): a "/" box+menu block is
    ~23 rows on a 40-row grid, and every block is blank-delimited above and
    below, so the scan finds the true extent — the cap is only a fuse. */
const MAX_CONTENT_ROWS = 30;
/** DEC synchronized-output framing (ink-style TUIs bracket each repaint with
    ESC[?2026h … ESC[?2026l). PTY reads split a frame across chunks; writing
    or scanning half a frame makes the mirrored input box jump/blink, so the
    mirror buffers a frame and parses it in one piece. The timeout/size caps
    are only a fuse for producers that open a frame and never close it. */
const SYNC_OUTPUT_PREFIX = [0x1b, 0x5b, 0x3f, 0x32, 0x30, 0x32, 0x36]; // ESC[?2026
const SYNC_OUTPUT_OPEN = 0x68; // 'h'
const SYNC_OUTPUT_CLOSE = 0x6c; // 'l'
const SYNC_FRAME_TIMEOUT_MS = 200;
const SYNC_FRAME_MAX_BYTES = 256 * 1024;

/** The strip's height in grid rows plus the mirror's downward shift inside
 * the clipped host (0 = rows sit exactly over the primary's). */
interface StripGeometry {
  rows: number;
  shiftCells: number;
}

/**
 * Geometry from the mirror's parsed buffer (scan rules above). With
 * `cropTail` (viewport scrolled up) the strip shows exactly the block
 * top..bottom — cap-truncated from the top, the block's last row staying
 * anchored at the strip's bottom edge — and `shiftCells` moves the mirror
 * down so the cropped blank tail falls out of the clip. Without it the count
 * extends to the bottom of the screen (pixel-matched overlay). It is valid
 * to read `cursorY` as an absolute row because the mirror has scrollback 0
 * (baseY is always 0).
 */
function stripGeometry(mirror: XTerm, cropTail: boolean): StripGeometry {
  const buffer = mirror.buffer.active;
  const gridRows = mirror.rows;
  const cap = Math.max(1, Math.min(MAX_CONTENT_ROWS, Math.ceil(gridRows * 0.7)));
  const cy = clamp(buffer.cursorY, 0, gridRows - 1);
  const isBlank = (y: number): boolean => {
    const line = buffer.getLine(y);
    return !line || line.translateToString(true).trim() === '';
  };
  let bottom = cy;
  let blanks = 0;
  for (let y = cy + 1; y < gridRows; y++) {
    if (isBlank(y)) {
      blanks += 1;
      if (blanks > SCAN_DOWN_GAP) break;
    } else {
      blanks = 0;
      bottom = y;
    }
  }
  let top = cy;
  if (bottom > cy) {
    // Stop early once the cap is reached; rows above it can never show.
    const topLimit = Math.max(0, gridRows - cap);
    for (let y = cy - 1; y >= topLimit; y--) {
      if (isBlank(y)) break;
      top = y;
    }
  }
  if (cropTail) {
    return {
      rows: clamp(bottom - top + 1, 1, cap),
      shiftCells: gridRows - 1 - bottom,
    };
  }
  return { rows: clamp(gridRows - top, 1, cap), shiftCells: 0 };
}

/**
 * The pinned input strip: a pixel-exact live mirror of the terminal's bottom
 * rows, so the agent's input line (and its Tab-completion dropdown, caret,
 * ink chrome) stays reachable while the main view is scrolled up reading
 * history. It is a second xterm instance with the primary's exact grid, fed
 * the same byte stream, anchored inside a clipped host — bottom-flush where
 * it pixel-matches the screen (at the scroll bottom), shifted to crop a
 * stranded blank tail where it doesn't (scrolled up; see the scan rules) —
 * no parsing or text extraction anywhere; whatever the TUI draws is what
 * shows. Its height is content-driven (`stripGeometry`), quantized to the
 * primary's row grid so the clip edge never cuts a text row in half.
 *
 * Interaction is native: the mirror is a full xterm, so focus, selection,
 * IME and key encodings work exactly as in the main terminal, and its
 * onData goes straight to the PTY. It never drives the PTY size (the primary
 * owns fit/resize) and never scrolls (scrollback: 0 — a pure screen view).
 */
export const InputStrip: React.FC<InputStripProps> = ({
  primary,
  fontSize,
  send,
  onReady,
  onPinnedChange,
  onHeightChange,
  onError,
}) => {
  const hostRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const mirrorRef = useRef<XTerm | null>(null);
  // Chunks fed before the snapshot landed; flushed into the mirror after it.
  const pending = useRef<Uint8Array[]>([]);
  const snapshotLanded = useRef(false);
  // This component mounts once per strip appearance; props are read through a
  // ref so the creation effect never re-runs (same pattern as Terminal.tsx).
  const props = useRef({ fontSize, send, onReady, onPinnedChange, onHeightChange, onError });
  props.current = { fontSize, send, onReady, onPinnedChange, onHeightChange, onError };

  // Rendered height in px: content rows quantized to the row grid (see the
  // lifecycle effect's measure). 0 until the first measurement right after
  // mount — one frame of zero-height beats a wrong-size flash.
  const [height, setHeight] = useState(0);
  // Latest measure, for callers outside the lifecycle effect (font zoom).
  const measureRef = useRef<() => void>(() => {});

  // Mirror lifecycle: one creation per primary instance, torn down on unmount
  // (the parent unmounts the strip when it hides). StrictMode-safe: the
  // fence callback checks `disposed`, and cleanup disposes both mirror and
  // addon, so the double invoke leaves exactly one live mirror.
  useEffect(() => {
    const host = hostRef.current;
    const inner = innerRef.current;
    if (!host || !inner) return;

    let disposed = false;
    let opened = false;
    // A ⌘⇧B focus request that beat the snapshot (the mirror can only take
    // the caret once it is open); honored at the end of the fence callback.
    let focusRequested = false;
    let scanTimer: number | undefined;
    let lastScanAt = -Infinity;
    let confirmTimer: number | undefined;
    // Geometry stability (see considerGeometry): the applied block, the
    // candidate awaiting confirmation, and when/how often it was seen.
    let appliedGeo: StripGeometry | null = null;
    let candidate: StripGeometry | null = null;
    let candidateSince = 0;
    let candidateScans = 0;
    let geoInitialized = false;
    // A resize is user-driven, not streaming noise: apply its geometry at once.
    let bypassNext = false;
    let lastCrop = false;
    let lastFeedAt = -Infinity;
    // Coalesced mirror writes: one parse/render per frame, not per chunk.
    let writeParts: Uint8Array[] = [];
    let writeBytes = 0;
    let writeRaf: number | undefined;
    let writeTimer: number | undefined;
    // Last DOM values written, so an unchanged measurement costs no layout.
    let lastBottomPx = NaN;
    let lastLeftPx = NaN;
    let lastHeightPx = -1;
    // Synchronized-output frame state: syncOpen while bytes after an opening
    // marker are held; syncTail keeps a marker split across chunks matchable.
    let syncOpen = false;
    let syncTail = new Uint8Array(0);
    let syncFrame: Uint8Array[] = [];
    let syncFrameBytes = 0;
    let syncFrameTimer: number | undefined;
    const detachers: (() => void)[] = [];
    snapshotLanded.current = false;
    pending.current = [];

    const mirror = new XTerm({
      cursorBlink: true,
      fontSize: props.current.fontSize,
      // Shared with the primary (lib/termInput.ts) — identical cell metrics
      // are what make the overlay pixel-align with the screen underneath.
      fontFamily: TERM_FONT_FAMILY,
      // Pure screen view: the primary owns the scrollback.
      scrollback: 0,
      theme: TERM_THEME,
    });
    mirrorRef.current = mirror;
    // Grid parity with the primary from the start; the snapshot is serialized
    // against exactly this geometry. The mirror never drives the PTY size.
    mirror.resize(primary.cols, primary.rows);

    const sameGeo = (a: StripGeometry, b: StripGeometry) =>
      a.rows === b.rows && a.shiftCells === b.shiftCells;

    const scheduleConfirm = (delay: number) => {
      if (confirmTimer !== undefined) return;
      confirmTimer = window.setTimeout(() => {
        confirmTimer = undefined;
        measure();
      }, delay);
    };

    /**
     * Whether a freshly scanned block may replace the applied one.
     *
     * While the agent streams, the block's top boundary rides the scrolling
     * output: the row just above the input box alternates between blank and
     * text as lines push past it, so the raw extent breathes by a row every
     * few chunks. Applying that breathes the strip's height with it — the
     * flicker. So while bytes are arriving a rows-only shrink waits for a
     * pause; growths and moves of the block's bottom (real layout — a menu
     * opening or closing) apply once confirmed across consecutive scans.
     * When idle, any change must persist CHANGE_CONFIRM_MS, because
     * a repaint split across PTY chunks can blank the box's chrome for a
     * single measurement.
     */
    const considerGeometry = (next: StripGeometry, now: number): boolean => {
      if (!appliedGeo) {
        appliedGeo = next;
        return true;
      }
      if (sameGeo(next, appliedGeo)) {
        candidate = null;
        return false;
      }
      if (now - lastFeedAt < STREAM_QUIET_MS) {
        // shiftCells encodes the block's bottom row: a change there is real
        // layout (menu open/close, chrome), while a rows-only change is the
        // top boundary riding the scrolling output.
        const bottomMoved = next.shiftCells !== appliedGeo.shiftCells;
        const allowed = bottomMoved || next.rows > appliedGeo.rows;
        const needed = bottomMoved ? BOTTOM_CONFIRM_SCANS : GROW_CONFIRM_SCANS;
        if (allowed) {
          if (candidate && sameGeo(next, candidate)) {
            candidateScans += 1;
            if (candidateScans >= needed) {
              appliedGeo = next;
              candidate = null;
              return true;
            }
          } else {
            candidate = next;
            candidateScans = 1;
          }
        } else {
          candidate = null;
        }
        // Re-measure once the stream has had time to pause, so a held change
        // still lands when no further bytes arrive.
        scheduleConfirm(STREAM_QUIET_MS);
        return false;
      }
      if (candidate && sameGeo(next, candidate)) {
        if (now - candidateSince >= CHANGE_CONFIRM_MS) {
          appliedGeo = next;
          candidate = null;
          return true;
        }
      } else {
        candidate = next;
        candidateSince = now;
      }
      scheduleConfirm(Math.max(1, CHANGE_CONFIRM_MS - (now - candidateSince)));
      return false;
    };

    // Row-grid geometry, measured from the DOM on every pass: `offset` is the
    // gap between the strip's bottom edge (= the wrapper's) and the primary's
    // screen bottom — fit() leaves slack there when the container height is
    // not a multiple of the row height — and cellH is one rendered row. The
    // mirror is anchored `offset` px up so its rows sit exactly over the
    // primary's, and the host height is quantized to whole rows (+1 px for
    // the border-top; global box-sizing is border-box) so the clip edge
    // lands on a row boundary instead of slicing a text row in half.
    const measure = () => {
      if (disposed) return;
      const screen = primary.element?.querySelector('.xterm-screen') as HTMLElement | null;
      if (!screen || primary.rows < 1) return;
      const hostRect = host.getBoundingClientRect();
      const screenRect = screen.getBoundingClientRect();
      const cellH = screenRect.height / primary.rows;
      if (!Number.isFinite(cellH) || cellH <= 0) return;
      const offset = Math.max(0, hostRect.bottom - screenRect.bottom);
      const left = Math.max(0, screenRect.left - hostRect.left);
      // Before the snapshot lands the mirror buffer is empty; sizing to it
      // would flash a cap-height strip. One row until the fence callback.
      // Scroll-bottom state is read from the *primary's* viewport (the same
      // expression as the parent's awayFromBottom): the mirror never scrolls.
      const primaryBuf = primary.buffer.active;
      const crop = !(primaryBuf.viewportY + primary.rows >= primaryBuf.length);
      const geo = snapshotLanded.current
        ? stripGeometry(mirror, crop)
        : { rows: 1, shiftCells: 0 };
      const now = performance.now();
      // Crossing the scroll-bottom boundary switches the height mode (crop
      // on/off) and the first real scan establishes the block: both apply at
      // once — they are not streaming noise.
      const bypass = bypassNext || crop !== lastCrop || !geoInitialized;
      bypassNext = false;
      lastCrop = crop;
      if (snapshotLanded.current) geoInitialized = true;
      if (bypass || considerGeometry(geo, now)) {
        appliedGeo = geo;
        candidate = null;
      }
      const applied = appliedGeo ?? geo;
      // A positive shiftCells slides the mirror below the host's bottom edge,
      // cropping the blank tail out of the clip; 0 keeps its rows exactly
      // over the primary's (pixel-matched overlay).
      const bottomPx = offset - applied.shiftCells * cellH;
      if (bottomPx !== lastBottomPx) {
        lastBottomPx = bottomPx;
        inner.style.bottom = `${bottomPx}px`;
      }
      if (left !== lastLeftPx) {
        lastLeftPx = left;
        inner.style.left = `${left}px`;
      }
      const nextHeight = offset + 1 + applied.rows * cellH;
      if (nextHeight !== lastHeightPx) {
        lastHeightPx = nextHeight;
        setHeight(nextHeight);
        props.current.onHeightChange?.(nextHeight);
      }
    };
    measureRef.current = measure;
    const scheduleMeasure = () => {
      if (scanTimer !== undefined) return;
      const wait = Math.max(0, SCAN_MIN_INTERVAL_MS - (performance.now() - lastScanAt));
      scanTimer = window.setTimeout(() => {
        scanTimer = undefined;
        lastScanAt = performance.now();
        measure();
      }, wait);
    };

    const clearSyncFrameTimer = () => {
      if (syncFrameTimer !== undefined) {
        window.clearTimeout(syncFrameTimer);
        syncFrameTimer = undefined;
      }
    };
    const flushWrites = () => {
      if (writeRaf !== undefined) {
        cancelAnimationFrame(writeRaf);
        writeRaf = undefined;
      }
      if (writeTimer !== undefined) {
        window.clearTimeout(writeTimer);
        writeTimer = undefined;
      }
      if (writeParts.length === 0) return;
      const parts = writeParts;
      writeParts = [];
      writeBytes = 0;
      let total = 0;
      for (const part of parts) total += part.byteLength;
      const data = new Uint8Array(total);
      let offset = 0;
      for (const part of parts) {
        data.set(part, offset);
        offset += part.byteLength;
      }
      // Measure from the parsed callback: the buffer then holds everything
      // that arrived this frame, never a half-applied repaint.
      mirror.write(data, () => {
        if (!disposed) scheduleMeasure();
      });
    };
    /** Queue bytes for the mirror; they are parsed as one write per frame. */
    const queueMirrorWrite = (data: Uint8Array) => {
      if (data.byteLength === 0) return;
      writeParts.push(data);
      writeBytes += data.byteLength;
      if (writeBytes >= WRITE_FLUSH_MAX_BYTES) {
        flushWrites();
        return;
      }
      if (writeRaf !== undefined) return;
      writeRaf = requestAnimationFrame(() => {
        writeRaf = undefined;
        flushWrites();
      });
      // rAF is throttled in occluded/background windows; the timer keeps the
      // mirror live there and bounds latency during a burst.
      writeTimer = window.setTimeout(() => {
        writeTimer = undefined;
        flushWrites();
      }, WRITE_FLUSH_MAX_MS);
    };
    const flushSyncFrame = () => {
      clearSyncFrameTimer();
      if (syncFrame.length === 0) return;
      const chunks = syncFrame;
      syncFrame = [];
      syncFrameBytes = 0;
      let total = 0;
      for (const part of chunks) total += part.byteLength;
      const data = new Uint8Array(total);
      let offset = 0;
      for (const part of chunks) {
        data.set(part, offset);
        offset += part.byteLength;
      }
      queueMirrorWrite(data);
    };
    const flushStalledSyncFrame = () => {
      syncFrameTimer = undefined;
      if (syncFrame.length === 0) return;
      // The closing marker never arrived (or the frame is oversized): treat
      // the held bytes as complete and stop blocking later chunks on it.
      syncOpen = false;
      flushSyncFrame();
    };
    const appendToSyncFrame = (part: Uint8Array) => {
      if (part.byteLength === 0) return;
      syncFrame.push(part);
      syncFrameBytes += part.byteLength;
      if (syncFrameBytes >= SYNC_FRAME_MAX_BYTES) {
        syncOpen = false;
        flushSyncFrame();
      } else if (syncFrameTimer === undefined) {
        syncFrameTimer = window.setTimeout(flushStalledSyncFrame, SYNC_FRAME_TIMEOUT_MS);
      }
    };
    // Every live byte enters the mirror here. A synchronized frame is held
    // from its opening marker to its closing one and flushed as one write, so
    // the mirror only ever parses — and is scanned — on whole frames, never a
    // half-applied repaint. Each frame flushes as soon as its closing marker's
    // last byte arrives, even when one chunk carries several frames.
    const writeToMirror = (chunk: Uint8Array) => {
      if (chunk.byteLength === 0) return;
      lastFeedAt = performance.now();
      const tailLen = syncTail.length;
      const total = new Uint8Array(tailLen + chunk.length);
      total.set(syncTail);
      total.set(chunk, tailLen);
      let pos = 0;
      for (let i = 0; i + 8 <= total.length; i++) {
        if (total[i] !== 0x1b || total[i + 1] !== 0x5b || total[i + 2] !== 0x3f) continue;
        let match = true;
        for (let j = 3; j < 7; j++) {
          if (total[i + j] !== SYNC_OUTPUT_PREFIX[j]) {
            match = false;
            break;
          }
        }
        if (!match) continue;
        const final = total[i + 7];
        i += 7;
        if (final !== SYNC_OUTPUT_OPEN && final !== SYNC_OUTPUT_CLOSE) continue;
        const endInChunk = i - tailLen;
        if (endInChunk < 0) continue;
        if (final === SYNC_OUTPUT_OPEN) {
          if (syncOpen) {
            appendToSyncFrame(chunk.subarray(pos, endInChunk + 1));
          } else {
            queueMirrorWrite(chunk.subarray(pos, endInChunk + 1));
            syncOpen = true;
          }
        } else if (syncOpen) {
          appendToSyncFrame(chunk.subarray(pos, endInChunk + 1));
          syncOpen = false;
          flushSyncFrame();
        } else {
          queueMirrorWrite(chunk.subarray(pos, endInChunk + 1));
        }
        pos = endInChunk + 1;
      }
      const rest = chunk.subarray(pos);
      if (rest.byteLength > 0) {
        if (syncOpen) appendToSyncFrame(rest);
        else queueMirrorWrite(rest);
      }
      const keep = Math.min(7, total.length);
      syncTail = total.slice(total.length - keep);
    };

    const serialize = new SerializeAddon();
    primary.loadAddon(serialize);

    // Focus in/out of the mirror pins/unpins the strip's visibility.
    const onFocusIn = () => props.current.onPinnedChange(true);
    const onFocusOut = () => props.current.onPinnedChange(false);
    host.addEventListener('focusin', onFocusIn);
    host.addEventListener('focusout', onFocusOut);

    // Wheel over the strip keeps scrolling the primary's history: re-dispatch
    // onto the primary's viewport so xterm's own wheel math (deltaMode,
    // multiplier) applies and the primary's onScroll drives re-evaluation.
    // The capture phase + stopPropagation are the point: left to bubble up
    // from the mirror's DOM, the event would first reach the *mirror's* own
    // xterm wheel handler, which — the mirror having no scrollback — converts
    // it into literal up/down cursor keys sent to the PTY (xterm's convenience
    // for alt-buffer apps like vim/tmux), so a scroll gesture over the strip
    // would page through the agent's prompt history instead.
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const viewport = primary.element?.querySelector('.xterm-viewport');
      viewport?.dispatchEvent(
        new WheelEvent('wheel', {
          deltaY: event.deltaY,
          deltaX: event.deltaX,
          deltaMode: event.deltaMode,
          bubbles: true,
          cancelable: true,
        })
      );
    };
    host.addEventListener('wheel', onWheel, { capture: true, passive: false });

    const sendBytes: SendBytes = (data) => props.current.send(data);

    // Handshake *before* queueing the snapshot fence, synchronously: chunks
    // the parent buffered between the visibility decision and this mount are
    // covered by the fence's snapshot (they were written to the primary
    // before the fence), so the parent drops them; everything from here on
    // arrives through feed() and is buffered internally until the snapshot
    // lands. Queuing the fence in the same synchronous block leaves no gap
    // for a chunk to slip between the two handoff regimes.
    props.current.onReady({
      feed(chunk) {
        if (disposed) return;
        if (snapshotLanded.current) writeToMirror(chunk);
        else pending.current.push(chunk);
      },
      focus() {
        if (disposed) return;
        if (opened) mirror.focus();
        else focusRequested = true;
      },
      resize(cols, rows) {
        if (disposed) return;
        mirror.resize(cols, rows);
        bypassNext = true;
        // The primary's screen element reaches its new size on its next
        // render tick; re-measure after both DOMs have settled.
        requestAnimationFrame(() => requestAnimationFrame(measure));
      },
      remeasure() {
        if (disposed) return;
        // The parent pokes at every re-evaluation (each parsed write, each
        // scroll). Only crossing the primary's scroll-bottom boundary changes
        // what the strip must show — live writes schedule their own scan from
        // the coalesced flush, so everything else is a no-op here.
        const buf = primary.buffer.active;
        const crop = !(buf.viewportY + primary.rows >= buf.length);
        if (crop === lastCrop) return;
        scheduleMeasure();
      },
    });

    // First geometry pass: anchor the mirror and show a minimal strip
    // immediately; the fence callback below sizes it to real content.
    measure();

    // Snapshot behind an empty fence write on the primary: the callback runs
    // once every byte queued before it has been parsed, so serialize() sees a
    // settled screen. Internally-buffered chunks arrived after the fence was
    // queued, so the primary parses them after it too — flushing them behind
    // the snapshot loses nothing and applies nothing twice. Written before
    // open, as the serialize addon recommends: no half-painted frames.
    primary.write('', () => {
      if (disposed) return;
      const snapshot = serialize.serialize({ scrollback: 0, excludeAltBuffer: true });
      mirror.write(snapshot);
      const queued = pending.current;
      pending.current = [];
      snapshotLanded.current = true;
      for (const chunk of queued) writeToMirror(chunk);

      mirror.open(inner);
      opened = true;
      mirror.onData((data) => sendBytes(textEncoder.encode(data)));
      // Same WKWebView input patches as the main terminal: Shift+Enter's
      // kitty encoding, IME commit recovery, tap-to-drag filtering.
      attachKeyEncoding(mirror, sendBytes, (edge) => {
        const buffer = primary.buffer.active;
        if (buffer.type === 'alternate') return;
        // Jumping to the bottom returns to the live terminal: move the caret
        // back so the strip unpins and hides at the scroll bottom.
        primary.focus();
        if (edge === 'top') scrollToTopNow(primary);
        else scrollToBottomNow(primary);
      });
      detachers.push(attachImeRecovery(inner, sendBytes));
      detachers.push(attachTrackpadFilter(host));
      detachers.push(
        attachTerminalPaste(inner, mirror, (message) => props.current.onError?.(message))
      );
      // Size once the snapshot is parsed (an empty fence write on the mirror
      // runs after everything queued before it); the coalesced flush of the
      // chunks above measures again from its own parsed callback.
      mirror.write('', () => {
        if (!disposed) measure();
      });
      if (focusRequested) mirror.focus();
    });

    return () => {
      disposed = true;
      window.clearTimeout(scanTimer);
      window.clearTimeout(confirmTimer);
      window.clearTimeout(writeTimer);
      if (writeRaf !== undefined) cancelAnimationFrame(writeRaf);
      writeParts = [];
      writeBytes = 0;
      clearSyncFrameTimer();
      syncFrame = [];
      syncFrameBytes = 0;
      syncTail = new Uint8Array(0);
      snapshotLanded.current = false;
      pending.current = [];
      props.current.onReady(null);
      host.removeEventListener('focusin', onFocusIn);
      host.removeEventListener('focusout', onFocusOut);
      host.removeEventListener('wheel', onWheel, { capture: true });
      for (const detach of detachers) detach();
      serialize.dispose();
      mirror.dispose();
      if (mirrorRef.current === mirror) mirrorRef.current = null;
    };
  }, [primary]);

  // Font zoom applies live, same as the primary's. The cell height changes
  // with the font, so re-quantize after the primary refits (Terminal.tsx)
  // and both DOMs have settled.
  useEffect(() => {
    const mirror = mirrorRef.current;
    if (mirror && mirror.options.fontSize !== fontSize) {
      mirror.options.fontSize = fontSize;
      requestAnimationFrame(() => requestAnimationFrame(() => measureRef.current()));
    }
  }, [fontSize]);

  return (
    <div ref={hostRef} className="input-strip" style={{ height }}>
      <div ref={innerRef} className="input-strip-inner" />
    </div>
  );
};
