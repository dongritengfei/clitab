import React, { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Terminal as XTerm, type IMarker } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SerializeAddon } from '@xterm/addon-serialize';
import '@xterm/xterm/css/xterm.css';
import { notifyTermReady, registerTerm, unregisterTerm } from '../lib/termRegistry';
import {
  loadTermSnapshot,
  MAX_SNAPSHOT_DATA,
  saveTermSnapshot,
} from '../lib/termSnapshot';
import { attachSmartCopy } from '../lib/termCopy';
import {
  attachLinkCommandModifier,
  createRelativeLinkResolver,
  createTerminalLinkProvider,
} from '../lib/termLinks';
import {
  attachImeRecovery,
  attachKeyEncoding,
  attachTerminalPaste,
  attachTrackpadFilter,
  TERM_FONT_FAMILY,
  TERM_THEME,
} from '../lib/termInput';
import {
  contentBottomY,
  isAtBottom,
  isProgrammaticScroll,
  reattachContentBottom,
  scrollLinesNow,
  scrollToBottomNow,
  scrollToLineNow,
  scrollToTopNow,
  syncContentBottom,
  syncContentBottomHeight,
} from '../lib/termScroll';
import {
  captureContentAnchor,
  fallbackContentAnchorTarget,
  findContentAnchorTarget,
  type ContentAnchor,
} from '../lib/termAnchor';
import { createSyncOutputFramer, type SyncOutputUnit } from '../lib/termSyncOutput';
import { InputStrip, type InputStripHandle } from './InputStrip';

interface TerminalProps {
  tabId: string;
  isActive: boolean;
  /** xterm font size, shared by every terminal (View ▸ Zoom, persisted by
   * useTabManager). Changes apply live via `options.fontSize` + refit. */
  fontSize: number;
  /** View ▸ Pinned Input Strip: master switch for the bottom mirror strip.
   * It shows while reading history so the live input line stays visible and
   * typeable; typing itself never moves the viewport either way. */
  stripEnabled: boolean;
  /** Each increment (⌘⇧B, from useTabManager) is a fresh request to pin the
   * strip visible and move the caret into it. */
  stripFocusNonce: number;
  /** True while a program/TUI (agent CLI, hook-tracked session) owns this tab.
   * Enables reflowing TUI hard-wrapped rows on copy; plain shells stay on
   * xterm's line-for-line selection text. */
  tuiSession: boolean;
  /** Subscribe to this tab's output; resolves once the live stream is flowing.
   * `done` (fence writes only) fires once xterm has parsed that write and
   * everything queued before it. */
  attach: (
    tabId: string,
    write: (
      chunk: Uint8Array,
      isReplay?: boolean,
      done?: () => void,
      endSeq?: number
    ) => void,
    resumeFrom?: number,
    onDecision?: (usedResume: boolean) => void
  ) => Promise<{ replayEnd: number; usedResume: boolean }>;
  detach: (tabId: string) => void;
  onInput: (tabId: string, data: Uint8Array) => void;
  onResize: (tabId: string, rows: number, cols: number) => void;
  /** Surface a paste failure in the app's error banner (backend errors are
   * already user-facing strings). */
  onError: (message: string) => void;
}

/** Below this the container is hidden (or mid-animation) and cannot be measured. */
const MIN_SIZE = 10;

function openTerminalLink(event: MouseEvent, target: string): void {
  if (!event.metaKey) return;
  void invoke('open_terminal_link', { target }).catch((err) => {
    console.warn('failed to open terminal link', target, err);
  });
}
/** Debounce so dragging the window does not spam the PTY with resize ioctls. */
const RESIZE_DEBOUNCE_MS = 60;
/** Hidden tabs fit after the layout settles instead of reflowing their whole
    scrollback on every frame of a window/splitter drag. */
const HIDDEN_FIT_DEBOUNCE_MS = 120;
/** Shared encoder: onData fires per keystroke/clipboard chunk. */
const textEncoder = new TextEncoder();

type InternalLineList = {
  get(index: number): unknown;
  length: number;
};
type FitAnchorLine = {
  lines: InternalLineList;
  line: unknown;
};

function getInternalLines(term: XTerm): InternalLineList | null {
  const lines = (term as unknown as {
    _core?: { _bufferService?: { buffer?: { lines?: InternalLineList } } };
  })._core?._bufferService?.buffer?.lines;
  if (!lines || typeof lines.get !== 'function') return null;
  return lines;
}

function findFitAnchorLine(anchor: FitAnchorLine): number {
  const { lines, line } = anchor;
  for (let i = 0; i < lines.length; i++) {
    if (lines.get(i) === line) return i;
  }
  return -1;
}

/** How long the scrollback-limit notice stays on screen. */
const HISTORY_NOTICE_MS = 4000;

/** Bytes that submit input or interrupt the program. Typing and editing keys
 * (arrows, backspace, IME commits, Shift+Enter's kitty sequence) are not in
 * this set: they must not move a detached viewport. Enter, Ctrl+C/D/Z/\ are
 * deliberate actions whose reaction the user wants to see, so the view jumps
 * back to the tail and resumes following. */
const SUBMIT_OR_INTERRUPT = new Set([0x0d, 0x0a, 0x03, 0x04, 0x1a, 0x1c]);

const BRACKETED_PASTE_START = [0x1b, 0x5b, 0x32, 0x30, 0x30, 0x7e]; // ESC[200~
const BRACKETED_PASTE_END = [0x1b, 0x5b, 0x32, 0x30, 0x31, 0x7e]; // ESC[201~

function matchesBytes(data: Uint8Array, offset: number, pattern: number[]): boolean {
  if (offset < 0 || offset + pattern.length > data.length) return false;
  for (let i = 0; i < pattern.length; i++) {
    if (data[offset + i] !== pattern[i]) return false;
  }
  return true;
}

function isBracketedPaste(data: Uint8Array): boolean {
  return (
    matchesBytes(data, 0, BRACKETED_PASTE_START) &&
    matchesBytes(data, data.length - BRACKETED_PASTE_END.length, BRACKETED_PASTE_END)
  );
}

function isSubmitOrInterrupt(data: Uint8Array): boolean {
  // A bracketed paste is editing input — the program decides whether its
  // newlines submit or just insert text; it must not yank a detached view.
  if (isBracketedPaste(data)) return false;
  for (let i = 0; i < data.length; i++) {
    const byte = data[i];
    if (byte === undefined || !SUBMIT_OR_INTERRUPT.has(byte)) continue;
    // Alt/Option+Enter sends ESC CR (inserts a newline in many TUIs).
    if (i > 0 && data[i - 1] === 0x1b) continue;
    return true;
  }
  return false;
}

/** CSI 3J clears the scrollback; `clear` and full-screen resets emit it. */
const SCROLLBACK_CLEAR = [0x1b, 0x5b, 0x33, 0x4a];
/** A scrollback clear invalidates the viewport's cached scroll geometry; its
    refresh is deferred to a rAF, so a scroll event clamped to the new height
    can arrive after fresh output has already advanced the buffer. Keep
    re-asserting follow for this long (cancelled by any real scroll input) so
    that stale event cannot detach a view that was at the bottom. */
const CLEAR_FOLLOW_GUARD_MS = 200;
const GUARD_CANCEL_KEYS = new Set(['PageUp', 'PageDown', 'Home', 'End']);
/** A resize-triggered repaint (CSI 3J + full re-emit) arrives shortly after
    fit(). Only resets in that window are treated as the window resize. */
const REPAINT_RESIZE_WINDOW_MS = 4000;
/** Idle gap that ends one buffered repaint burst. Holding the bytes until the
    burst stops keeps the cleared screen (which renders at the top) off screen. */
const REPAINT_BURST_IDLE_MS = 100;
/** Grace after a burst that did not contain the anchor text yet. */
const REPAINT_MATCH_GRACE_MS = 400;
const REPAINT_MAX_WAIT_MS = 5000;
const REPAINT_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
/** Idle time after a restored repaint before re-attaching at the very bottom. */
const REPAINT_SETTLE_MS = 800;
/** How long the terminal must be quiet before serializing a reload snapshot. */
const SNAPSHOT_IDLE_MS = 400;
/** Scrollback rows kept when the full serialized snapshot is too large. */
const SNAPSHOT_FALLBACK_ROWS = 400;

/** Cursor-ups in a replay above which the producer is a repaint-style TUI.
    Plain shell output emits essentially none; ink/Claude Code emits one per
    repaint, so a ring full of them means the replay starts mid-frame. */
const REDRAW_HEAVY_CURSOR_UPS = 8;

/** What a replayed ring buffer contains, which decides how it may be used. */
type ReplayKind =
  /** Ordinary sequential output: replaying it reconstructs the screen. */
  | 'plain'
  /** Repaint-style TUI output on the normal screen (ink/Claude Code). The
      replay starts mid-frame, so executing it leaves the *visible* screen
      misaligned — but the content it pushes into the scrollback is exactly
      the recent history the user wants to keep browsing. Replay it, then
      home + ED2: that clears the visible screen without touching the
      scrollback, and the TUI's next repaint resyncs on the empty screen. */
  | 'redraw'
  /** The ring ends inside the alternate screen (vim, less, …). A full-screen
      app has no meaningful scrollback history, its repaint assumes alt-screen
      state, and the mid-replay clear semantics differ — drop it and let the
      app repaint itself. */
  | 'alt-screen';

/**
 * Classify a replay by scanning its escape sequences. Repaint-style TUIs
 * redraw with cursor-relative moves (cursor-up N, overwrite); a replay that
 * starts mid-frame executes fewer cursor-ups than the TUI expects, so a ring
 * full of them cannot reconstruct the visible screen — but it still carries
 * the recent output as scrollback (see ReplayKind).
 */
function classifyReplay(bytes: Uint8Array): ReplayKind {
  let inAlt = false;
  let cursorUps = 0;
  for (let i = 0; i + 3 <= bytes.length; i++) {
    if (bytes[i] !== 0x1b || bytes[i + 1] !== 0x5b) continue;
    let j = i + 2;
    const privateMode = bytes[j] === 0x3f;
    if (privateMode) j++;
    let mode = 0;
    for (;;) {
      const digit = bytes[j];
      if (digit === undefined || digit < 0x30 || digit > 0x39) break;
      mode = mode * 10 + (digit - 0x30);
      j++;
    }
    const finalByte = bytes[j];
    if (privateMode && (mode === 1049 || mode === 1047) && (finalByte === 0x68 || finalByte === 0x6c)) {
      inAlt = finalByte === 0x68; // 'h' enters, 'l' leaves
    } else if (!privateMode && finalByte === 0x41) {
      cursorUps += 1; // CSI n A
    }
    i = j;
  }
  if (inAlt) return 'alt-screen';
  return cursorUps > REDRAW_HEAVY_CURSOR_UPS ? 'redraw' : 'plain';
}

const TerminalImpl: React.FC<TerminalProps> = ({
  tabId,
  isActive,
  fontSize,
  stripEnabled,
  stripFocusNonce,
  tuiSession,
  attach,
  detach,
  onInput,
  onResize,
  onError,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  // Refit + scroll-intent guard (defined inside the creation effect below; the
  // font-size and activation effects call it).
  const fitRef = useRef<(() => void) | null>(null);
  const hiddenFitTimerRef = useRef<number | undefined>(undefined);
  const termRef = useRef<XTerm | null>(null);
  // The terminal is created once per tab, so the callbacks it calls must not be
  // baked into the effect's dependency list (that would tear down the PTY view
  // on every parent render).
  const callbacks = useRef({ attach, detach, onInput, onResize, onError });
  callbacks.current = { attach, detach, onInput, onResize, onError };
  // Same for the font size: the creation effect reads the current value
  // through a ref; live changes go through the dedicated effect below.
  const fontSizeRef = useRef(fontSize);
  fontSizeRef.current = fontSize;

  /* Pinned input strip. Visibility is derived, never commanded: the strip
     shows while the active tab's viewport is away from the bottom (reading
     history — the agent's live input line would otherwise be off-screen) or
     while the mirror holds the caret (⌘⇧B pins it even at the bottom, where
     the overlay pixel-matches the screen underneath). Alt-screen apps are
     exempt: their bottom rows are their own UI. Every re-derivation point
     (scroll, parsed write, resize, enable toggle, activation) funnels into
     evaluateStrip. */
  const stripEnabledRef = useRef(stripEnabled);
  stripEnabledRef.current = stripEnabled;
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const tuiSessionRef = useRef(tuiSession);
  tuiSessionRef.current = tuiSession;
  const [stripVisible, setStripVisible] = useState(false);
  const stripVisibleRef = useRef(false);
  // The mirror has keyboard focus; pins the strip visible.
  const stripPinnedRef = useRef(false);
  // Mirror handle, plus the buffer catching live chunks between the
  // visibility decision and the mirror handshake. The buffer is *dropped* at
  // the handshake, not fed: those chunks were written to the primary before
  // InputStrip's snapshot fence, so the snapshot already contains them.
  const stripHandleRef = useRef<InputStripHandle | null>(null);
  const stripPendingRef = useRef<Uint8Array[] | null>(null);
  // A ⌘⇧B focus request that arrived before the mirror existed.
  const stripFocusPendingRef = useRef(false);

  /* Follow-tail state: while detached, arriving output shows the pill; the
     strip's rendered height offsets the pill above it. The follow logic lives
     in the creation effect (it owns the terminal); JSX callbacks reach it
     through jumpToBottomRef, and every input path (primary + strip mirror)
     goes through sendRef. */
  const [pillVisible, setPillVisible] = useState(false);
  const [historyNoticeVisible, setHistoryNoticeVisible] = useState(false);
  const [stripHeight, setStripHeight] = useState(0);
  const jumpToBottomRef = useRef<(() => void) | null>(null);
  const sendRef = useRef<(data: Uint8Array) => void>(() => {});

  const evaluateStrip = useCallback(() => {
    const term = termRef.current;
    let visible = false;
    if (term && stripEnabledRef.current && isActiveRef.current) {
      const buffer = term.buffer.active;
      const altScreen = buffer.type === 'alternate';
      const awayFromBottom = !isAtBottom(term);
      visible = !altScreen && (awayFromBottom || stripPinnedRef.current);
    }
    if (visible === stripVisibleRef.current) {
      // Visibility unchanged, but the viewport may have crossed the
      // scroll-bottom boundary — the strip's crop/pixel-match height-mode
      // switch — without any chunk arriving to re-run its scan.
      if (visible) stripHandleRef.current?.remeasure();
      return;
    }
    stripVisibleRef.current = visible;
    // Start buffering synchronously with the decision, so no chunk arriving
    // before React mounts InputStrip is lost.
    stripPendingRef.current = visible ? (stripPendingRef.current ?? []) : null;
    setStripVisible(visible);
  }, []);
  const evaluateStripRef = useRef(evaluateStrip);
  evaluateStripRef.current = evaluateStrip;

  const onStripReady = useCallback((handle: InputStripHandle | null) => {
    stripHandleRef.current = handle;
    if (handle) {
      stripPendingRef.current = null; // covered by the snapshot — see above
      if (stripFocusPendingRef.current) {
        stripFocusPendingRef.current = false;
        handle.focus();
      }
    } else {
      // The mirror is gone (hidden, tab switch, StrictMode remount): its focus
      // went with it. Resume buffering if the strip is about to come back.
      stripPinnedRef.current = false;
      if (stripVisibleRef.current) stripPendingRef.current = [];
    }
  }, []);

  const onStripPinnedChange = useCallback((pinned: boolean) => {
    stripPinnedRef.current = pinned;
    evaluateStripRef.current();
  }, []);

  const sendToPty = useCallback((data: Uint8Array) => sendRef.current(data), []);

  const onPillClick = useCallback(() => {
    jumpToBottomRef.current?.();
    termRef.current?.focus();
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let disposed = false;
    let resizeTimer: number | undefined;
    let restoreFrame: number | undefined;
    let fitAnchorLine: FitAnchorLine | null = null;
    let evictionTimer: number | undefined;
    let noticeTimer: number | undefined;
    let clearGuardFrame: number | undefined;
    let clearGuardUntil = 0;
    let fitGuardUntil = 0;
    let lastFitAt = 0;
    let fitRestoreEpoch = 0;
    let repaintAnchor: ContentAnchor | null = null;
    let repaintQueue: Array<{ chunk: Uint8Array; endSeq: number } | (() => void)> = [];
    let repaintBufferedBytes = 0;
    let repaintTimer: number | undefined;
    let repaintDeadline = 0;
    let repaintFlushing = false;
    let repaintDetachedHold = false;
    let repaintSettleTimer: number | undefined;
    let scrollbackClearTail = new Uint8Array(0);
    const snapshot = loadTermSnapshot(tabId);
    let parsedSeq = snapshot?.seq ?? 0;
    let pendingWrites = 0;
    let snapshotTimer: number | undefined;
    let snapshotEligible = false;
    let snapshotActive = snapshot !== null;
    let restoringSnapshot = snapshot !== null;
    let readyNotified = false;
    const clearHiddenFitTimer = () => {
      if (hiddenFitTimerRef.current !== undefined) {
        window.clearTimeout(hiddenFitTimerRef.current);
        hiddenFitTimerRef.current = undefined;
      }
    };
    clearHiddenFitTimer();

    let linkModifier: ReturnType<typeof attachLinkCommandModifier> | null = null;
    const term = new XTerm({
      // registerDecoration (the timeline jump highlight) is proposed API;
      // without this flag the call throws instead of returning a decoration.
      allowProposedApi: true,
      cursorBlink: true,
      fontSize: fontSizeRef.current,
      // Shared with the input strip's mirror (lib/termInput.ts): identical
      // cell metrics are what make the overlay pixel-align with this screen.
      fontFamily: TERM_FONT_FAMILY,
      scrollback: 5000,
      // Typing/editing never snaps a detached viewport back to the bottom:
      // normal text and cursor keys stay where the user is reading; Enter and
      // interrupts re-attach explicitly (SUBMIT_OR_INTERRUPT in the send path).
      scrollOnUserInput: false,
      theme: TERM_THEME,
      // Restore the pre-reload grid size before xterm's own fit can reflow
      // the snapshot; fit runs once the serialized state has parsed.
      ...(snapshot ? { cols: snapshot.cols, rows: snapshot.rows } : {}),
      // OSC 8 hyperlinks; the backend routes http(s) to the browser and file
      // paths to the default application (and rejects other schemes).
      linkHandler: {
        activate: (event, text) => openTerminalLink(event, text),
        hover: (event) => linkModifier?.onHover(event),
        allowNonHttpProtocols: true,
      },
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(container);
    termRef.current = term;
    registerTerm(tabId, term);
    linkModifier = attachLinkCommandModifier(term);
    const relativeResolver = createRelativeLinkResolver(tabId);
    const relativeLinks = createTerminalLinkProvider(
      term,
      (event, text) => openTerminalLink(event, text),
      (event) => linkModifier?.onHover(event),
      (candidates) => relativeResolver.resolve(candidates)
    );
    const linkProvider = term.registerLinkProvider(relativeLinks);
    const serializeAddon = new SerializeAddon();
    term.loadAddon(serializeAddon);

    const scheduleSnapshot = () => {
      if (disposed || snapshotTimer !== undefined) return;
      snapshotTimer = window.setTimeout(() => {
        snapshotTimer = undefined;
        if (disposed) return;
        // Never serialize mid-write: `seq` must describe exactly the stream
        // position whose bytes are reflected in the parsed buffer.
        if (pendingWrites > 0 || restoringSnapshot) {
          scheduleSnapshot();
          return;
        }
        persistSnapshot();
      }, SNAPSHOT_IDLE_MS);
    };

    const persistSnapshot = () => {
      if (disposed || !snapshotEligible || pendingWrites > 0 || restoringSnapshot) return;
      const base = { seq: parsedSeq, cols: term.cols, rows: term.rows };
      let data = serializeAddon.serialize();
      if (data.length > MAX_SNAPSHOT_DATA) {
        data = serializeAddon.serialize({ scrollback: SNAPSHOT_FALLBACK_ROWS });
      }
      if (data.length > MAX_SNAPSHOT_DATA) {
        data = serializeAddon.serialize({ scrollback: 0 });
      }
      if (!data) return;
      if (saveTermSnapshot(tabId, { ...base, data })) return;
      // Quota exceeded: the visible screen alone still restores the cursor
      // position and the TUI's current frame.
      data = serializeAddon.serialize({ scrollback: 0 });
      if (data) saveTermSnapshot(tabId, { ...base, data });
    };

    const writeTerm = (
      data: string | Uint8Array,
      endSeq: number | undefined,
      after?: () => void
    ) => {
      pendingWrites++;
      term.write(data, () => {
        pendingWrites--;
        if (endSeq !== undefined) parsedSeq = endSeq;
        after?.();
        if (!disposed && snapshotEligible) scheduleSnapshot();
      });
    };

    const notifyReady = (restored: boolean) => {
      if (readyNotified || disposed) return;
      readyNotified = true;
      notifyTermReady(tabId, term, restored);
      if (snapshotEligible) scheduleSnapshot();
    };

    const onPageHide = () => persistSnapshot();
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('beforeunload', onPageHide);

    // No WebGL renderer, on purpose. Every tab keeps its terminal mounted (hidden
    // ones use `visibility: hidden` so they stay measurable), so one GL context
    // per tab means WKWebView eventually reclaims the oldest and fires
    // `webglcontextlost` in a live tab. Recovering means swapping renderers, and
    // xterm's swap disposes the old renderer before the fallback is re-attached:
    // `RenderService.dimensions` is an unguarded `this._renderer.value.dimensions`,
    // so one scroll tick landing after a teardown throws `undefined is not an
    // object`. The DOM renderer has no context budget and nothing to swap; reach
    // for @xterm/addon-canvas (2D canvas, no GL context) if output ever gets slow.

    /* Follow-tail state machine (product rules):
       - at the bottom (following): new output keeps the view at the tail;
       - any user scroll/jump away from the bottom detaches: the view stays on
         the lines being read while output accumulates below, and the pill
         appears as soon as new output arrives;
       - reaching the exact bottom again re-attaches (wheel/scrollbar/keyboard,
         pill click, ⌘↓, timeline/search landing on the tail, Enter/interrupt
         input) and following resumes, even while output streams;
       - alt-screen apps own their screen and keep xterm's native behavior;
       - if the anchored lines are trimmed out of a full scrollback, jump to
         the tail, re-attach and show a short notice.
       Detached output stability comes from xterm's own isUserScrolling flag
       (set by an upward scroll, cleared only by reaching the bottom). The
       anchor marker sits on the top visible line, so scrollback trimming
       disposing it is the exact signal that the content being read is gone. */
    let pillShown = false;
    let anchorMarker: IMarker | null = null;
    let evictionPending = false;

    const setPill = (visible: boolean) => {
      if (pillShown === visible) return;
      pillShown = visible;
      if (!disposed) setPillVisible(visible);
    };

    const showHistoryNotice = () => {
      if (disposed) return;
      setHistoryNoticeVisible(true);
      if (noticeTimer !== undefined) window.clearTimeout(noticeTimer);
      noticeTimer = window.setTimeout(() => {
        noticeTimer = undefined;
        if (!disposed) setHistoryNoticeVisible(false);
      }, HISTORY_NOTICE_MS);
    };

    const cancelClearGuard = () => {
      clearGuardUntil = 0;
      if (clearGuardFrame !== undefined) {
        cancelAnimationFrame(clearGuardFrame);
        clearGuardFrame = undefined;
      }
    };

    const restoreFollowingAfterClear = () => {
      clearGuardFrame = undefined;
      if (disposed || performance.now() > clearGuardUntil) return;
      const buffer = term.buffer.active;
      if (buffer.type !== 'alternate' && !isAtBottom(term)) {
        scrollToBottomNow(term);
        syncFollow(false);
        evaluateStripRef.current();
      }
      clearGuardFrame = requestAnimationFrame(restoreFollowingAfterClear);
    };

    const holdFollowingThroughClear = () => {
      clearGuardUntil = performance.now() + CLEAR_FOLLOW_GUARD_MS;
      if (clearGuardFrame === undefined) {
        clearGuardFrame = requestAnimationFrame(restoreFollowingAfterClear);
      }
    };

    const scanForScrollbackClear = (chunk: Uint8Array): boolean => {
      const prev = scrollbackClearTail;
      const total = prev.length + chunk.length;
      const byteAt = (k: number) => (k < prev.length ? prev[k] : chunk[k - prev.length]);
      let found = false;
      for (let i = 0; i + SCROLLBACK_CLEAR.length <= total; i++) {
        // The sequence starts with ESC; skip every other first byte outright.
        if (byteAt(i) !== SCROLLBACK_CLEAR[0]) continue;
        let match = true;
        for (let j = 1; j < SCROLLBACK_CLEAR.length; j++) {
          if (byteAt(i + j) !== SCROLLBACK_CLEAR[j]) {
            match = false;
            break;
          }
        }
        if (match) {
          found = true;
          break;
        }
      }
      const keep = Math.min(SCROLLBACK_CLEAR.length - 1, total);
      const tail = new Uint8Array(keep);
      for (let i = 0; i < keep; i++) {
        tail[i] = byteAt(total - keep + i) ?? 0;
      }
      scrollbackClearTail = tail;
      return found;
    };

    const clearAnchor = () => {
      const marker = anchorMarker;
      anchorMarker = null;
      marker?.dispose();
    };

    const anchorAtViewportTop = () => {
      clearAnchor();
      const buffer = term.buffer.active;
      // Offset is relative to the cursor line; the resulting marker.line
      // equals the top visible line (viewportY) and decrements with trims.
      const marker = term.registerMarker(buffer.viewportY - (buffer.baseY + buffer.cursorY));
      if (!marker) return;
      anchorMarker = marker;
      marker.onDispose(() => {
        if (anchorMarker !== marker) return;
        anchorMarker = null;
        if (repaintAnchor) return;
        evictionPending = true;
        if (evictionTimer !== undefined) return;
        evictionTimer = window.setTimeout(() => {
          evictionTimer = undefined;
          flushEviction();
        }, 0);
      });
    };

    const syncFollow = (liveOutput: boolean) => {
      if (disposed) return;
      const buffer = term.buffer.active;
      if (buffer.type === 'alternate') {
        clearAnchor();
        setPill(false);
        return;
      }
      const awayFromBottom = !isAtBottom(term);
      if (repaintAnchor) {
        if (!awayFromBottom) setPill(false);
        else if (liveOutput) setPill(true);
        return;
      }
      if (!awayFromBottom) {
        clearAnchor();
        setPill(false);
        return;
      }
      if (liveOutput) setPill(true);
      if (evictionPending) return;
      // Output-induced trims shift both ydisp and the marker by the same
      // amount, so equality means the view still holds the same lines; any
      // mismatch (user scroll, jump, reflow) re-anchors to what is visible.
      if (!anchorMarker || anchorMarker.isDisposed || anchorMarker.line !== buffer.viewportY) {
        anchorAtViewportTop();
      }
    };

    function clearRepaintTimer() {
      if (repaintTimer !== undefined) {
        window.clearTimeout(repaintTimer);
        repaintTimer = undefined;
      }
    }

    function clearRepaintSettle() {
      repaintDetachedHold = false;
      if (repaintSettleTimer !== undefined) {
        window.clearTimeout(repaintSettleTimer);
        repaintSettleTimer = undefined;
      }
    }

    function scheduleRepaintSettle() {
      if (!repaintDetachedHold) return;
      if (repaintSettleTimer !== undefined) window.clearTimeout(repaintSettleTimer);
      repaintSettleTimer = window.setTimeout(() => {
        repaintSettleTimer = undefined;
        if (disposed || !repaintDetachedHold) return;
        if (repaintAnchor) {
          scheduleRepaintSettle();
          return;
        }
        repaintDetachedHold = false;
        const buffer = term.buffer.active;
        // Returning to the very bottom re-attaches, matching the follow rules.
        if (buffer.type !== 'alternate' && isAtBottom(term)) {
          scrollToBottomNow(term);
          syncFollow(false);
          evaluateStripRef.current();
        }
      }, REPAINT_SETTLE_MS);
    }

    function invalidateFitRestore() {
      fitRestoreEpoch++;
      fitAnchorLine = null;
      if (restoreFrame !== undefined) {
        cancelAnimationFrame(restoreFrame);
        restoreFrame = undefined;
      }
    }

    function applyRepaintTarget(target: number) {
      invalidateFitRestore();
      // The pre-clear view was detached; stay detached even if the restored
      // row happens to sit at the bottom of a partially emitted repaint.
      scrollToLineNow(term, target, true);
      repaintDetachedHold = true;
      scheduleRepaintSettle();
      syncFollow(false);
      evaluateStripRef.current();
    }

    function matchRepaintAnchor(
      buffer: typeof term.buffer.active,
      anchor: ContentAnchor
    ): number | null {
      return findContentAnchorTarget(buffer, buffer.baseY + buffer.cursorY, anchor);
    }

    function positionRepaintNow(anchor: ContentAnchor) {
      const buffer = term.buffer.active;
      if (buffer.type === 'alternate') return;
      const matched = matchRepaintAnchor(buffer, anchor);
      const target = matched !== null ? matched : fallbackContentAnchorTarget(buffer, anchor);
      applyRepaintTarget(target);
    }

    function finalizeRepaint() {
      clearRepaintTimer();
      repaintFlushing = false;
      const anchor = repaintAnchor;
      repaintAnchor = null;
      if (!anchor || disposed) return;
      const buffer = term.buffer.active;
      if (buffer.type === 'alternate') {
        syncFollow(false);
        evaluateStripRef.current();
        return;
      }
      const matched = matchRepaintAnchor(buffer, anchor);
      const target = matched !== null ? matched : fallbackContentAnchorTarget(buffer, anchor);
      applyRepaintTarget(target);
    }

    function scheduleRepaintFlush(delay: number) {
      if (!repaintAnchor || repaintFlushing) return;
      clearRepaintTimer();
      const remaining = Math.max(0, repaintDeadline - performance.now());
      repaintTimer = window.setTimeout(() => {
        repaintTimer = undefined;
        if (disposed || !repaintAnchor || repaintFlushing) return;
        if (repaintQueue.length > 0) {
          writeRepaintQueue(true);
          return;
        }
        // Grace expired with no further bytes: finish with what we have.
        finalizeRepaint();
      }, Math.min(delay, remaining));
    }

    function writeRepaintQueue(restore: boolean, after?: () => void): boolean {
      clearRepaintTimer();
      const items = repaintQueue;
      repaintQueue = [];
      repaintBufferedBytes = 0;
      if (items.length === 0) {
        if (after) after();
        return false;
      }
      if (restore) {
        repaintFlushing = true;
        invalidateFitRestore();
      }

      type Segment = { chunks: Uint8Array[]; fences: Array<() => void>; endSeq?: number };
      const segments: Segment[] = [];
      let current: Segment = { chunks: [], fences: [] };
      for (const item of items) {
        if (typeof item === 'function') {
          current.fences.push(item);
        } else {
          if (current.fences.length > 0) {
            segments.push(current);
            current = { chunks: [], fences: [] };
          }
          if (item.chunk.byteLength > 0) {
            current.chunks.push(item.chunk);
            current.endSeq = item.endSeq;
          }
        }
      }
      if (current.chunks.length > 0 || current.fences.length > 0) segments.push(current);

      let index = 0;
      const finish = () => {
        if (restore) {
          repaintFlushing = false;
          if (disposed || !repaintAnchor) {
            if (after) after();
            return;
          }
          const anchor = repaintAnchor;
          if (repaintQueue.length > 0) {
            // More bytes arrived while this write parsed; keep the view on
            // the anchor now, then flush the remainder on the next idle gap.
            positionRepaintNow(anchor);
            scheduleRepaintFlush(REPAINT_BURST_IDLE_MS);
            if (after) after();
            return;
          }
          const buffer = term.buffer.active;
          if (buffer.type === 'alternate') {
            repaintAnchor = null;
            clearRepaintTimer();
            syncFollow(false);
            evaluateStripRef.current();
            if (after) after();
            return;
          }
          let hasContent = buffer.baseY > 0;
          if (!hasContent) {
            for (let y = 0; y < term.rows; y++) {
              if ((buffer.getLine(y)?.translateToString(true).trim() ?? '') !== '') {
                hasContent = true;
                break;
              }
            }
          }
          if (!hasContent && performance.now() < repaintDeadline) {
            scheduleRepaintFlush(REPAINT_MATCH_GRACE_MS);
            if (after) after();
            return;
          }
          const matched = matchRepaintAnchor(buffer, anchor);
          if (matched === null && performance.now() < repaintDeadline) {
            // The burst may have paused before the anchor content arrived;
            // keep the anchor alive for one grace window in case it resumes.
            applyRepaintTarget(fallbackContentAnchorTarget(buffer, anchor));
            scheduleRepaintFlush(REPAINT_MATCH_GRACE_MS);
            if (after) after();
            return;
          }
          const target = matched !== null ? matched : fallbackContentAnchorTarget(buffer, anchor);
          repaintAnchor = null;
          repaintFlushing = false;
          clearRepaintTimer();
          applyRepaintTarget(target);
          if (after) after();
          return;
        }
        if (!disposed) {
          flushEviction();
          syncFollow(false);
          evaluateStripRef.current();
          if (repaintDetachedHold) scheduleRepaintSettle();
        }
        if (after) after();
      };
      const writeNext = () => {
        if (index >= segments.length) {
          finish();
          return;
        }
        const segment = segments[index]!;
        index++;
        for (const chunk of segment.chunks) feedStrip(chunk);
        if (segment.chunks.length === 0) {
          if (!disposed) {
            for (const fence of segment.fences) fence();
          }
          writeNext();
          return;
        }
        let total = 0;
        for (const chunk of segment.chunks) total += chunk.byteLength;
        const data = new Uint8Array(total);
        let offset = 0;
        for (const chunk of segment.chunks) {
          data.set(chunk, offset);
          offset += chunk.byteLength;
        }
        writeTerm(data, segment.endSeq, () => {
          if (disposed) return;
          for (const fence of segment.fences) fence();
          writeNext();
        });
      };
      writeNext();
      return true;
    }

    function queueRepaintChunk(chunk: Uint8Array, endSeq: number, done?: () => void) {
      if (chunk.byteLength > 0) {
        repaintQueue.push({ chunk, endSeq });
        repaintBufferedBytes += chunk.byteLength;
        syncFollow(true);
      }
      if (done) repaintQueue.push(done);
      if (chunk.byteLength > 0) {
        if (repaintBufferedBytes >= REPAINT_MAX_BUFFER_BYTES) {
          writeRepaintQueue(true);
        } else {
          scheduleRepaintFlush(REPAINT_BURST_IDLE_MS);
        }
      } else if (repaintQueue.length > 0) {
        scheduleRepaintFlush(REPAINT_BURST_IDLE_MS);
      }
    }

    function startRepaintRestore(anchor: ContentAnchor) {
      invalidateFitRestore();
      clearRepaintSettle();
      clearRepaintTimer();
      repaintQueue = [];
      repaintBufferedBytes = 0;
      repaintFlushing = false;
      repaintAnchor = anchor;
      repaintDeadline = performance.now() + REPAINT_MAX_WAIT_MS;
      clearAnchor();
      evictionPending = false;
      if (evictionTimer !== undefined) {
        window.clearTimeout(evictionTimer);
        evictionTimer = undefined;
      }
    }

    function cancelRepaintSession(flush: boolean, after?: () => void): boolean {
      clearRepaintTimer();
      repaintFlushing = false;
      repaintAnchor = null;
      if (!flush) {
        repaintQueue = [];
        repaintBufferedBytes = 0;
        if (after) after();
        return false;
      }
      return writeRepaintQueue(false, after);
    }

    const jumpToBottom = () => {
      if (disposed) return;
      if (term.buffer.active.type === 'alternate') return;
      evictionPending = false;
      clearRepaintSettle();
      const finish = () => {
        if (disposed) return;
        if (term.buffer.active.type === 'alternate') return;
        evictionPending = false;
        clearAnchor();
        setPill(false);
        scrollToBottomNow(term);
        syncFollow(false);
        evaluateStripRef.current();
      };
      cancelRepaintSession(true, finish);
    };
    jumpToBottomRef.current = jumpToBottom;

    function flushEviction() {
      if (disposed || !evictionPending) return;
      if (repaintAnchor) {
        evictionPending = false;
        return;
      }
      evictionPending = false;
      const buffer = term.buffer.active;
      if (buffer.type === 'alternate') return;
      // The marker can also be disposed by a screen reset; a reset leaves the
      // viewport at the bottom, where there is nothing to recover from.
      if (isAtBottom(term)) return;
      clearAnchor();
      setPill(false);
      scrollToBottomNow(term);
      syncFollow(false);
      evaluateStripRef.current();
      showHistoryNotice();
    }

    // Byte path shared by every input patch below (and by the strip mirror).
    // Submitting or interrupting is a deliberate action whose reaction the
    // user wants to see: re-attach before the bytes go out so the response
    // follows the tail. Typing/editing leaves a detached viewport alone.
    const send = (data: Uint8Array) => {
      if (isSubmitOrInterrupt(data)) jumpToBottom();
      callbacks.current.onInput(tabId, data);
    };
    sendRef.current = send;

    term.onData((data) => {
      send(textEncoder.encode(data));
    });

    // Qoder's TUI only wraps repaints in DEC 2026 synchronized output after it
    // identifies the terminal (env allowlist or an XTVERSION reply). xterm.js
    // answers DA1 but has no XTVERSION responder, so reply on its behalf and
    // let the sync framer hold every repaint intact.
    const xtversionHandler = term.parser.registerCsiHandler({ prefix: '>', final: 'q' }, (params) => {
      if (params.length > 0 && !(params.length === 1 && params[0] === 0)) return false;
      if (!disposed) callbacks.current.onInput(tabId, textEncoder.encode('\x1bP>|xterm.js(5.5.0)\x1b\\'));
      return true;
    });

    // WKWebView IME recovery, Shift+Enter's kitty encoding + the Cmd-229
    // drop, and trackpad tap-to-drag filtering — shared with the input
    // strip's mirror, rationale in lib/termInput.ts.
    const detachIme = attachImeRecovery(container, send);
    attachKeyEncoding(term, send, (edge) => {
      // Same rules as the View-menu action (useTabManager): alternate-screen
      // apps own their screen and have no history to jump through.
      if (term.buffer.active.type === 'alternate') return;
      if (edge === 'top') scrollToTopNow(term);
      else scrollToBottomNow(term);
    });
    const detachTrackpad = attachTrackpadFilter(container);
    const detachSmartCopy = attachSmartCopy(container, term, () => tuiSessionRef.current);
    const detachPaste = attachTerminalPaste(container, term, (message) => {
      if (!disposed) callbacks.current.onError(message);
    });

    term.onResize(({ cols, rows }) => {
      if (cols < 1 || rows < 1) return;
      // The mirror follows the grid immediately (both screens must stay
      // line-for-line equal); only the PTY ioctl is debounced.
      stripHandleRef.current?.resize(cols, rows);
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        if (!disposed) callbacks.current.onResize(tabId, rows, cols);
      }, RESIZE_DEBOUNCE_MS);
    });

    // Scroll position drives both the strip's visibility and the follow state.
    // Clamp xterm-native scroll paths (PageDown, selection auto-scroll, ...)
    // to the real content bottom too; reaching it re-attaches following. The
    // re-attach itself scrolls the buffer and re-fires onScroll synchronously:
    // skip that nested pass, the outer one already settles on the final state.
    let handlingScroll = false;
    term.onScroll(() => {
      if (handlingScroll) return;
      handlingScroll = true;
      try {
        reattachContentBottom(term);
        syncFollow(false);
        evaluateStripRef.current();
      } finally {
        handlingScroll = false;
      }
    });
    // Native viewport scrolls (scrollbar drag, PageUp/PageDown, smooth scroll)
    // reach the buffer through xterm's internal request path with the buffer
    // scroll event suppressed, so term.onScroll alone misses them.
    const viewport = container.querySelector('.xterm-viewport');
    const clearViewportIgnoreFlag = () => {
      const vp = (term as unknown as {
        _core?: { viewport?: { _ignoreNextScrollEvent?: boolean } };
      })._core?.viewport;
      if (vp) vp._ignoreNextScrollEvent = false;
    };
    const onViewportScroll = () => {
      if (repaintAnchor) return;
      const buffer = term.buffer.active;
      if (buffer.type !== 'alternate' && viewport) {
        if (performance.now() < clearGuardUntil) {
          if (!isAtBottom(term)) {
            scrollToBottomNow(term);
            syncFollow(false);
            evaluateStripRef.current();
            return;
          }
          reattachContentBottom(term);
        } else if (performance.now() >= fitGuardUntil && !isProgrammaticScroll(term)) {
          // A streaming buffer can advance faster than the viewport's DOM
          // scroll height refresh; a drag to the visual bottom then lands a
          // few lines short of ybase. Treat the DOM's scroll bottom as the
          // live bottom and re-attach to the true tail. Landing on the real
          // content bottom (which can sit above baseY when the screen has a
          // blank tail) also resumes following.
          const atDomBottom =
            viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - 1;
          if (atDomBottom || isAtBottom(term)) {
            reattachContentBottom(term);
          }
        }
      }
      syncFollow(false);
      evaluateStripRef.current();
    };
    viewport?.addEventListener('scroll', onViewportScroll, { passive: true });
    const onUserScrollWheel = () => {
      cancelClearGuard();
      clearViewportIgnoreFlag();
      cancelRepaintSession(true);
      clearRepaintSettle();
    };
    const onUserScrollPointer = (event: Event) => {
      // A press on the viewport itself (its scrollbar / track) starts a drag.
      if (event.target === viewport) {
        clearViewportIgnoreFlag();
        cancelRepaintSession(true);
        clearRepaintSettle();
      }
    };
    const onUserScrollKeyDown = (event: KeyboardEvent) => {
      if (GUARD_CANCEL_KEYS.has(event.key)) {
        cancelClearGuard();
        clearViewportIgnoreFlag();
        cancelRepaintSession(true);
        clearRepaintSettle();
      }
    };
    container.addEventListener('wheel', onUserScrollWheel, { capture: true, passive: true });
    viewport?.addEventListener('pointerdown', onUserScrollPointer, { capture: true, passive: true });
    viewport?.addEventListener('mousedown', onUserScrollPointer, { capture: true, passive: true });
    container.addEventListener('keydown', onUserScrollKeyDown, { capture: true });

    const fit = () => {
      // While the snapshot write is still queued, resizing would reflow an
      // empty (or half-restored) buffer; the restore callback fits instead.
      if (restoringSnapshot) return;
      // A hidden container reports 0x0; fitting it would shrink the PTY and
      // leave the shell wrapping lines for a size nobody can see.
      if (container.offsetWidth < MIN_SIZE || container.offsetHeight < MIN_SIZE) return;
      const buffer = term.buffer.active;
      const isAltScreen = buffer.type === 'alternate';
      const wasAtBottom = isAltScreen || isAtBottom(term);
      const prevCols = term.cols;
      const prevRows = term.rows;
      const restoreEpoch = ++fitRestoreEpoch;

      if (restoreFrame !== undefined) {
        cancelAnimationFrame(restoreFrame);
        restoreFrame = undefined;
      }
      fitAnchorLine = null;
      if (!isAltScreen && !wasAtBottom) {
        // xterm's resize reflow moves lines: adding rows steals lines from
        // the scrollback above the viewport, shrinking rows and wider columns
        // shift line indexes, and narrowing columns insert wrapped rows and
        // trim old rows from the top. Track the top visible logical line by
        // its actual BufferLine object, which xterm reuses in place across
        // reflow (markers can be mis-shifted or disposed when the shrinking
        // reflow trims wrapped rows). Start at the first row of the wrapped
        // logical line so its object survives both reflow directions.
        let top = buffer.viewportY;
        while (top > 0 && buffer.getLine(top)?.isWrapped) top--;
        // Drop the follow anchor before the reflow so a resize-triggered trim
        // cannot schedule the eviction jump; syncFollow re-anchors below.
        clearAnchor();
        const internalLines = getInternalLines(term);
        if (internalLines) {
          const line = internalLines.get(top);
          if (line !== undefined) fitAnchorLine = { lines: internalLines, line };
        }
      } else {
        clearAnchor();
      }
      try {
        fitAddon.fit();
      } catch (err) {
        console.debug('fit failed', err);
        fitAnchorLine = null;
        syncFollow(false);
        return;
      }
      if (term.cols === prevCols && term.rows === prevRows) {
        fitAnchorLine = null;
        syncContentBottomHeight(term);
        syncFollow(false);
        return;
      }
      lastFitAt = performance.now();

      // A reflow during streaming can silently knock the viewport off the
      // bottom. `term.resize` reflows the buffer and resizes the scroll area
      // (and, on a row change, the viewport's own height), which clamps the DOM
      // scrollTop inside xterm's synchronous refresh — the refresh reads the
      // already-clamped value, sees it equal to its target, and so leaves
      // `_ignoreNextScrollEvent` unset. The clamped scroll event then arrives
      // after more output has advanced the buffer, and xterm's `_handleScroll`
      // turns the mismatch into a negative `scrollLines()`, setting the
      // buffer's `isUserScrolling` flag. From then on the viewport drifts up a
      // line per new line once the scrollback is full, until it sits at the top
      // of the history. WKWebView delivers that stale event reliably, and fit
      // runs for every mounted terminal (hidden ones included), so a Claude tab
      // that was following the tail when the window, a splitter or the font
      // size changed comes back at the top.
      //
      // Re-assert the position the viewport had (or was following) immediately
      // and across the next two frames, after the stale event and xterm's own
      // refresh have run: at the bottom, snap back to the tail if the buffer
      // split from it; scrolled up, follow the anchored line's new index.
      if (!wasAtBottom) fitGuardUntil = performance.now() + 100;
      const restore = () => {
        if (disposed || restoreEpoch !== fitRestoreEpoch || repaintFlushing) return;
        const b = term.buffer.active;
        if (wasAtBottom) {
          scrollToBottomNow(term);
        } else if (fitAnchorLine && b.type !== 'alternate') {
          const found = findFitAnchorLine(fitAnchorLine);
          // A missing anchor was trimmed out of the scrollback by the resize;
          // the closest surviving content is the new top.
          const target = found < 0 ? 0 : Math.min(found, contentBottomY(term));
          if (b.viewportY !== target) scrollLinesNow(term, target - b.viewportY);
        }
        syncContentBottomHeight(term);
        // A reflow can shift lines under the anchor marker without a scroll;
        // re-derive the follow state (cheap and idempotent).
        syncFollow(false);
      };
      restore();
      restoreFrame = requestAnimationFrame(() => {
        restore();
        if (disposed || restoreEpoch !== fitRestoreEpoch) return;
        restoreFrame = requestAnimationFrame(() => {
          restore();
          if (restoreEpoch !== fitRestoreEpoch) return;
          restoreFrame = undefined;
          fitAnchorLine = null;
        });
      });
    };
    fitRef.current = fit;

    // Covers window resizes, tab switches and sidebar changes. The active tab
    // fits immediately so the grid tracks the drag; hidden tabs wait for the
    // drag to settle — fitting every mounted tab each frame reflows all their
    // scrollbacks for a screen nobody is looking at.
    const onResize = () => {
      if (isActiveRef.current) {
        clearHiddenFitTimer();
        fit();
        return;
      }
      clearHiddenFitTimer();
      hiddenFitTimerRef.current = window.setTimeout(() => {
        hiddenFitTimerRef.current = undefined;
        if (!disposed) fit();
      }, HIDDEN_FIT_DEBOUNCE_MS);
    };
    const observer = new ResizeObserver(onResize);
    observer.observe(container);

    // Live chunks feed the strip mirror too (when one exists or is being
    // created); replay chunks never do — a mirror snapshots the primary's
    // *parsed* screen behind a fence, which already includes every replay
    // byte written before it.
    const feedStrip = (chunk: Uint8Array) => {
      const handle = stripHandleRef.current;
      if (handle) handle.feed(chunk);
      else stripPendingRef.current?.push(chunk);
    };

    // One live unit is either pass-through bytes or a complete DEC
    // synchronized-output frame; either way xterm parses it as a single
    // write, so a repaint never lands on screen half-applied. Follow state,
    // scrollback-clear detection and the mirror all see the same atomic unit.
    const emitLiveUnit = (unit: SyncOutputUnit) => {
      if (disposed) return;
      const { data: chunk, endSeq: seqEnd, done } = unit;
      const clearsScrollback = scanForScrollbackClear(chunk);
      if (repaintAnchor) {
        queueRepaintChunk(chunk, seqEnd, done);
        return;
      }
      if (clearsScrollback) {
        const before = term.buffer.active;
        if (before.type !== 'alternate') {
          if (!isAtBottom(term)) {
            if (performance.now() - lastFitAt <= REPAINT_RESIZE_WINDOW_MS) {
              const anchor = captureContentAnchor(before, before.viewportY, term.rows);
              if (anchor) {
                startRepaintRestore(anchor);
                queueRepaintChunk(chunk, seqEnd, done);
                return;
              }
            }
          } else {
            holdFollowingThroughClear();
          }
        }
      }
      writeTerm(chunk, seqEnd, () => {
        done?.();
        syncContentBottom(term);
        flushEviction();
        syncFollow(chunk.byteLength > 0);
        evaluateStripRef.current();
        if (repaintDetachedHold) scheduleRepaintSettle();
      });
      feedStrip(chunk);
    };
    // Live output is framed before it reaches either screen: TUIs wrap each
    // repaint in ESC[?2026h … ESC[?2026l, but xterm ignores the mode, so a
    // frame split across PTY reads/batches would paint in pieces and flicker.
    const liveFramer = createSyncOutputFramer(emitLiveUnit);

    // Replay whatever the PTY produced before we were listening, then stream.
    // When a pre-reload snapshot was restored, the backend only sends the
    // tail after the snapshot's stream position and it is applied as ordinary
    // continuation output. Otherwise the full ring replays and its shape
    // decides how it may be used (see classifyReplay): plain output
    // reconstructs the screen as-is; a repaint-style TUI ring is executed for
    // its scrollback (the recent conversation stays browsable) and the
    // misaligned visible screen is then cleared with home + ED2, which leaves
    // the scrollback untouched — the TUI's next repaint (spinner tick,
    // keypress, window resize) lands on the empty screen, where its
    // cursor-relative moves clamp to the top and resync; an alt-screen ring
    // is dropped entirely and the app repaints itself.
    const startAttach = (resumeFrom?: number) => {
      void callbacks.current
        .attach(tabId, (chunk, isReplay, done, endSeq) => {
          if (disposed) return;
          if (!isReplay) {
            // Live chunks, fences, and the post-snapshot replay tail. Framing
            // happens first: emitLiveUnit receives whole repaint frames, and
            // xterm invokes the write callback after the unit and everything
            // queued before it has been parsed, so follow state and strip
            // visibility see settled buffer transitions.
            const seqEnd = endSeq ?? parsedSeq + chunk.byteLength;
            liveFramer.push(chunk, seqEnd, done);
            return;
          }
          // The snapshot's seq no longer overlaps the replay ring (or no
          // snapshot existed): fall back to rebuilding from the ring alone.
          if (snapshotActive) {
            snapshotActive = false;
            restoringSnapshot = false;
            term.reset();
            syncContentBottomHeight(term);
            parsedSeq = 0;
          }
          snapshotEligible = true;
          const replayEnd = endSeq ?? parsedSeq + chunk.byteLength;
          switch (classifyReplay(chunk)) {
            case 'alt-screen':
              parsedSeq = replayEnd;
              notifyReady(false);
              return;
            case 'redraw':
              term.write(chunk);
              // Home + ED2: clear the visible screen, keep the replayed
              // history in the scrollback.
              writeTerm('\x1b[H\x1b[2J', replayEnd, () => {
                syncContentBottom(term);
                evaluateStripRef.current();
                notifyReady(false);
              });
              return;
            case 'plain':
              writeTerm(chunk, replayEnd, () => {
                syncContentBottom(term);
                evaluateStripRef.current();
                notifyReady(false);
              });
              return;
          }
        }, resumeFrom, (usedResume) => {
          if (disposed) return;
          // Snapshot markers must bind before the post-snapshot tail is
          // written (the tail may scroll/trim lines); a fallback replay
          // leaves them unbound so navigation locates by text instead.
          notifyReady(usedResume);
        })
        .then((result) => {
          if (disposed) return;
          if (!readyNotified) {
            // An empty/error stream replays nothing, so no handler call to
            // settle on.
            snapshotActive = false;
            restoringSnapshot = false;
            parsedSeq = Math.max(parsedSeq, result?.replayEnd ?? 0);
            snapshotEligible = true;
            notifyReady(false);
          } else if (result?.usedResume && result.replayEnd > parsedSeq) {
            parsedSeq = result.replayEnd;
          }
        });
    };

    if (snapshot) {
      // Write the serialized buffer before fitting or attaching so the first
      // post-reload output lands on the exact screen the user left behind.
      pendingWrites++;
      term.write(snapshot.data, () => {
        pendingWrites--;
        if (disposed) return;
        parsedSeq = snapshot.seq;
        restoringSnapshot = false;
        fit();
        syncContentBottom(term);
        snapshotEligible = true;
        startAttach(snapshot.seq);
      });
    } else {
      fit();
      startAttach();
    }

    return () => {
      disposed = true;
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('beforeunload', onPageHide);
      if (snapshotTimer !== undefined) {
        window.clearTimeout(snapshotTimer);
        snapshotTimer = undefined;
      }
      window.clearTimeout(resizeTimer);
      clearHiddenFitTimer();
      if (restoreFrame !== undefined) cancelAnimationFrame(restoreFrame);
      if (evictionTimer !== undefined) window.clearTimeout(evictionTimer);
      if (noticeTimer !== undefined) window.clearTimeout(noticeTimer);
      cancelClearGuard();
      cancelRepaintSession(false);
      clearRepaintSettle();
      evictionPending = false;
      clearAnchor();
      if (jumpToBottomRef.current === jumpToBottom) jumpToBottomRef.current = null;
      if (sendRef.current === send) sendRef.current = () => {};
      observer.disconnect();
      viewport?.removeEventListener('scroll', onViewportScroll);
      container.removeEventListener('wheel', onUserScrollWheel, { capture: true });
      viewport?.removeEventListener('pointerdown', onUserScrollPointer, { capture: true });
      viewport?.removeEventListener('mousedown', onUserScrollPointer, { capture: true });
      container.removeEventListener('keydown', onUserScrollKeyDown, { capture: true });
      detachTrackpad();
      detachIme();
      detachSmartCopy();
      detachPaste();
      liveFramer.dispose();
      xtversionHandler.dispose();
      callbacks.current.detach(tabId);
      linkProvider.dispose();
      relativeLinks.dispose();
      relativeResolver.dispose();
      linkModifier.dispose();
      if (fitRef.current === fit) fitRef.current = null;
      if (termRef.current === term) termRef.current = null;
      unregisterTerm(tabId, term);
      term.dispose();
    };
  }, [tabId]);

  // A font zoom (View menu) applies to every mounted terminal live. The cell
  // size changed but the container's box did not, so the ResizeObserver stays
  // silent — refit explicitly; fit feeds the debounced PTY resize via the
  // onResize path above. An unmeasurable container is skipped (same guard as
  // the observer's fit); the option is set either way, so the next fit picks
  // it up.
  useEffect(() => {
    const term = termRef.current;
    if (!term || term.options.fontSize === fontSize) return;
    term.options.fontSize = fontSize;
    const container = containerRef.current;
    if (!container || container.offsetWidth < MIN_SIZE || container.offsetHeight < MIN_SIZE) {
      return;
    }
    fitRef.current?.();
  }, [fontSize]);

  // A tab that was hidden gets its box back on activation; ResizeObserver is
  // not guaranteed to fire for a display:none -> block change, so fit directly.
  // Switching tabs must also move the caret, or keystrokes go to the sidebar —
  // unless the switch came from arrow navigation inside the tab list, where
  // focus has to stay on the active row.
  useEffect(() => {
    const container = containerRef.current;
    if (!isActive || !container) return;
    if (hiddenFitTimerRef.current !== undefined) {
      window.clearTimeout(hiddenFitTimerRef.current);
      hiddenFitTimerRef.current = undefined;
    }
    if (container.offsetWidth < MIN_SIZE || container.offsetHeight < MIN_SIZE) return;
    fitRef.current?.();
    const focused = document.activeElement;
    if (!(focused instanceof HTMLElement && focused.closest('.tab-list'))) {
      termRef.current?.focus();
    }
  }, [isActive]);

  // Strip master switch (View ▸ Pinned Input Strip): re-derive visibility.
  // Typing never moves a detached viewport, strip or no strip — Enter and
  // interrupts re-attach explicitly in the send path.
  useEffect(() => {
    evaluateStripRef.current();
  }, [stripEnabled]);

  // The pill sits above the strip while the strip is showing; clear the
  // remembered height when the strip goes away.
  useEffect(() => {
    if (!stripVisible) setStripHeight(0);
  }, [stripVisible]);

  // The strip only exists for the active tab; a switch tears it down (its
  // mirror disposes) and the next scroll-away on the new tab recreates it.
  useEffect(() => {
    evaluateStripRef.current();
  }, [isActive]);

  // ⌘⇧B (View ▸ Focus Input Strip; useTabManager owns the cycle semantics):
  // a nonce bump means "the strip should have the caret now". Pin it visible
  // — even at the bottom, where the bottom-anchored overlay pixel-matches the
  // screen underneath — and focus it, deferring through the handshake when
  // the mirror must be created first.
  useEffect(() => {
    if (stripFocusNonce === 0) return;
    // The nonce is app-wide; every mounted pane sees the bump. Only the
    // active one may act on it — pinning a hidden pane's strip would surface
    // a stuck-visible strip the next time that tab is activated. (The
    // manager enables the feature in the same batch when it was off, so
    // stripEnabledRef is already true here when the cycle means "focus".)
    if (!isActiveRef.current || !stripEnabledRef.current) return;
    stripPinnedRef.current = true;
    evaluateStripRef.current();
    if (stripHandleRef.current) stripHandleRef.current.focus();
    else stripFocusPendingRef.current = true;
  }, [stripFocusNonce]);

  return (
    <div className="terminal-pane">
      <div ref={containerRef} className="terminal-container" />
      {pillVisible && (
        <button
          type="button"
          className="new-output-pill"
          style={{ bottom: (stripVisible ? stripHeight : 0) + 16 }}
          // WKWebView's tap-to-click synthesis intermittently drops the
          // synthesized click; mousedown always arrives.
          onMouseDown={(event) => {
            if (event.button === 0) {
              event.preventDefault();
              onPillClick();
            }
          }}
          onClick={(event) => {
            if (event.detail === 0) onPillClick();
          }}
        >
          New output <span aria-hidden="true">↓</span>
        </button>
      )}
      {historyNoticeVisible && (
        <div className="terminal-notice" role="status">
          Scrollback limit reached — jumped to latest output
        </div>
      )}
      {stripVisible && termRef.current && (
        <InputStrip
          primary={termRef.current}
          fontSize={fontSize}
          send={sendToPty}
          onReady={onStripReady}
          onPinnedChange={onStripPinnedChange}
          onHeightChange={setStripHeight}
          onError={onError}
        />
      )}
    </div>
  );
};

/** Memoized so streaming output in other tabs and splitter drags skip it. */
export const Terminal = React.memo(TerminalImpl);
