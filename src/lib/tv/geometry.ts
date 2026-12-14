/**
 * Pure spatial-navigation geometry.
 *
 * Given the bounding box of the currently focused element and the boxes of
 * all focusable elements, computes the best target for a D-pad direction.
 * Designed for Netflix-style layouts: horizontal carousels, vertical stacks
 * of rows, grids and modal lists.
 */

export type Dir = "up" | "down" | "left" | "right";

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Scored {
  index: number;
  score: number;
}

/** Overlap of [a1,a2] and [b1,b2]; 0 when disjoint. */
function overlap(a1: number, a2: number, b1: number, b2: number): number {
  return Math.max(0, Math.min(a2, b2) - Math.max(a1, b1));
}

export function scoreCandidate(current: Box, cand: Box, dir: Dir): number | null {
  const curCx = current.x + current.w / 2;
  const curCy = current.y + current.h / 2;
  const cCx = cand.x + cand.w / 2;
  const cCy = cand.y + cand.h / 2;

  if (dir === "left" || dir === "right") {
    const dx = cCx - curCx;
    if (dir === "right" && dx <= 4) return null;
    if (dir === "left" && dx >= -4) return null;
    const primary = Math.abs(dx);
    const lateral = Math.abs(cCy - curCy);
    const overlapY = overlap(current.y, current.y + current.h, cand.y, cand.y + cand.h);
    // Strongly prefer candidates whose vertical span intersects the current
    // element — this makes row navigation feel natural.
    const lateralScore = overlapY > 0 ? lateral * 0.1 : lateral * 1.6 + 40;
    return primary + lateralScore;
  }

  const dy = cCy - curCy;
  if (dir === "down" && dy <= 4) return null;
  if (dir === "up" && dy >= -4) return null;
  const primary = Math.abs(dy);
  const lateral = Math.abs(cCx - curCx);
  const overlapX = overlap(current.x, current.x + current.w, cand.x, cand.x + cand.w);
  const lateralScore = overlapX > 0 ? lateral * 0.1 : lateral * 1.6 + 40;
  return primary + lateralScore;
}

/** Returns the index (into `candidates`) that focus should move to. */
export function nextBox(current: Box, candidates: Box[], dir: Dir): number | null {
  let best: Scored | null = null;
  for (let i = 0; i < candidates.length; i++) {
    const score = scoreCandidate(current, candidates[i], dir);
    if (score != null && (best == null || score < best.score)) {
      best = { index: i, score };
    }
  }
  return best ? best.index : null;
}

/** Nearest element to a point — used when focus is lost after unmount. */
export function nearestBox(point: { x: number; y: number }, candidates: Box[]): number | null {
  let best: Scored | null = null;
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    const cx = c.x + c.w / 2;
    const cy = c.y + c.h / 2;
    const score = Math.abs(cx - point.x) + Math.abs(cy - point.y);
    if (best == null || score < best.score) best = { index: i, score };
  }
  return best ? best.index : null;
}
