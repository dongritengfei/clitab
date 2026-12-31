import type { Terminal as XTerm } from '@xterm/xterm';

/**
 * tabId → live xterm instance. React state cannot hold the terminal (it is a
 * mutable native-ish object owned by Terminal.tsx's mount effect), and the
 * timeline needs the instance to bind events to buffer lines. This module is
 * the single place that maps a tab id back to its terminal.
 */
const terms = new Map<string, XTerm>();

export interface TermReadyInfo {
  term: XTerm;
  /** True when the buffer already holds the pre-reload snapshot, so absolute
   *  buffer positions (marker offsets) carried over from before the reload
   *  still line up. False when the terminal was rebuilt from replay bytes. */
  snapshotRestored: boolean;
}

interface ReadyState extends TermReadyInfo {}

const ready = new Map<string, ReadyState>();
const readyListeners = new Map<string, Set<(info: TermReadyInfo) => void>>();

export function registerTerm(tabId: string, term: XTerm): void {
  terms.set(tabId, term);
  // A new mount invalidates the previous instance's readiness.
  ready.delete(tabId);
}

/**
 * Unregister only if `term` is still the registered instance: React StrictMode
 * remounts register the new instance before the old cleanup runs, and the old
 * cleanup must not delete the new entry.
 */
export function unregisterTerm(tabId: string, term: XTerm): void {
  if (terms.get(tabId) === term) {
    terms.delete(tabId);
    ready.delete(tabId);
  }
}

export function getTerm(tabId: string): XTerm | undefined {
  return terms.get(tabId);
}

/**
 * Whether the terminal for `tabId` has finished its initial restore/replay
 * and is safe to bind timeline markers against. Undefined until it has.
 */
export function isTermReady(tabId: string): TermReadyInfo | undefined {
  const info = ready.get(tabId);
  return info && terms.get(tabId) === info.term ? info : undefined;
}

/**
 * Called by Terminal.tsx once its initial buffer is settled (snapshot restore
 * or replay applied). Listeners stay subscribed so a StrictMode/remount can
 * rebind markers against the replacement xterm instance.
 */
export function notifyTermReady(tabId: string, term: XTerm, snapshotRestored: boolean): void {
  if (terms.get(tabId) !== term) return;
  const info = { term, snapshotRestored };
  ready.set(tabId, info);
  const listeners = readyListeners.get(tabId);
  if (!listeners) return;
  for (const listener of [...listeners]) listener(info);
}

export function onTermReady(
  tabId: string,
  listener: (info: TermReadyInfo) => void
): () => void {
  const current = isTermReady(tabId);
  // Register first so a synchronously-invoked listener that mounts a new term
  // still gets notified for it.
  let listeners = readyListeners.get(tabId);
  if (!listeners) {
    listeners = new Set();
    readyListeners.set(tabId, listeners);
  }
  listeners.add(listener);
  if (current) listener(current);
  return () => {
    const set = readyListeners.get(tabId);
    if (!set) return;
    set.delete(listener);
    if (set.size === 0) readyListeners.delete(tabId);
  };
}
