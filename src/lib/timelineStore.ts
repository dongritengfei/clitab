/**
 * Timeline persistence across webview reloads (sessionStorage).
 *
 * Timeline events are renderer-only state; a right-click Reload used to wipe
 * them even though the backend tabs and PTYs survived. Persist the event list
 * plus each live event's marker offset (relative to the cursor line, so a
 * restored snapshot with a trimmed scrollback keeps valid anchors) and replay
 * it on mount. Historical transcript rows are stored in the same list and
 * remain navigable by text lookup.
 */
import type { TimelineEvent } from './timeline';

export interface PersistedTimeline {
  events: TimelineEvent[];
  /** eventId (positive ids only) → marker offset from the cursor line. */
  lines: Record<string, number>;
  /** Session ids whose transcript history is already in `events`: a reload
   *  must not prepend the same session's rows again. */
  historySids?: string[];
}

const PREFIX = 'clitab.timeline.';

function storage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function isEvent(value: unknown): value is TimelineEvent {
  if (!value || typeof value !== 'object') return false;
  const ev = value as Partial<TimelineEvent>;
  return (
    typeof ev.id === 'number' &&
    Number.isFinite(ev.id) &&
    (ev.kind === 'turn-start' || ev.kind === 'answer') &&
    typeof ev.at === 'number' &&
    Number.isFinite(ev.at)
  );
}

function parse(raw: string): PersistedTimeline | null {
  try {
    const value = JSON.parse(raw) as Partial<PersistedTimeline>;
    if (!Array.isArray(value.events)) return null;
    const events = value.events.filter(isEvent);
    const lines: Record<string, number> = {};
    if (value.lines && typeof value.lines === 'object') {
      for (const [key, line] of Object.entries(value.lines)) {
        if (typeof line === 'number' && Number.isFinite(line)) lines[key] = line;
      }
    }
    const historySids = Array.isArray(value.historySids)
      ? value.historySids.filter((sid): sid is string => typeof sid === 'string')
      : undefined;
    return { events, lines, historySids };
  } catch {
    return null;
  }
}

export function loadAllPersistedTimelines(): Record<string, PersistedTimeline> {
  const store = storage();
  const out: Record<string, PersistedTimeline> = {};
  if (!store) return out;
  try {
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i);
      if (!key?.startsWith(PREFIX)) continue;
      const raw = store.getItem(key);
      const parsed = raw ? parse(raw) : null;
      if (parsed && parsed.events.length > 0) {
        out[key.slice(PREFIX.length)] = parsed;
      }
    }
  } catch {
    /* storage unavailable */
  }
  return out;
}

export function savePersistedTimeline(tabId: string, value: PersistedTimeline): void {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(PREFIX + tabId, JSON.stringify(value));
  } catch {
    /* quota or storage unavailable: timeline restoration is best-effort */
  }
}

export function clearPersistedTimeline(tabId: string): void {
  try {
    storage()?.removeItem(PREFIX + tabId);
  } catch {
    /* storage unavailable */
  }
}

export function prunePersistedTimelines(keep: ReadonlySet<string>): void {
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
