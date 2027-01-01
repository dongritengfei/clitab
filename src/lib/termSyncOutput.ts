/**
 * DEC synchronized-output framing for the live PTY stream.
 *
 * Ink-style TUIs bracket every repaint with `ESC[?2026h` … `ESC[?2026l`, and
 * terminals that understand the mode present the frame atomically. xterm.js
 * ignores it, so a frame split across PTY reads, backend batches or IPC
 * events would be parsed and painted in pieces — an erase-line landing in one
 * paint and its redrawn content in the next, which flickers the TUI's input
 * box. This framer holds the bytes from the opening marker through the
 * closing marker and emits them as a single unit, no matter how the chunks
 * were split. Bytes outside a frame pass through unchanged; a marker split
 * across chunks is matched by carrying the unresolved prefix (at most 7
 * bytes) into the next chunk.
 */
export interface SyncOutputUnit {
  data: Uint8Array;
  /** Absolute stream position after the last byte of `data`. */
  endSeq: number;
  /** Runs once `data` (and everything written before it) has been parsed. */
  done?: () => void;
}

export interface SyncOutputFramer {
  /**
   * Feed one raw chunk. `endSeq` is the absolute stream position after the
   * chunk's last byte; `done` runs once the chunk (including any frame it
   * completes) has been parsed.
   */
  push(chunk: Uint8Array, endSeq: number, done?: () => void): void;
  /** Drop any held bytes and pending callbacks (terminal teardown). */
  dispose(): void;
}

// Marker bytes: ESC [ ? 2 0 2 6 followed by 'h' (open) or 'l' (close).
const SYNC_PREFIX = [0x1b, 0x5b, 0x3f, 0x32, 0x30, 0x32, 0x36];
const SYNC_OPEN = 0x68;
const SYNC_CLOSE = 0x6c;
const SYNC_MARKER_BYTES = 8;
const SYNC_PREFIX_BYTES = SYNC_MARKER_BYTES - 1;
/** A frame this large (or one whose close marker never comes) is released
 *  as-is rather than blocking the terminal forever. */
const MAX_FRAME_BYTES = 256 * 1024;
const SYNC_FRAME_TIMEOUT_MS = 200;
const EMPTY = new Uint8Array(0);

function concatParts(parts: Uint8Array[], total: number): Uint8Array {
  const data = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    data.set(part, offset);
    offset += part.byteLength;
  }
  return data;
}

function matchesPrefix(bytes: Uint8Array, index: number): boolean {
  for (let j = 0; j < SYNC_PREFIX.length; j++) {
    if (bytes[index + j] !== SYNC_PREFIX[j]) return false;
  }
  return true;
}

/** Length of the trailing suffix of `bytes` (from `start`) that could still
 *  grow into a marker, so it is held back instead of emitted as data. */
function holdSuffixLength(bytes: Uint8Array, start: number): number {
  const max = Math.min(SYNC_PREFIX_BYTES, bytes.length - start);
  for (let k = max; k > 0; k--) {
    let match = true;
    for (let j = 0; j < k; j++) {
      if (bytes[bytes.length - k + j] !== SYNC_PREFIX[j]) {
        match = false;
        break;
      }
    }
    if (match) return k;
  }
  return 0;
}

function chainDone(previous: (() => void) | undefined, next: () => void): () => void {
  if (!previous) return next;
  return () => {
    previous();
    next();
  };
}

export function createSyncOutputFramer(onUnit: (unit: SyncOutputUnit) => void): SyncOutputFramer {
  let disposed = false;
  // Unresolved trailing bytes from earlier chunks (never emitted or framed).
  let held = EMPTY;
  // Absolute stream position after the last byte currently in `held`.
  let heldEndSeq = 0;
  let inFrame = false;
  let frameParts: Uint8Array[] = [];
  let frameBytes = 0;
  let frameEndSeq = 0;
  let frameDones: Array<() => void> = [];
  let frameTimer: ReturnType<typeof setTimeout> | undefined;

  const clearFrameTimer = () => {
    if (frameTimer !== undefined) {
      clearTimeout(frameTimer);
      frameTimer = undefined;
    }
  };

  const resetFrame = () => {
    clearFrameTimer();
    frameParts = [];
    frameBytes = 0;
    frameEndSeq = 0;
    frameDones = [];
  };

  const takeFrame = (): SyncOutputUnit | null => {
    const parts = frameParts;
    const bytes = frameBytes;
    const endSeq = frameEndSeq;
    const dones = frameDones;
    resetFrame();
    if (bytes === 0 && dones.length === 0) return null;
    const data =
      bytes === 0 ? EMPTY : parts.length === 1 ? parts[0]! : concatParts(parts, bytes);
    let done: (() => void) | undefined;
    for (const d of dones) done = chainDone(done, d);
    return { data, endSeq, done };
  };

  const flushFrame = (units: SyncOutputUnit[]) => {
    inFrame = false;
    const unit = takeFrame();
    if (unit) units.push(unit);
  };

  const appendFrame = (part: Uint8Array, pieceEndSeq: number) => {
    if (part.byteLength === 0) return;
    frameParts.push(part);
    frameBytes += part.byteLength;
    frameEndSeq = pieceEndSeq;
  };

  // Fuse for a producer that opens a frame and never closes it (or streams it
  // for far longer than a frame should take): release what was held so the
  // terminal keeps making progress.
  const armFrameTimer = () => {
    if (frameTimer !== undefined) return;
    frameTimer = setTimeout(() => {
      frameTimer = undefined;
      if (disposed || !inFrame) return;
      if (held.byteLength > 0) {
        appendFrame(held, heldEndSeq);
        held = EMPTY;
      }
      const unit = takeFrame();
      inFrame = false;
      if (unit) onUnit(unit);
    }, SYNC_FRAME_TIMEOUT_MS);
  };

  const push = (chunk: Uint8Array, endSeq: number, done?: () => void) => {
    if (disposed) return;
    const chunkLen = chunk.byteLength;
    if (chunkLen === 0) {
      if (!done) return;
      if (inFrame) {
        frameDones.push(done);
      } else {
        onUnit({ data: EMPTY, endSeq, done });
      }
      return;
    }

    const scan =
      held.byteLength === 0
        ? chunk
        : (() => {
            const joined = new Uint8Array(held.byteLength + chunkLen);
            joined.set(held);
            joined.set(chunk, held.byteLength);
            return joined;
          })();
    const heldLen = held.byteLength;
    held = EMPTY;
    // Every scan index maps to an absolute stream position: scan[0] sits
    // `heldLen` bytes before this chunk's first byte.
    const baseSeq = endSeq - chunkLen - heldLen;
    const units: SyncOutputUnit[] = [];
    let pos = 0;

    while (pos < scan.length) {
      let found = -1;
      for (let i = pos; i + SYNC_MARKER_BYTES <= scan.length; i++) {
        if (!matchesPrefix(scan, i)) continue;
        const final = scan[i + SYNC_PREFIX_BYTES]!;
        if (final === SYNC_OPEN || final === SYNC_CLOSE) {
          found = i;
          break;
        }
      }
      if (found < 0) {
        const keep = holdSuffixLength(scan, pos);
        const end = scan.length - keep;
        if (end > pos) {
          const piece = scan.subarray(pos, end);
          const pieceEndSeq = baseSeq + end;
          if (inFrame) {
            appendFrame(piece, pieceEndSeq);
            if (frameBytes >= MAX_FRAME_BYTES) flushFrame(units);
          } else {
            units.push({ data: piece, endSeq: pieceEndSeq });
          }
        }
        pos = end;
        break;
      }
      const markerEnd = found + SYNC_MARKER_BYTES;
      const isOpen = scan[found + SYNC_PREFIX_BYTES] === SYNC_OPEN;
      if (!inFrame) {
        if (isOpen) {
          if (found > pos) {
            units.push({ data: scan.subarray(pos, found), endSeq: baseSeq + found });
          }
          // The marker rides with the frame so no unit boundary ever lands
          // inside a frame (or between its marker and its content).
          inFrame = true;
          appendFrame(scan.subarray(found, markerEnd), baseSeq + markerEnd);
          armFrameTimer();
        } else {
          // Stray close marker: ordinary bytes.
          units.push({ data: scan.subarray(pos, markerEnd), endSeq: baseSeq + markerEnd });
        }
      } else {
        appendFrame(scan.subarray(pos, markerEnd), baseSeq + markerEnd);
        if (!isOpen) {
          flushFrame(units);
        } else if (frameBytes >= MAX_FRAME_BYTES) {
          flushFrame(units);
        }
      }
      pos = markerEnd;
    }

    // The loop ends either after consuming the whole scan or on the no-marker
    // branch with `pos` at the start of the unresolved suffix.
    const remaining = scan.subarray(pos);
    if (remaining.byteLength > 0) {
      held = remaining.slice();
      heldEndSeq = endSeq;
    }

    if (done) {
      if (inFrame) {
        frameDones.push(done);
      } else if (units.length > 0) {
        const last = units[units.length - 1]!;
        last.done = chainDone(last.done, done);
      } else {
        units.push({ data: EMPTY, endSeq, done });
      }
    }
    for (const unit of units) onUnit(unit);
  };

  return {
    push,
    dispose() {
      disposed = true;
      clearFrameTimer();
      held = EMPTY;
      frameParts = [];
      frameBytes = 0;
      frameDones = [];
      inFrame = false;
    },
  };
}
