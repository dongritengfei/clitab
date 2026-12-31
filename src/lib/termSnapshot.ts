/**
 * Per-tab terminal snapshots kept in sessionStorage for webview reloads.
 *
 * A right-click Reload tears down the renderer while the backend PTY (and its
 * 256 KB replay ring) stays alive. Replaying that ring is fine for plain
 * shell output, but repaint-style TUIs (Claude Code, Qoder CLI) start
 * mid-frame and need a clean screen — which until their next repaint is just
 * blank. A serialized xterm buffer restores the exact screen, cursor and
 * scrollback instead; the ring only contributes the bytes produced after the
 * snapshot's stream position.
 *
 * sessionStorage (not localStorage) keeps the data scoped to this window and
 * naturally discarded when the app quits; the backend stream position carried
 * by `seq` keeps an old snapshot from ever being applied to a newer snapshot's
 * stream.
 */
export interface TermSnapshot {
  /** Stream position (absolute PTY byte offset) the snapshot reflects. */
  seq: number;
  cols: number;
  rows: number;
  /** SerializeAddon output written back into a fresh xterm instance. */
  data: string;
}

/** Cap on one serialized snapshot; larger buffers fall back to fewer rows. */
export const MAX_SNAPSHOT_DATA = 384 * 1024;

const PREFIX = 'clitab.termSnapshot.';

function storage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export function loadTermSnapshot(tabId: string): TermSnapshot | null {
  const store = storage();
  if (!store) return null;
  let raw: string | null;
  try {
    raw = store.getItem(PREFIX + tabId);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<TermSnapshot>;
    const { seq, cols, rows, data } = value;
    if (
      typeof seq !== 'number' ||
      !Number.isFinite(seq) ||
      seq < 0 ||
      typeof cols !== 'number' ||
      !Number.isInteger(cols) ||
      cols < 1 ||
      cols > 1000 ||
      typeof rows !== 'number' ||
      !Number.isInteger(rows) ||
      rows < 1 ||
      rows > 500 ||
      typeof data !== 'string' ||
      data.length === 0
    ) {
      return null;
    }
    return { seq, cols, rows, data };
  } catch {
    return null;
  }
}

/** Returns false when sessionStorage rejects the write (usually quota). */
export function saveTermSnapshot(tabId: string, snapshot: TermSnapshot): boolean {
  const store = storage();
  if (!store) return false;
  try {
    store.setItem(PREFIX + tabId, JSON.stringify(snapshot));
    return true;
  } catch {
    return false;
  }
}

export function clearTermSnapshot(tabId: string): void {
  try {
    storage()?.removeItem(PREFIX + tabId);
  } catch {
    /* storage unavailable */
  }
}

/** Drop snapshots whose tabs no longer exist (e.g. after an app restart). */
export function pruneTermSnapshots(keep: ReadonlySet<string>): void {
  const store = storage();
  if (!store) return;
  try {
    const stale: string[] = [];
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i);
      if (key?.startsWith(PREFIX) && !keep.has(key.slice(PREFIX.length))) stale.push(key);
    }
    for (const key of stale) store.removeItem(key);
  } catch {
    /* storage unavailable */
  }
}
