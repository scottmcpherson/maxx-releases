/**
 * Space required after a newly sent turn so its user row can sit at the top of
 * the transcript while the response fills the remaining viewport. The space
 * shrinks as response content arrives, then reaches zero and normal bottom
 * following takes over.
 */
export function sentMessageSpacerHeight(
  viewportHeight: number,
  anchorTop: number,
  contentEnd: number,
): number {
  if (![viewportHeight, anchorTop, contentEnd].every(Number.isFinite)) return 0;
  return Math.max(0, Math.ceil(viewportHeight - Math.max(0, contentEnd - anchorTop)));
}

/**
 * Extra bottom space needed to keep a pinned transcript from moving backward
 * when a sent-message spacer and a growing response cross over in the same
 * frame. The compensation naturally reaches zero once real content provides
 * the previous scroll range.
 */
export function pinnedScrollFloorCompensation(
  viewportHeight: number,
  scrollHeight: number,
  scrollTopFloor: number,
): number {
  if (![viewportHeight, scrollHeight, scrollTopFloor].every(Number.isFinite)) return 0;
  return Math.max(0, Math.ceil(scrollTopFloor + viewportHeight - scrollHeight));
}
