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
