/**
 * Content anchor for viewports that survived a scrollback clear + repaint.
 *
 * Repaint-style TUIs (Qoder CLI, ink apps) answer a window resize with
 * `ESC[2J ESC[3J ESC[H` and then re-emit the whole conversation at the new
 * width. That drops every BufferLine object (xterm's identity anchor is gone)
 * and hard-wraps paragraphs at different boundaries, so matching by row
 * index or raw row text fails. Matching a whitespace-free slice of the
 * conversation text does survive the rewrapping: the characters are the same
 * even when the line breaks move.
 */

export interface AnchorLine {
  translateToString(trimRight?: boolean): string;
}

export interface AnchorBuffer {
  length: number;
  baseY: number;
  cursorY: number;
  getLine(y: number): AnchorLine | null | undefined;
}

export interface ContentAnchorCandidate {
  /** Whitespace-free text starting at the candidate row. */
  signature: string;
  /** Candidate row minus old viewport top row. */
  rowOffset: number;
}

export interface ContentAnchor {
  candidates: ContentAnchorCandidate[];
  oldViewportY: number;
  oldBaseY: number;
}

const SIGNATURE_LEN = 64;
const MAX_SIGNATURE_ROWS = 10;
const MAX_CANDIDATES = 12;

export function canonicalLine(text: string): string {
  return text.replace(/[\s\u200b-\u200d\ufeff]+/gu, '');
}

function wordCharCount(text: string): number {
  const matches = text.match(/[\p{L}\p{N}]/gu);
  return matches ? matches.length : 0;
}

function buildSignature(buffer: AnchorBuffer, startRow: number): string {
  let signature = '';
  const end = Math.min(buffer.length, startRow + MAX_SIGNATURE_ROWS);
  for (let y = startRow; y < end && signature.length < SIGNATURE_LEN; y++) {
    const line = buffer.getLine(y);
    if (!line) break;
    const text = line.translateToString(true);
    // A row truncated by the TUI's current width expands or contracts on
    // resize, so a signature crossing it cannot match the repaint.
    if (text.includes('…')) break;
    signature += canonicalLine(text);
  }
  return signature.slice(0, SIGNATURE_LEN);
}

/**
 * Snapshot the visible text top-down. A blank, decorative or truncated row
 * yields no candidate, so the surrounding rows cover it; taking candidates
 * across the whole viewport keeps a match even if one part of the old
 * history is not part of the repaint.
 */
export function captureContentAnchor(
  buffer: AnchorBuffer,
  viewportY: number,
  rows: number
): ContentAnchor | null {
  const all: ContentAnchorCandidate[] = [];
  const end = Math.min(buffer.length, viewportY + rows);
  for (let y = viewportY; y < end; y++) {
    const line = buffer.getLine(y);
    if (!line) continue;
    const text = line.translateToString(true);
    if (!text || text.includes('…')) continue;
    const own = canonicalLine(text);
    if (wordCharCount(own) < 2) continue;
    const signature = buildSignature(buffer, y);
    if (wordCharCount(signature) < 6) continue;
    all.push({ signature, rowOffset: y - viewportY });
  }
  if (all.length === 0) return null;

  let candidates = all;
  if (all.length > MAX_CANDIDATES) {
    candidates = [];
    for (let i = 0; i < MAX_CANDIDATES; i++) {
      const pick = Math.round((i * (all.length - 1)) / (MAX_CANDIDATES - 1));
      const candidate = all[pick];
      if (candidate && candidates[candidates.length - 1] !== candidate) {
        candidates.push(candidate);
      }
    }
  }
  return {
    candidates,
    oldViewportY: viewportY,
    oldBaseY: buffer.baseY,
  };
}

function rowAtStreamIndex(
  index: number,
  segmentEnds: number[],
  segmentRows: number[]
): number {
  let lo = 0;
  let hi = segmentEnds.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (segmentEnds[mid]! > index) hi = mid;
    else lo = mid + 1;
  }
  return segmentRows[lo]!;
}

interface SearchResult {
  target: number;
  count: number;
}

function searchNeedle(
  stream: string,
  needle: string,
  rowOffset: number,
  baseY: number,
  expectedTarget: number,
  segmentEnds: number[],
  segmentRows: number[]
): SearchResult | null {
  let best: SearchResult | null = null;
  let bestScore = Infinity;
  let from = 0;
  for (let tries = 0; tries < 64; tries++) {
    const index = stream.indexOf(needle, from);
    if (index < 0) break;
    const row = rowAtStreamIndex(index, segmentEnds, segmentRows);
    const target = Math.max(0, Math.min(baseY, row - rowOffset));
    const score = Math.abs(target - expectedTarget);
    if (!best) {
      best = { target, count: 0 };
    }
    if (score < bestScore) {
      best.target = target;
      bestScore = score;
    }
    best.count++;
    from = index + 1;
  }
  return best;
}

/**
 * Locate the anchor in the current (possibly still repainting) buffer and
 * return the viewport top row that puts the matched text back at the same
 * screen offset. `completedRows` excludes the cursor row so a half-written
 * line is never matched.
 */
export function findContentAnchorTarget(
  buffer: AnchorBuffer,
  completedRows: number,
  anchor: ContentAnchor
): number | null {
  const limit = Math.min(buffer.length, completedRows);
  if (limit <= 0) return null;

  let stream = '';
  const segmentEnds: number[] = [];
  const segmentRows: number[] = [];
  for (let y = 0; y < limit; y++) {
    const line = buffer.getLine(y);
    if (!line) continue;
    const canonical = canonicalLine(line.translateToString(true));
    if (!canonical) continue;
    stream += canonical;
    segmentEnds.push(stream.length);
    segmentRows.push(y);
  }
  if (!stream) return null;

  const expectedTarget =
    anchor.oldBaseY > 0
      ? (anchor.oldViewportY / anchor.oldBaseY) * buffer.baseY
      : 0;

  // Exact signatures first; if a line was reflowed differently right at the
  // end, retry with a shorter leading slice before falling back. Prefer a
  // signature that occurs exactly once: a short shared prefix (e.g. repeated
  // "WebSearch(Searching the web for:") would otherwise pick a neighbour.
  const sliceLengths = [SIGNATURE_LEN, 32, 24, 16];
  for (const sliceLength of sliceLengths) {
    let bestUniqueTarget: number | null = null;
    let bestUniqueOffset = Infinity;
    let bestAnyTarget: number | null = null;
    let bestAnyDistance = Infinity;
    for (const candidate of anchor.candidates) {
      const needle =
        candidate.signature.length > sliceLength
          ? candidate.signature.slice(0, sliceLength)
          : candidate.signature;
      if (needle.length < 8 || wordCharCount(needle) < 5) continue;
      const result = searchNeedle(
        stream,
        needle,
        candidate.rowOffset,
        buffer.baseY,
        expectedTarget,
        segmentEnds,
        segmentRows
      );
      if (!result) continue;
      // A unique match is unambiguous; taking the candidate closest to the
      // old viewport top minimises wrap drift accumulated since that row.
      if (result.count === 1) {
        if (candidate.rowOffset < bestUniqueOffset) {
          bestUniqueTarget = result.target;
          bestUniqueOffset = candidate.rowOffset;
        }
        continue;
      }
      const distance = Math.abs(result.target - expectedTarget);
      if (distance < bestAnyDistance) {
        bestAnyTarget = result.target;
        bestAnyDistance = distance;
      }
    }
    if (bestUniqueTarget !== null) return bestUniqueTarget;
    if (bestAnyTarget !== null) return bestAnyTarget;
  }
  return null;
}

/** Last resort when the anchor text did not survive the repaint at all. */
export function fallbackContentAnchorTarget(
  buffer: AnchorBuffer,
  anchor: ContentAnchor
): number {
  if (buffer.baseY <= 0 || anchor.oldBaseY <= 0) return 0;
  const ratio = Math.max(0, Math.min(1, anchor.oldViewportY / anchor.oldBaseY));
  return Math.round(ratio * buffer.baseY);
}
