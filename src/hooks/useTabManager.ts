import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import {
  TAB_GONE,
  type AttachStreamResponse,
  type FocusTabPayload,
  type MenuShortcutPayload,
  type PromptReadyPayload,
  type PtyOutputPayload,
  type SessionBoundPayload,
  type SessionHistory,
  type Tab,
  type TabCwdPayload,
  type TabExitPayload,
  type TabFlashPayload,
  type TabNotice,
  type TabAnswer,
  type TabResponse,
  type TabStatus,
  type TabStatusPayload,
  type TabTitlePayload,
  type TabWaitingPayload,
} from '../types';
import { base64ToBytes, bytesToBase64 } from '../lib/base64';
import { loadBool, loadNumber, saveBool, saveNumber } from '../lib/prefs';
import { getTerm, onTermReady } from '../lib/termRegistry';
import { clearTermSnapshot, pruneTermSnapshots } from '../lib/termSnapshot';
import {
  clearPersistedTimeline,
  loadAllPersistedTimelines,
  prunePersistedTimelines,
  savePersistedTimeline,
} from '../lib/timelineStore';
import { scrollLinesNow, scrollToBottomNow, scrollToTopNow } from '../lib/termScroll';
import { TERM_THEME, describeError } from '../lib/termInput';
import {
  displayOrder,
  historyEvents,
  MAX_TIMELINE_EVENTS,
  stampQueuedStarts,
  startQueuedTurn,
  TimelineTracker,
  type TimelineEvent,
} from '../lib/timeline';
import type { IDecoration, IMarker, Terminal as XTerm } from '@xterm/xterm';

/** `isReplay` marks the attach-time ring replay, as opposed to live output.
 * `done` rides on fence writes (see the tab-status listener): xterm invokes it
 * once that write — and everything queued before it — has been parsed. */
export interface AttachStreamResult {
  replayEnd: number;
  /** True when the attach resumed from the renderer's snapshot position and
   *  only streamed the bytes after it (instead of sending the full ring). */
  usedResume: boolean;
}

type OutputHandler = (
  chunk: Uint8Array,
  isReplay?: boolean,
  done?: () => void,
  endSeq?: number
) => void;

/** Internal sink: a live chunk plus its absolute position in the byte stream.
 * An empty chunk with `done` set is a fence: no bytes, just a callback ordered
 * behind every write queued before it. */
type StreamSink = (chunk: Uint8Array, seq: number, done?: () => void) => void;

/** Zero-length chunk used to queue a marker-registration fence. */
const FENCE = new Uint8Array(0);

/** How long the jumped-to terminal line stays highlighted. */
const HIGHLIGHT_MS = 1200;
/** Same color as xterm's selectionBackground (Catppuccin surface2, translucent). */
const HIGHLIGHT_COLOR = TERM_THEME.selectionBackground;

/** Terminal font size preference (View ▸ Zoom In / Zoom Out / Actual Size),
 * shared by every terminal and persisted across restarts. */
const FONT_SIZE_KEY = 'clitab.terminalFontSize';
const FONT_SIZE_DEFAULT = 14;
const FONT_SIZE_MIN = 10;
const FONT_SIZE_MAX = 24;

/** Pinned input strip master switch (View ▸ Pinned Input Strip), persisted
 * across restarts. The native menu checkbox mirrors this value. */
const INPUT_STRIP_KEY = 'clitab.inputStripEnabled';

function toTab(response: TabResponse): Tab {
  return { ...response, flashing: false };
}

/** Payload-equality helpers: a re-sent snapshot must keep the tab object (and
 * therefore skip the re-render) instead of allocating a fresh one. */
function sameStatus(a: TabStatus | null, b: TabStatus | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'thinking': {
      const other = b as Extract<TabStatus, { kind: 'thinking' }>;
      return (
        a.since === other.since &&
        a.msg === other.msg &&
        a.auto === other.auto &&
        a.system === other.system
      );
    }
    case 'tool': {
      const other = b as Extract<TabStatus, { kind: 'tool' }>;
      return a.name === other.name && a.since === other.since;
    }
    case 'done': {
      const other = b as Extract<TabStatus, { kind: 'done' }>;
      return a.duration === other.duration && a.at === other.at;
    }
  }
}

function sameNotice(a: TabNotice | null, b: TabNotice | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.msg === b.msg && a.at === b.at;
}

export interface TabManagerState {
  tabs: Tab[];
  /** The same tabs in pane mount order. Terminal panes render from this list
   * so a sidebar reorder never moves their DOM — see `paneIds`. */
  panes: Tab[];
  activeTabId: string | null;
  error: string | null;
  dismissError: () => void;
  /** Show a user-facing error in the app banner (e.g. a failed paste). */
  reportError: (message: string) => void;
  createTab: () => Promise<void>;
  closeTab: (tabId: string) => Promise<void>;
  closeActiveTab: () => Promise<void>;
  switchTab: (tabId: string) => void;
  selectTabByIndex: (index: number) => void;
  /** Ctrl+Tab / Ctrl+Shift+Tab: move `step` tabs from the active one, wrapping
   * at both ends. Arriving this way counts as reading the tab, so its waiting
   * marker is cleared (locally and in the backend registry). */
  cycleTab: (step: number) => void;
  /** Move a tab to `toIndex` (remove-then-insert). Local order updates
   * immediately; `persist` also writes the arrangement to the registry, so a
   * webview reload restores the user's order. */
  reorderTab: (tabId: string, toIndex: number, persist?: boolean) => void;
  /** Subscribe `handler` to a tab's output, after replaying what it missed.
   *  `resumeFrom` is the stream position captured by a restored terminal
   *  snapshot: when the backend ring still covers it, only the tail after it
   *  is delivered (as continuation output) instead of a full replay. */
  attachTab: (
    tabId: string,
    handler: OutputHandler,
    resumeFrom?: number,
    onDecision?: (usedResume: boolean) => void
  ) => Promise<AttachStreamResult>;
  detachTab: (tabId: string) => void;
  writeInput: (tabId: string, data: Uint8Array) => Promise<void>;
  resizePty: (tabId: string, rows: number, cols: number) => Promise<void>;
  /** ⌘F find bar for the active terminal: 0 = closed; each increment (from
   * the `find` menu shortcut) is a fresh open/refocus request. Renderer-only,
   * like the timeline. */
  searchNonce: number;
  closeSearch: () => void;
  /** xterm font size shared by every terminal (View ▸ Zoom, persisted). */
  terminalFontSize: number;
  /** Pinned input strip master switch (View ▸ Pinned Input Strip, persisted). */
  inputStripEnabled: boolean;
  /** ⌘⇧B focus request for the active tab's strip; each increment is a
   * fresh pin-and-focus request. Renderer-only, like searchNonce. */
  inputStripFocusNonce: number;
  /** Per-tab timeline of key hook-protocol events (renderer-only history). */
  timelines: Record<string, TimelineEvent[]>;
  /** Scroll the tab's terminal to a timeline event and highlight the line. */
  navigateToEvent: (tabId: string, eventId: number) => void;
}

export function useTabManager(): TabManagerState {
  const [tabs, setTabs] = useState<Tab[]>([]);
  // Tab ids in pane mount order — appended/removed alongside `tabs`, but
  // NEVER reordered. React moves keyed DOM nodes when a list's order changes,
  // and detaching a scrolled `.xterm-viewport` resets its scrollTop: a sidebar
  // drag would silently rewind every moved terminal to the top on its next
  // wheel scroll (xterm's wheel handler works off scrollTop). Panes are an
  // absolute-positioned stack where DOM order is invisible, so they render in
  // this stable order while `tabs` alone carries the user's arrangement.
  const [paneIds, setPaneIds] = useState<string[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [searchNonce, setSearchNonce] = useState(0);
  const [terminalFontSize, setTerminalFontSize] = useState(() =>
    loadNumber(FONT_SIZE_KEY, FONT_SIZE_MIN, FONT_SIZE_MAX, FONT_SIZE_DEFAULT)
  );
  const [timelines, setTimelines] = useState<Record<string, TimelineEvent[]>>({});
  const [inputStripEnabled, setInputStripEnabled] = useState(() =>
    loadBool(INPUT_STRIP_KEY, true)
  );
  const [inputStripFocusNonce, setInputStripFocusNonce] = useState(0);
  const inputStripEnabledRef = useRef(inputStripEnabled);
  inputStripEnabledRef.current = inputStripEnabled;

  // Timeline transition detection is per-tab stateful. Markers bind an event
  // to its terminal line; they are mutable xterm objects, so they live in a
  // ref (tabId → eventId → marker), never in state.
  const trackers = useRef(new Map<string, TimelineTracker>());
  const markers = useRef(new Map<string, Map<number, IMarker>>());
  // Restored timeline markers: eventId → persisted offset from the cursor
  // line, plus the terminal each tab's markers were bound to (so a StrictMode
  // remount rebinds against the replacement xterm instance).
  const restoredOffsets = useRef(new Map<string, Map<number, number>>());
  const boundTerms = useRef(new Map<string, XTerm>());
  const readyUnsubs = useRef(new Map<string, () => void>());
  // Restored tabs whose lazy resume/history load has already been triggered:
  // first focus fires it exactly once per app run (and guards the double
  // invoke of dev-mode StrictMode).
  const resumedTabs = useRef(new Set<string>());
  // Session ids whose transcript history is already merged into the tab's
  // timeline (in flight or done): each session's rows load exactly once, so
  // a `/resume` back to an earlier session never prepends duplicates.
  // Persisted alongside the events so a webview reload keeps the guard.
  const historySids = useRef(new Map<string, Set<string>>());
  // Mirror of the timelines state so navigateToEvent can look up sibling
  // events without joining the callback's dependency list.
  const timelinesRef = useRef(timelines);
  timelinesRef.current = timelines;
  // The one highlight decoration currently on screen, its expiry timer, and
  // the throwaway marker it rides on (disposed together with it).
  const highlight = useRef<{ decoration: IDecoration; owned: IMarker; timer: number } | null>(
    null
  );

  // Output handlers live in a ref: putting them in state would re-subscribe the
  // PTY listener on every tab mount, and the gap between unsubscribing the old
  // listener and subscribing the new one would silently drop terminal output.
  const handlers = useRef(new Map<string, StreamSink>());

  // Defense in depth: whatever sets activeTabId, the UI must never point at a
  // tab that is gone — a ghost active id blanks the tab bar and terminal.
  // (null stays null: "no tabs" is a legal state, not a ghost.)
  const safeActiveTabId =
    activeTabId !== null && !tabs.some((tab) => tab.id === activeTabId)
      ? tabs[0]?.id ?? null
      : activeTabId;

  // Mirrors for use inside async callbacks and event listeners, which otherwise
  // see the values captured when they were created.
  const tabsRef = useRef<Tab[]>([]);
  const activeTabRef = useRef<string | null>(null);
  tabsRef.current = tabs;
  activeTabRef.current = safeActiveTabId;

  // The pane list rebuilt from the mount-order ids: its *order* comes from
  // paneIds alone, which is what keeps reorder out of the pane DOM.
  const panes = useMemo(() => {
    const byId = new Map(tabs.map((tab) => [tab.id, tab]));
    return paneIds.flatMap((id) => {
      const tab = byId.get(id);
      return tab ? [tab] : [];
    });
  }, [paneIds, tabs]);

  // Resolves once the `pty-output` listener is live: a tab may only ask for its
  // replay after that, or the replay and the live stream would interleave.
  const outputReady = useMemo(() => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }, []);

  /** Persist every tab's event list and current marker anchors. Markers are
   *  stored as offsets from the cursor line so a snapshot with trimmed
   *  scrollback still rebinds them onto the right rows. */
  const persistTimelinesNow = useCallback(() => {
    for (const [tabId, events] of Object.entries(timelinesRef.current)) {
      if (events.length === 0) continue;
      const markerMap = markers.current.get(tabId);
      const term = getTerm(tabId);
      const cursorLine = term ? term.buffer.active.baseY + term.buffer.active.cursorY : null;
      const restored = restoredOffsets.current.get(tabId);
      const lines: Record<string, number> = {};
      for (const ev of events) {
        if (ev.historical || ev.id <= 0) continue;
        const marker = markerMap?.get(ev.id);
        if (marker && !marker.isDisposed && cursorLine !== null) {
          lines[String(ev.id)] = marker.line - cursorLine;
        } else {
          // Before the terminal rebinds (reload: the state effect runs first),
          // the previously saved offset is still the right anchor — keep it
          // instead of overwriting the store with an empty table.
          const offset = restored?.get(ev.id);
          if (offset !== undefined) lines[String(ev.id)] = offset;
        }
      }
      const sids = historySids.current.get(tabId);
      savePersistedTimeline(tabId, {
        events,
        lines,
        historySids: sids && sids.size > 0 ? [...sids] : undefined,
      });
    }
  }, []);

  const bindRestoredMarkers = useCallback(
    (tabId: string, term: XTerm, snapshotRestored: boolean) => {
      if (boundTerms.current.get(tabId) === term) return;
      boundTerms.current.set(tabId, term);
      const offsets = restoredOffsets.current.get(tabId);
      if (!offsets) return;
      if (snapshotRestored) {
        // Rebuilt from replay bytes has no valid old line numbers: leave the
        // markers unbound; navigation falls back to locating the event text.
        const markerMap = new Map<number, IMarker>();
        markers.current.set(tabId, markerMap);
        const buffer = term.buffer.active;
        const cursorLine = buffer.baseY + buffer.cursorY;
        for (const [eventId, offset] of offsets) {
          const line = cursorLine + offset;
          if (line < 0 || line >= buffer.length) continue;
          const marker = term.registerMarker(offset);
          if (marker) markerMap.set(eventId, marker);
        }
      }
      persistTimelinesNow();
    },
    [persistTimelinesNow]
  );

  const subscribeRestoredMarkers = useCallback(
    (tabId: string) => {
      if (readyUnsubs.current.has(tabId)) return;
      const unsub = onTermReady(tabId, ({ term, snapshotRestored }) => {
        bindRestoredMarkers(tabId, term, snapshotRestored);
      });
      readyUnsubs.current.set(tabId, unsub);
    },
    [bindRestoredMarkers]
  );

  useEffect(() => {
    persistTimelinesNow();
  }, [timelines, persistTimelinesNow]);

  useEffect(() => {
    const persist = () => persistTimelinesNow();
    window.addEventListener('pagehide', persist);
    window.addEventListener('beforeunload', persist);
    return () => {
      window.removeEventListener('pagehide', persist);
      window.removeEventListener('beforeunload', persist);
    };
  }, [persistTimelinesNow]);

  // Prepend a session's transcript rows (prompts and AskUserQuestion answers)
  // as history. Triggered by every resume path: restored tabs (maybeResume),
  // a manual `--resume <sid>` launch and in-TUI `/resume` (session-bound).
  // Each sid loads exactly once per tab; rows already represented by a live
  // event (same kind + text) are skipped so a mid-run resume never doubles
  // them. Historical rows have negative ids and no markers; navigation
  // locates their text in the terminal buffer at click time.
  const loadSessionHistory = useCallback(
    async (tabId: string) => {
      let history: SessionHistory;
      try {
        history = await invoke<SessionHistory>('session_history', { tabId });
      } catch (err) {
        // TAB_GONE (the tab closed mid-load) or any backend failure: history
        // is best-effort and must never surface an error banner.
        console.debug('session_history failed:', describeError(err));
        return;
      }
      const { sid, prompts } = history;
      if (!sid || prompts.length === 0) return;
      let sids = historySids.current.get(tabId);
      if (!sids) {
        sids = new Set();
        historySids.current.set(tabId, sids);
      }
      if (sids.has(sid)) return;
      const hadGuard = sids.size > 0;
      // Mark in flight before the state update: concurrent triggers
      // (StrictMode double invoke, session-bound racing maybeResume) must
      // not prepend the same session twice.
      sids.add(sid);
      setTimelines((prev) => {
        const existing = prev[tabId] ?? [];
        // Legacy persisted timelines (pre historySids) already hold history
        // rows with no sid attribution — reloading would double them.
        if (!hadGuard && existing.some((e) => e.historical)) return prev;
        const liveKeys = new Set(
          existing
            .filter((e) => !e.historical && e.msg)
            .map((e) => `${e.kind}\u0000${e.msg}`)
        );
        const fresh = prompts.filter((p) => {
          const kind = p.kind === 'answer' ? 'answer' : 'turn-start';
          return !liveKeys.has(`${kind}\u0000${p.msg}`);
        });
        if (fresh.length === 0) return prev;
        let floor = 0;
        for (const e of existing) if (e.id < floor) floor = e.id;
        const merged = [...historyEvents(fresh, floor), ...existing];
        if (merged.length <= MAX_TIMELINE_EVENTS) return { ...prev, [tabId]: merged };
        return { ...prev, [tabId]: merged.slice(-MAX_TIMELINE_EVENTS) };
      });
      // The state effect persists on commit; this covers the no-change paths
      // (everything deduped) so the sid guard still reaches sessionStorage.
      window.setTimeout(() => persistTimelinesNow(), 0);
    },
    [persistTimelinesNow]
  );

  // First focus of a restored tab (spec Q4's lazy path): issue its pending
  // resume, then load the transcript history. The startup-restored active
  // tab was already resumed by the backend — its payload arrives with
  // pendingResume false and restoredSession true, so only the history load
  // remains. Non-restored tabs are a no-op.
  const maybeResume = useCallback(
    (tab: Tab) => {
      if (!tab.pendingResume && !tab.restoredSession) return;
      if (resumedTabs.current.has(tab.id)) return;
      resumedTabs.current.add(tab.id);
      if (tab.pendingResume) {
        invoke('resume_tab', { tabId: tab.id })
          .then(() => loadSessionHistory(tab.id))
          .catch((err) => console.debug('resume_tab failed:', describeError(err)));
      } else {
        void loadSessionHistory(tab.id);
      }
    },
    [loadSessionHistory]
  );

  // Whatever path focuses a tab — switchTab, list_tabs, tab-created, or the
  // auto-focus after a close/exit — a restored tab owes its lazy resume and
  // history load on first activation. Keyed on the active id so the
  // close/exit path (which sets activeTabId directly) is covered too;
  // maybeResume's resumedTabs guard keeps it exactly-once.
  useEffect(() => {
    if (!safeActiveTabId) return;
    const tab = tabsRef.current.find((t) => t.id === safeActiveTabId);
    if (tab) maybeResume(tab);
  }, [safeActiveTabId, maybeResume]);

  const abandonTab = useCallback((tabId: string) => {
    handlers.current.delete(tabId);
    trackers.current.delete(tabId);
    // The tab's markers die with its terminal instance.
    markers.current.delete(tabId);
    restoredOffsets.current.delete(tabId);
    boundTerms.current.delete(tabId);
    readyUnsubs.current.get(tabId)?.();
    readyUnsubs.current.delete(tabId);
    clearPersistedTimeline(tabId);
    clearTermSnapshot(tabId);
    resumedTabs.current.delete(tabId);
    historySids.current.delete(tabId);
    setTimelines((prev) => {
      const { [tabId]: _dropped, ...rest } = prev;
      return rest;
    });
    setPaneIds((prev) => prev.filter((id) => id !== tabId));
    // All tab-list math happens inside the setTabs updater: two tab-exit
    // events landing in one React batch would each read the same stale
    // tabsRef snapshot, and the second setTabs would resurrect the first
    // removal. Queued updaters run against the latest state instead. The
    // nested setActiveTabId is a same-component render-phase update and
    // idempotent, so StrictMode's double invoke is safe.
    setTabs((prev) => {
      const closedIndex = prev.findIndex((tab) => tab.id === tabId);
      if (closedIndex === -1) return prev;
      const remaining = prev.filter((tab) => tab.id !== tabId);
      setActiveTabId((current) => {
        if (current !== tabId) return current;
        // Focus the tab that took the closed one's slot.
        const next = remaining[Math.min(closedIndex, remaining.length - 1)];
        return next?.id ?? null;
      });
      return remaining;
    });
  }, []);

  // Merge a backend-created tab into the local mirrors. A `list_tabs`
  // snapshot taken after the tab existed can already contain it; appending
  // again would mount two views for one PTY, so both mirrors id-dedup.
  const upsertTab = useCallback((created: Tab) => {
    setTabs((prev) =>
      prev.some((tab) => tab.id === created.id)
        ? prev.map((tab) => (tab.id === created.id ? created : tab))
        : [...prev, created]
    );
    setPaneIds((prev) => (prev.includes(created.id) ? prev : [...prev, created.id]));
  }, []);

  const createTab = useCallback(async () => {
    try {
      // Inherit the working directory of whichever tab is active *at this
      // moment* (after a close, that is the tab which took its place); the
      // backend validates the path and falls back to home if it is gone.
      const active = tabsRef.current.find((tab) => tab.id === activeTabRef.current);
      const created = toTab(await invoke<TabResponse>('create_tab', { cwd: active?.cwd ?? null }));
      upsertTab(created);
      setActiveTabId(created.id);
      setError(null);
    } catch (err) {
      report(setError, 'Could not open a new tab', err);
    }
  }, [upsertTab]);

  const closeTab = useCallback(
    async (tabId: string) => {
      try {
        // Only ask when something is actually still running in the tab.
        if (await invoke<boolean>('has_active_process', { tabId })) {
          const { ask } = await import('@tauri-apps/plugin-dialog');
          const confirmed = await ask('This terminal is still running a process. Close it anyway?', {
            title: 'Close terminal',
            kind: 'warning',
          });
          if (!confirmed) return;
        }
        await invoke('close_tab', { tabId });
        abandonTab(tabId);
      } catch (err) {
        const message = describeError(err);
        if (message.startsWith(TAB_GONE)) {
          // The shell exited on its own a moment ago; the tab is already gone
          // on the backend, so drop it locally instead of showing an error.
          abandonTab(tabId);
        } else {
          report(setError, 'Could not close the tab', err);
        }
      }
    },
    [abandonTab]
  );

  const closeActiveTab = useCallback(async () => {
    const tabId = activeTabRef.current;
    if (tabId) await closeTab(tabId);
  }, [closeTab]);

  const switchTab = useCallback((tabId: string) => {
    setActiveTabId(tabId);
    // Seeing the tab acknowledges its notification: clear it here and in the
    // registry, so a webview reload cannot resurrect an already-seen notice.
    if (tabsRef.current.some((tab) => tab.id === tabId && tab.notice)) {
      void invoke('ack_tab_notice', { tabId }).catch(() => {
        /* the tab may already be gone */
      });
    }
    setTabs((prev) => {
      const target = prev.find((tab) => tab.id === tabId);
      if (!target || (!target.flashing && !target.notice)) return prev;
      return prev.map((tab) => (tab.id === tabId ? { ...tab, flashing: false, notice: null } : tab));
    });
    // Report the new active tab to the backend — the snapshot's active index
    // decides which tab auto-resumes at the next launch.
    void invoke('set_active_tab', { tabId }).catch(() => {
      /* the tab may already be gone */
    });
    // First activation of a restored tab: lazy resume + history load.
    const switched = tabsRef.current.find((tab) => tab.id === tabId);
    if (switched) maybeResume(switched);
  }, [maybeResume]);

  const selectTabByIndex = useCallback(
    (index: number) => {
      const tab = tabsRef.current[index];
      if (tab) switchTab(tab.id);
    },
    [switchTab]
  );

  // Ctrl+Tab / Ctrl+Shift+Tab: next / previous tab, wrapping at both ends.
  // Landing on a tab this way means the user read it, so its waiting marker
  // goes out — here and in the registry, which owns the Dock badge. A lone
  // tab is a no-op: nothing to switch to, nothing to acknowledge.
  const cycleTab = useCallback(
    (step: number) => {
      const list = tabsRef.current;
      const active = list.findIndex((tab) => tab.id === activeTabRef.current);
      if (active === -1) return;
      const target = list[(active + step + list.length) % list.length];
      if (!target || target.id === activeTabRef.current) return;
      switchTab(target.id);
      if (!target.waiting) return;
      void invoke('ack_tab_waiting', { tabId: target.id }).catch(() => {
        /* the tab may already be gone */
      });
      setTabs((prev) =>
        prev.map((tab) => (tab.id === target.id ? { ...tab, waiting: false } : tab))
      );
    },
    [switchTab]
  );

  // Drag-reorder: called per hover change during the drag (local move only)
  // and once on drop with persist. The move mirrors the backend's
  // Registry::reorder — remove-then-insert at the clamped index — so both
  // sides converge on one order, and the registry's order wins on reload.
  const reorderTab = useCallback((tabId: string, toIndex: number, persist = false) => {
    setTabs((prev) => {
      const moved = prev.find((tab) => tab.id === tabId);
      if (!moved) return prev;
      const from = prev.indexOf(moved);
      const target = Math.max(0, Math.min(toIndex, prev.length - 1));
      // Unchanged: keep the array identity so a hover move that crosses no
      // midpoint does not re-render the list.
      if (target === from) return prev;
      const next = prev.filter((tab) => tab.id !== tabId);
      next.splice(target, 0, moved);
      return next;
    });
    // Outside the updater: StrictMode invokes updaters twice, and an IPC side
    // effect must not ride along. The backend clamps toIndex to its own list.
    if (persist) {
      void invoke('reorder_tab', { tabId, toIndex }).catch(() => {
        /* the tab may have exited mid-drag; its registry move is moot */
      });
    }
  }, []);

  // ⌘J: triage. Round-robin from the tab *after* the active one; the active
  // tab is never a target (you are already looking at it). An empty queue
  // does nothing at all — no focus change, no toast.
  const jumpToNextWaiting = useCallback(() => {
    const list = tabsRef.current;
    const active = list.findIndex((tab) => tab.id === activeTabRef.current);
    for (let step = 1; step < list.length; step++) {
      const candidate = list[(active + step + list.length) % list.length];
      if (candidate?.waiting) {
        switchTab(candidate.id);
        return;
      }
    }
  }, [switchTab]);

  // ⌘F: every press is a fresh search — incrementing the nonce opens the bar
  // and, when it is already open, tells SearchBar to reset and refocus.
  const openSearch = useCallback(() => setSearchNonce((n) => n + 1), []);
  const closeSearch = useCallback(() => setSearchNonce(0), []);

  // ⌘=/⌘−/⌘0 (View menu): the zoom applies to every mounted terminal at
  // once. Computed from a ref mirror, not the state updater, so consecutive
  // zooms inside one render batch (key repeat outpaces re-renders) each move
  // one step; persisted on every accepted change.
  const fontSizeRef = useRef(terminalFontSize);
  fontSizeRef.current = terminalFontSize;
  const zoomTerminalFont = useCallback((delta: number) => {
    const next = Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, fontSizeRef.current + delta));
    if (next === fontSizeRef.current) return;
    fontSizeRef.current = next;
    setTerminalFontSize(next);
    saveNumber(FONT_SIZE_KEY, next);
  }, []);
  const resetTerminalFont = useCallback(() => {
    if (fontSizeRef.current === FONT_SIZE_DEFAULT) return;
    fontSizeRef.current = FONT_SIZE_DEFAULT;
    setTerminalFontSize(FONT_SIZE_DEFAULT);
    saveNumber(FONT_SIZE_KEY, FONT_SIZE_DEFAULT);
  }, []);

  // The caret target when focus must leave the strip: the active tab's main
  // terminal. Class-scoped so the strip's own mirror textarea (also inside
  // the panel) can never match — the terminal container is the panel's first
  // child, the strip its last.
  const focusActiveTerminal = useCallback(() => {
    const tabId = activeTabRef.current;
    if (!tabId) return;
    document
      .getElementById(`panel-${tabId}`)
      ?.querySelector<HTMLElement>('.terminal-container .xterm-helper-textarea')
      ?.focus();
  }, []);

  const applyInputStripEnabled = useCallback((enabled: boolean) => {
    inputStripEnabledRef.current = enabled;
    setInputStripEnabled(enabled);
    saveBool(INPUT_STRIP_KEY, enabled);
    // The native checkbox cannot read the renderer's persisted pref; sync it
    // on every change (and at startup), which also heals the auto-toggle
    // macOS applies when a checkbox item is clicked.
    void invoke('set_input_strip_checked', { enabled }).catch(() => {});
  }, []);

  // View ▸ Pinned Input Strip: the pure on/off switch.
  const toggleInputStrip = useCallback(() => {
    const next = !inputStripEnabledRef.current;
    applyInputStripEnabled(next);
    // Never leave the caret inside a strip that is going away.
    if (!next) focusActiveTerminal();
  }, [applyInputStripEnabled, focusActiveTerminal]);

  // ⌘⇧B (View ▸ Focus Input Strip): the context-dependent cycle — disabled →
  // enable and focus; focus already in the strip → hand it back to the
  // terminal; otherwise → focus the strip (pinned visible even at the
  // bottom, where the overlay pixel-matches the screen underneath).
  const cycleInputStripFocus = useCallback(() => {
    if (!inputStripEnabledRef.current) applyInputStripEnabled(true);
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.closest('.input-strip')) {
      focusActiveTerminal();
      return;
    }
    setInputStripFocusNonce((n) => n + 1);
  }, [applyInputStripEnabled, focusActiveTerminal]);

  // View ▸ Scroll to Top / Scroll to Bottom (⌘↑ / ⌘↓): jump the active
  // tab's viewport to either end of its scrollback. Alternate-screen apps
  // own their screen and have no history to jump through. A focused input
  // strip hands the caret back first, so scrolling to the bottom returns to
  // the live terminal instead of leaving the strip pinned over it.
  const scrollActiveTerminal = useCallback(
    (edge: 'top' | 'bottom') => {
      const tabId = activeTabRef.current;
      if (!tabId) return;
      const term = getTerm(tabId);
      if (!term || term.buffer.active.type === 'alternate') return;
      const active = document.activeElement;
      if (active instanceof HTMLElement && active.closest('.input-strip')) {
        focusActiveTerminal();
      }
      if (edge === 'top') scrollToTopNow(term);
      else scrollToBottomNow(term);
    },
    [focusActiveTerminal]
  );

  const attachTab = useCallback(
    async (
      tabId: string,
      handler: OutputHandler,
      resumeFrom?: number,
      onDecision?: (usedResume: boolean) => void
    ): Promise<AttachStreamResult> => {
      // Anything arriving while we catch up is queued, so the replay is always
      // written before the live stream instead of being interleaved with it.
      let live = false;
      const queued: { chunk: Uint8Array; seq: number; done?: () => void }[] = [];
      const subscription: StreamSink = (chunk, seq, done) => {
        if (live) handler(chunk, false, done, seq + chunk.byteLength);
        else queued.push({ chunk, seq, done });
      };
      handlers.current.set(tabId, subscription);

      // Stream position the replay covers up to; queued chunks below it were
      // already written by the replay and must not be written twice.
      let replayEnd = 0;
      let usedResume = false;
      let decided = false;
      try {
        await outputReady.promise;
        // If the view was remounted while we were waiting (React does this in
        // dev), the newer attach must take the replay; consuming it here would
        // hand the shell's first screen to a disposed terminal.
        if (handlers.current.get(tabId) !== subscription) {
          return { replayEnd, usedResume };
        }

        // Everything the PTY produced so far, oldest first; live chunks follow.
        const response = await invoke<AttachStreamResponse>('attach_stream', { tabId });
        replayEnd = response.replayEnd;
        const bytes = base64ToBytes(response.data);
        const replayStart = replayEnd - bytes.length;
        const canResume =
          resumeFrom !== undefined &&
          resumeFrom >= replayStart &&
          resumeFrom <= replayEnd;
        usedResume = canResume;
        decided = true;
        // Tell the terminal whether its restored snapshot will be continued
        // or thrown away before any replay bytes are queued: timeline markers
        // must bind to the snapshot before the tail can move the cursor.
        onDecision?.(canResume);
        if (canResume) {
          // The restored snapshot already reflects everything up to
          // `resumeFrom`; send only what the ring kept after it as ordinary
          // continuation output so the TUI is never replayed/cleared.
          const tail = bytes.subarray(resumeFrom - replayStart);
          if (tail.length > 0) handler(tail, false, undefined, replayEnd);
        } else if (bytes.length > 0) {
          handler(bytes, true, undefined, replayEnd);
        }
      } catch (err) {
        // The tab can legitimately disappear while we are attaching to it
        // (open then immediately close); anything else is worth showing.
        const message = describeError(err);
        if (message.startsWith(TAB_GONE)) {
          console.debug('attach skipped, tab already closed:', message);
        } else {
          report(setError, 'Could not attach to the terminal', err);
        }
      } finally {
        live = true;
        if (!decided && handlers.current.get(tabId) === subscription) {
          onDecision?.(false);
        }
      }

      for (const { chunk, seq, done } of queued) {
        if (done) {
          // Fence: carries no bytes, so there is nothing to dedup — forward
          // as-is to keep its callback ordered behind the writes queued
          // before it (the replay and any live chunks already drained).
          handler(chunk, false, done);
        } else if (seq >= replayEnd) {
          handler(chunk, false, done, seq + chunk.length);
        } else if (seq + chunk.length > replayEnd) {
          // Straddles the boundary: the replay already showed the head.
          handler(chunk.subarray(replayEnd - seq), false, done, seq + chunk.length);
        }
        // Else the replay covered the whole chunk; drop it.
      }
      queued.length = 0;
      return { replayEnd, usedResume };
    },
    [outputReady]
  );

  const detachTab = useCallback((tabId: string) => {
    handlers.current.delete(tabId);
    // Tell the backend to stop emitting into a handler that no longer exists.
    void invoke('detach_tab', { tabId }).catch(() => {
      /* the tab may already be gone */
    });
  }, []);

  const writeInput = useCallback(async (tabId: string, data: Uint8Array) => {
    try {
      await invoke('pty_input', { tabId, data: bytesToBase64(data) });
      // Typing acknowledges the ring, like switchTab does: stop the flash
      // (the backend clears the waiting dot and the notice on the same
      // signal). Returning `prev` unchanged keeps ordinary keystrokes — the
      // tab is almost never flashing — out of React's re-render path.
      setTabs((prev) => {
        if (!prev.some((tab) => tab.id === tabId && tab.flashing)) return prev;
        return prev.map((tab) => (tab.id === tabId ? { ...tab, flashing: false } : tab));
      });
    } catch (err) {
      // Typing into a tab that just closed is normal; keep it quiet.
      console.debug('pty_input failed:', describeError(err));
    }
  }, []);

  const resizePty = useCallback(async (tabId: string, rows: number, cols: number) => {
    try {
      await invoke('resize_pty', { tabId, rows, cols });
    } catch (err) {
      console.debug('resize_pty failed:', describeError(err));
    }
  }, []);

  const navigateToEvent = useCallback((tabId: string, eventId: number) => {
    const term = getTerm(tabId);
    if (!term) return;
    const events = timelinesRef.current[tabId] ?? [];
    const ev = events.find((e) => e.id === eventId);
    let line: number;
    if (!ev) return;
    if (ev.historical) {
      // Restored-session history rows have no marker: the scrollback they
      // belonged to died with the previous run. The resumed TUI repaints the
      // transcript, so locate the entry in the buffer at click time.
      const located = locateEventLine(term, ev, events);
      if (located === null) return;
      line = located;
    } else {
      const marker = markers.current.get(tabId)?.get(eventId);
      if (marker && !marker.isDisposed) {
        // Markers are registered when the event's OSC arrives, but ink can
        // rewrite the anchored line afterwards: a prompt queued mid-turn fires
        // its OSC at queue time, anchoring on the transient queue display (the
        // real transcript entry is committed only when the previous turn stops,
        // arbitrarily later). By click time everything has settled, so relocate
        // here: a turn-start jumps to where its prompt text actually lives.
        line = marker.line;
        if (ev.kind === 'turn-start') {
          line = relocatePromptLine(term, marker.line, ev.msg) ?? line;
        }
      } else {
        // The marker is gone (trimmed scrollback or a replay-rebuilt buffer):
        // fall back to locating the event's text in the terminal buffer. If
        // the text is gone too, there is nothing to jump to — no-op.
        const located = locateEventLine(term, ev, events);
        if (located === null) return;
        line = located;
      }
    }
    // Center the target line in the viewport when the buffer allows, so the
    // user sees context above and below it (scrollToLine would pin it to the
    // top edge). Clamped at both ends: near the buffer start or end the
    // viewport just rests at the nearest valid position.
    const buffer = term.buffer.active;
    const centered = Math.min(
      Math.max(0, line - Math.floor(term.rows / 2)),
      Math.max(0, buffer.length - term.rows)
    );
    scrollLinesNow(term, centered - buffer.viewportY);

    // Replace a still-showing highlight from a previous jump, so rapid clicks
    // never leave ghost decorations or timers behind.
    if (highlight.current) {
      window.clearTimeout(highlight.current.timer);
      highlight.current.decoration.dispose();
      highlight.current.owned.dispose();
      highlight.current = null;
    }
    // The decoration rides a throwaway marker so it lands on the relocated
    // line even when the event's own marker names a rewritten one.
    const owned = term.registerMarker(line - (buffer.baseY + buffer.cursorY));
    if (!owned) return;
    const decoration = term.registerDecoration({
      marker: owned,
      width: term.cols,
      height: 1,
      backgroundColor: HIGHLIGHT_COLOR,
    });
    if (!decoration) {
      owned.dispose();
      return;
    }
    highlight.current = {
      decoration,
      owned,
      timer: window.setTimeout(() => {
        decoration.dispose();
        owned.dispose();
        if (highlight.current?.decoration === decoration) highlight.current = null;
      }, HIGHLIGHT_MS),
    };
    // Focus deliberately stays in the timeline panel: consecutive jumps
    // should not each cost a click back into the panel.
  }, []);

  const dismissError = useCallback(() => setError(null), []);
  const reportError = useCallback((message: string) => setError(message), []);

  // The event listeners below are registered once for the lifetime of the app,
  // so they call through a ref that always points at the freshest closures.
  const actions = {
    createTab,
    closeActiveTab,
    selectTabByIndex,
    switchTab,
    jumpToNextWaiting,
    openSearch,
    zoomTerminalFont,
    resetTerminalFont,
    toggleInputStrip,
    cycleInputStripFocus,
    scrollActiveTerminal,
  };
  const actionsRef = useRef(actions);
  actionsRef.current = actions;

  useEffect(() => {
    let disposed = false;
    let unlistenOutput: UnlistenFn | undefined;
    const listeners: Promise<UnlistenFn>[] = [];

    // The native checkbox is built checked (the default); the persisted pref
    // is the renderer's, so report it once the webview is up.
    void invoke('set_input_strip_checked', { enabled: inputStripEnabledRef.current }).catch(
      () => {}
    );

    invoke<TabResponse[]>('list_tabs')
      .then((loaded) => {
        if (disposed) return;
        const snapshot = loaded.map(toTab);
        const known = new Set(snapshot.map((tab) => tab.id));
        // Restore persisted timelines for tabs that still exist; drop entries
        // left behind by tabs that have since closed (or by a previous app
        // run, in case sessionStorage survived).
        const persisted = loadAllPersistedTimelines();
        prunePersistedTimelines(known);
        pruneTermSnapshots(known);
        const restoredTimelines: Record<string, TimelineEvent[]> = {};
        for (const tab of snapshot) {
          const saved = persisted[tab.id];
          if (!saved || saved.events.length === 0) continue;
          restoredTimelines[tab.id] = saved.events;
          if (saved.historySids && saved.historySids.length > 0) {
            historySids.current.set(tab.id, new Set(saved.historySids));
          }
          const offsets = new Map<number, number>();
          for (const [key, offset] of Object.entries(saved.lines)) {
            const id = Number(key);
            if (Number.isInteger(id) && id > 0 && Number.isFinite(offset)) {
              offsets.set(id, offset);
            }
          }
          if (offsets.size > 0) restoredOffsets.current.set(tab.id, offsets);
          else restoredOffsets.current.delete(tab.id);
          subscribeRestoredMarkers(tab.id);
          // Seed the tracker from the restored state so the next payload does
          // not re-emit the last answer/turn or reuse an id.
          let maxId = 0;
          let lastAnswer: TabAnswer | null = null;
          for (const ev of saved.events) {
            if (ev.id > maxId) maxId = ev.id;
            if (ev.kind === 'answer') lastAnswer = { msg: ev.msg ?? '', at: ev.at };
          }
          trackers.current.set(
            tab.id,
            new TimelineTracker({ status: tab.status, answer: lastAnswer }, maxId + 1)
          );
        }
        if (Object.keys(restoredTimelines).length > 0) {
          setTimelines((prev) => {
            let changed = false;
            const next = { ...prev };
            for (const [tabId, events] of Object.entries(restoredTimelines)) {
              const existing = next[tabId] ?? [];
              if (existing.length === 0) {
                next[tabId] = events;
                changed = true;
                continue;
              }
              const seen = new Set(existing.map((e) => e.id));
              const missing = events.filter((e) => !seen.has(e.id));
              if (missing.length > 0) {
                next[tabId] = [...missing, ...existing];
                changed = true;
              }
            }
            return changed ? next : prev;
          });
        }
        setTabs((prev) => [
          ...snapshot,
          // A tab created while this snapshot was in flight must not disappear
          // just because the backend computed its answer beforehand.
          ...prev.filter((tab) => !known.has(tab.id)),
        ]);
        setPaneIds((prev) => [...snapshot.map((tab) => tab.id), ...prev.filter((id) => !known.has(id))]);
        // Restore: the backend marks the previously-active tab isActive (the
        // first tab is not necessarily it after a reorder). This also covers
        // a webview reload mid-run: renderer state (timelines, resumedTabs)
        // died with the old document, so the history legitimately reloads.
        const preferred = snapshot.find((tab) => tab.isActive) ?? snapshot[0];
        setActiveTabId((current) => current ?? preferred?.id ?? null);
        if (preferred) maybeResume(preferred);
      })
      .catch((err) => report(setError, 'Could not load existing tabs', err));

    listen<PtyOutputPayload>('pty-output', (event) => {
      const handler = handlers.current.get(event.payload.tab_id);
      if (handler) handler(base64ToBytes(event.payload.data), event.payload.seq);
    })
      .then((fn) => {
        if (disposed) {
          fn();
          return;
        }
        unlistenOutput = fn;
      })
      .catch((err) => report(setError, 'Could not subscribe to terminal output', err))
      // Resolve even when the subscription failed: otherwise every attachTab
      // awaits outputReady forever and the terminals stay blank with no clue.
      .finally(() => outputReady.resolve());

    listeners.push(
      listen<TabTitlePayload>('tab-title', ({ payload }) => {
        setTabs((prev) => {
          let changed = false;
          const next = prev.map((tab) => {
            if (tab.id !== payload.tab_id) return tab;
            if (tab.title === payload.title && tab.hasClaudeTitle === payload.program_title) {
              return tab;
            }
            changed = true;
            return {
              ...tab,
              title: payload.title,
              // The backend already classified this; trusting it keeps the
              // renderer from drifting from the backend's own heuristic.
              hasClaudeTitle: payload.program_title,
            };
          });
          return changed ? next : prev;
        });
      }),
      listen<TabCwdPayload>('tab-cwd', ({ payload }) => {
        setTabs((prev) => {
          let changed = false;
          const next = prev.map((tab) => {
            if (tab.id !== payload.tab_id) return tab;
            // Keep a program's title; otherwise the path is the title.
            const title = tab.hasClaudeTitle ? tab.title : payload.cwd;
            if (tab.cwd === payload.cwd && tab.title === title) return tab;
            changed = true;
            return { ...tab, cwd: payload.cwd, title };
          });
          return changed ? next : prev;
        });
      }),
      listen<TabStatusPayload>('tab-status', ({ payload }) => {
        // The backend sends the tab's complete protocol state; replace both
        // fields rather than merging, so a cleared notice really disappears.
        setTabs((prev) => {
          let changed = false;
          const next = prev.map((tab) => {
            if (tab.id !== payload.tab_id) return tab;
            if (sameStatus(tab.status, payload.status) && sameNotice(tab.notice, payload.notice)) {
              return tab;
            }
            changed = true;
            return { ...tab, status: payload.status, notice: payload.notice };
          });
          return changed ? next : prev;
        });

        // Timeline: derive events from the state transition, then bind each
        // new event to the terminal line it arrived at.
        const tabId = payload.tab_id;
        let tracker = trackers.current.get(tabId);
        if (!tracker) {
          tracker = new TimelineTracker();
          trackers.current.set(tabId, tracker);
        }
        const newEvents = tracker.push({
          status: payload.status,
          answer: payload.answer,
        });
        // The backend models Claude Code's auto-submission of the queue head
        // as a `thinking` payload with `auto: true` (emitted right after the
        // stop's Done snapshot): no new timeline event, but the queued
        // prompt's row must flip to executing (exact time, badge cleared).
        // A `system` auto-submission (injected task notification popped from
        // the queue) has no row of its own and must not flip a genuine
        // queued user row — skip it entirely.
        const autoSince =
          payload.status?.kind === 'thinking' && payload.status.auto && !payload.status.system
            ? payload.status.since
            : null;
        // A Done payload produces no row either, but its timestamp is the
        // queued prompt's fallback execution time (stampQueuedStarts).
        const doneAt = payload.status?.kind === 'done' ? payload.status.at : null;
        if (newEvents.length === 0 && autoSince == null && doneAt == null) return;

        const existing = markers.current.get(tabId);
        const markerMap = existing ?? new Map<number, IMarker>();
        if (!existing) markers.current.set(tabId, markerMap);

        const term = getTerm(tabId);
        const sink = handlers.current.get(tabId);
        for (const ev of newEvents) {
          // No terminal mounted yet (mid-attach): record the event anyway;
          // navigation can still locate its text in the buffer at click time.
          if (!term || !sink) continue;
          // The backend emits this event *after* the output bytes preceding
          // its OSC sequence, but xterm parses writes asynchronously: reading
          // the cursor now would see a stale line. Queue an empty fence write
          // through the same sink the chunks travel, and register the marker
          // in its callback — by then the cursor sits exactly where the OSC
          // sequence arrived, so the marker lands on the event's own line.
          sink(FENCE, 0, () => {
            // The tab may have closed or its terminal remounted while the
            // fence was queued; both unregister before disposing, and the
            // public Terminal type exposes no isDisposed to check directly.
            if (getTerm(tabId) !== term || markers.current.get(tabId) !== markerMap) return;
            // The OSC lands while ink's cursor sits at the bottom of its UI,
            // but the line users think of is a few rows higher: for a
            // turn-start, the transcript entry showing the submitted prompt.
            // Anchor to that content line instead of the raw cursor line.
            let offset = 0;
            if (ev.kind === 'turn-start') offset = turnStartOffset(term, ev.msg) ?? 0;
            const marker = term.registerMarker(offset);
            if (!marker) return;
            markerMap.set(ev.id, marker);
            // Record the freshly bound offset once React has committed the
            // matching event (the state effect also persists, but the fence
            // can land after that render).
            window.setTimeout(() => persistTimelinesNow(), 0);
            // The anchor can still end up stranded: ink may rewrite the line
            // afterwards (the OSC beating the commit repaint, or a queued
            // prompt's transient box display consumed at stop time).
            // navigateToEvent relocates at click time, when everything has
            // settled.
          });
        }

        setTimelines((prev) => {
          const existingEvents = prev[tabId] ?? [];
          let merged = newEvents.length > 0 ? [...existingEvents, ...newEvents] : existingEvents;
          // A Done payload means the prompt queue's head just executed: stamp
          // the oldest unstamped queued turn-start with the inferred execution
          // time (see stampQueuedStarts).
          if (doneAt != null) merged = stampQueuedStarts(merged, doneAt);
          // Auto-submission payload: the oldest still-queued prompt is
          // executing NOW — exact time, badge off (overrides the fallback
          // stamp above; see startQueuedTurn).
          if (autoSince != null) merged = startQueuedTurn(merged, autoSince);
          // Nothing appended, nothing stamped (a re-sent Done payload): keep
          // the state identity so the panel does not re-render.
          if (merged === existingEvents) return prev;
          if (merged.length <= MAX_TIMELINE_EVENTS) return { ...prev, [tabId]: merged };
          // Cap reached: drop the oldest events and release their markers.
          // Delete from the map *before* dispose so the onDispose guard above
          // sees them as cleaned-up, not as trimmed lines.
          for (const ev of merged.slice(0, merged.length - MAX_TIMELINE_EVENTS)) {
            const marker = markerMap.get(ev.id);
            markerMap.delete(ev.id);
            marker?.dispose();
          }
          return { ...prev, [tabId]: merged.slice(-MAX_TIMELINE_EVENTS) };
        });
      }),
      listen<TabFlashPayload>('tab-flash', ({ payload }) => {
        // Flashing the tab the user is already looking at is pure noise.
        if (payload.tab_id === activeTabRef.current) return;
        setTabs((prev) => {
          const target = prev.find((tab) => tab.id === payload.tab_id);
          if (!target || target.flashing) return prev;
          return prev.map((tab) =>
            tab.id === payload.tab_id ? { ...tab, flashing: true } : tab
          );
        });
      }),
      listen<PromptReadyPayload>('prompt-ready', ({ payload }) => {
        setTabs((prev) => {
          let changed = false;
          const next = prev.map((tab) => {
            if (tab.id !== payload.tab_id) return tab;
            if (!tab.hasClaudeTitle && tab.title === tab.cwd) return tab;
            changed = true;
            return { ...tab, hasClaudeTitle: false, title: tab.cwd };
          });
          return changed ? next : prev;
        });
      }),
      listen<TabWaitingPayload>('tab-waiting', ({ payload }) => {
        setTabs((prev) => {
          const target = prev.find((tab) => tab.id === payload.tab_id);
          if (!target || target.waiting === payload.waiting) return prev;
          return prev.map((tab) =>
            tab.id === payload.tab_id ? { ...tab, waiting: payload.waiting } : tab
          );
        });
      }),
      listen<FocusTabPayload>('focus-tab', ({ payload }) => {
        // The tab may have been closed while its notification sat in the
        // notification center; switching to a ghost would blank the UI.
        if (tabsRef.current.some((tab) => tab.id === payload.tab_id)) {
          actionsRef.current.switchTab(payload.tab_id);
        }
      }),
      listen<TabExitPayload>('tab-exit', ({ payload }) => {
        // The shell is gone; the backend has already dropped the session.
        abandonTab(payload.tab_id);
      }),
      listen<MenuShortcutPayload>('menu-shortcut', ({ payload }) => {
        const { current: actions } = actionsRef;
        const selectTab = /^select-tab-(\d)$/.exec(payload.id);
        if (selectTab) {
          const number = Number(selectTab[1]);
          const list = tabsRef.current;
          // ⌘9 means "the last tab", like every other macOS app.
          actions.selectTabByIndex(number === 9 ? list.length - 1 : number - 1);
          return;
        }
        switch (payload.id) {
          case 'new-tab':
            void actions.createTab();
            break;
          case 'close-tab':
            void actions.closeActiveTab();
            break;
          case 'next-waiting':
            actions.jumpToNextWaiting();
            break;
          case 'find':
            // The bar searches the active terminal; with no tab open there is
            // nothing to search and no caret to hand focus back to.
            if (activeTabRef.current) actions.openSearch();
            break;
          case 'zoom-in':
            actions.zoomTerminalFont(1);
            break;
          case 'zoom-out':
            actions.zoomTerminalFont(-1);
            break;
          case 'zoom-reset':
            actions.resetTerminalFont();
            break;
          case 'input-strip':
            actions.toggleInputStrip();
            break;
          case 'input-strip-focus':
            // With no tab open there is no caret to move and no strip to pin.
            if (activeTabRef.current) actions.cycleInputStripFocus();
            break;
          case 'scroll-top':
            actions.scrollActiveTerminal('top');
            break;
          case 'scroll-bottom':
            actions.scrollActiveTerminal('bottom');
            break;
        }
      }),
      // A tab the backend created itself: the delayed startup tab, or the
      // Finder "New clitab Tab Here" service. Same id-dedup as createTab —
      // the mount-time list_tabs snapshot may already contain it.
      listen<TabResponse>('tab-created', ({ payload }) => {
        const created = toTab(payload);
        upsertTab(created);
        // Only the tab the backend marked active takes focus: startup restore
        // announces EVERY restored tab through this event, and exactly one of
        // them was the user's (services::open_tab's tabs — startup fallback,
        // Finder service — always arrive isActive, keeping today's behavior).
        if (payload.isActive) {
          setActiveTabId(created.id);
          maybeResume(created);
        }
      }),
      // A genuinely new session binding (first prompt, manual `--resume`,
      // in-TUI `/resume`): load its transcript history. The per-sid guard in
      // loadSessionHistory makes the first-prompt case a no-op when the
      // restored tab already loaded the same session.
      listen<SessionBoundPayload>('session-bound', ({ payload }) => {
        void loadSessionHistory(payload.tab_id);
      })
    );

    return () => {
      disposed = true;
      unlistenOutput?.();
      for (const unsub of readyUnsubs.current.values()) unsub();
      readyUnsubs.current.clear();
      // Unsubscribing races with `listen()` resolving: hand each promise to the
      // cleanup so the listener is removed as soon as it exists.
      listeners.forEach((promise) => promise.then((fn) => fn()));
    };
  }, [
    abandonTab,
    loadSessionHistory,
    maybeResume,
    outputReady,
    persistTimelinesNow,
    subscribeRestoredMarkers,
    upsertTab,
  ]);

  return {
    tabs,
    panes,
    activeTabId: safeActiveTabId,
    error,
    dismissError,
    reportError,
    createTab,
    closeTab,
    closeActiveTab,
    switchTab,
    selectTabByIndex,
    cycleTab,
    reorderTab,
    attachTab,
    detachTab,
    writeInput,
    resizePty,
    searchNonce,
    closeSearch,
    terminalFontSize,
    inputStripEnabled,
    inputStripFocusNonce,
    timelines,
    navigateToEvent,
  };
}

function report(setError: (message: string | null) => void, prefix: string, err: unknown) {
  setError(`${prefix}: ${describeError(err)}`);
}

/** How far above the cursor to look for a turn's content line. */
const ANCHOR_SCAN_LINES = 30;
/** Longest prompt prefix used as the search needle. */
const ANCHOR_PROBE_LEN = 40;

/** The prompt-text needle for `msg`: first line, capped, with a flag telling
 * `promptLineMatches` whether the probe is the whole line. */
function promptProbe(msg: string | null | undefined): { probe: string; whole: boolean } | null {
  const firstLine = msg?.split('\n')[0]?.trim();
  if (!firstLine) return null;
  const probe = firstLine.slice(0, ANCHOR_PROBE_LEN);
  return { probe, whole: probe === firstLine };
}

/**
 * The UserPromptSubmit hook's OSC reaches the PTY while ink's cursor is parked
 * at the bottom of its UI (input box, hints), but the submitted prompt is
 * already drawn a few lines up in the transcript — a marker on the raw cursor
 * line lands below the line the user means by "this turn started". Scan
 * upwards for the line showing the prompt text and return that line as a
 * (negative) registerMarker offset, or null when the text is not visible
 * (hook without jq, or the transcript repaint has not happened yet — the
 * caller falls back to the cursor line and may re-anchor later).
 */
function turnStartOffset(term: XTerm, msg: string | null | undefined): number | null {
  const needle = promptProbe(msg);
  if (!needle) return null;
  const buffer = term.buffer.active;
  const cursor = buffer.baseY + buffer.cursorY;
  let fallback: number | null = null;
  for (let line = cursor; line >= Math.max(0, cursor - ANCHOR_SCAN_LINES); line--) {
    const text = buffer.getLine(line)?.translateToString(true);
    if (!text || !promptLineMatches(text, needle.probe, needle.whole)) continue;
    // The transcript entry ("❯ prompt") wins over a bare text match: the
    // response body can quote the prompt's words back (common with short
    // CJK prompts like "再来一次"), and the nearest raw match would then sit
    // mid-response instead of on the entry the user means.
    if (isPromptEntryLine(text)) return line - cursor;
    fallback ??= line - cursor;
  }
  return fallback;
}

/**
 * Click-time relocation for a stranded turn-start marker (see navigateToEvent).
 * A marker's line can stop showing its prompt text after ink rewrites it: the
 * OSC may beat the commit repaint, or a prompt queued mid-turn fires its OSC
 * at queue time, anchoring on the transient "❯ <queued text>" box display —
 * that display is consumed the moment the previous turn stops, and the real
 * transcript entry is committed later, arbitrarily far below. At click time
 * everything has settled, so if the marker's line no longer matches the probe,
 * rescan the whole buffer for ❯-prefixed matches: prefer the nearest one
 * *below* the stranded line (later-committed entries live below), else the
 * nearest above. Returns null when the line still matches (nothing stranded)
 * or the prompt text appears nowhere (unlocatable — the caller keeps the
 * marker's line).
 */
function relocatePromptLine(
  term: XTerm,
  line: number,
  msg: string | null | undefined
): number | null {
  const needle = promptProbe(msg);
  if (!needle) return null;
  const buffer = term.buffer.active;
  const at = buffer.getLine(line)?.translateToString(true) ?? '';
  if (promptLineMatches(at, needle.probe, needle.whole)) return null;
  let below: number | null = null;
  let above: number | null = null;
  for (let i = 0; i < buffer.length; i++) {
    const text = buffer.getLine(i)?.translateToString(true);
    if (!text || !isPromptEntryLine(text)) continue;
    if (!promptLineMatches(text, needle.probe, needle.whole)) continue;
    if (i > line && below === null) below = i;
    else if (i < line) above = i;
  }
  return below ?? above;
}

/**
 * Click-time text location for an event without a live marker: historical
 * rows (their scrollback died with the previous run), replay-rebuilt buffers,
 * and markers trimmed out of the scrollback. Turn-starts scan prompt-entry
 * lines; answers scan every line. Duplicate labels are aligned from the newest
 * occurrence — the same order the timeline displays — so older occurrences
 * trimmed from the scrollback never shift the newer rows.
 */
function locateEventLine(
  term: XTerm,
  ev: TimelineEvent,
  events: TimelineEvent[]
): number | null {
  const needle = promptProbe(ev.msg);
  if (!needle) return null;
  const buffer = term.buffer.active;
  const promptOnly = ev.kind === 'turn-start';
  const hits: number[] = [];
  for (let i = 0; i < buffer.length; i++) {
    const text = buffer.getLine(i)?.translateToString(true);
    if (!text) continue;
    if (promptOnly && !isPromptEntryLine(text)) continue;
    if (promptLineMatches(text, needle.probe, needle.whole)) hits.push(i);
  }
  if (hits.length === 0) return null;
  if (hits.length === 1) return hits[0] ?? null;
  const sameEvent = displayOrder(events).filter((candidate) => {
    if (candidate.kind !== ev.kind) return false;
    const other = promptProbe(candidate.msg);
    return other?.probe === needle.probe && other.whole === needle.whole;
  });
  const index = sameEvent.findIndex((candidate) => candidate.id === ev.id);
  if (index < 0) return hits[hits.length - 1] ?? null;
  const fromEnd = sameEvent.length - 1 - index;
  return hits[hits.length - 1 - fromEnd] ?? null;
}

/**
 * A TUI transcript entry line showing a user prompt: Claude Code prefixes it
 * with "❯ ", Qoder CLI with " > ". Prompt-entry matches win over bare text
 * matches because the response body can quote the prompt back.
 */
function isPromptEntryLine(text: string): boolean {
  const trimmed = text.trimStart();
  return trimmed.startsWith('❯') || /^>\s/.test(trimmed);
}

/** Substring match with word-boundary guards, so an ink chrome line like
 * "hint" cannot anchor a "hi" prompt. Boundaries only apply to ASCII word
 * characters (CJK has none), and only at the probe's end when the probe is
 * the whole first line — a truncated probe is followed by more prompt text. */
function promptLineMatches(text: string, probe: string, whole: boolean): boolean {
  const at = text.indexOf(probe);
  if (at < 0) return false;
  const word = /[A-Za-z0-9_]/;
  if (at > 0 && word.test(probe.charAt(0)) && word.test(text.charAt(at - 1))) return false;
  const after = text.charAt(at + probe.length); // '' when the probe ends the line
  if (whole && after && word.test(probe.charAt(probe.length - 1)) && word.test(after)) return false;
  return true;
}
