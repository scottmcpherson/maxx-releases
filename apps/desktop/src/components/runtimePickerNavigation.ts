export function nextRuntimeOptionIndex(
  optionCount: number,
  currentIndex: number,
  direction: "next" | "previous",
): number | null {
  if (optionCount === 0) return null;
  if (direction === "next") {
    return currentIndex < 0 || currentIndex === optionCount - 1 ? 0 : currentIndex + 1;
  }
  return currentIndex <= 0 ? optionCount - 1 : currentIndex - 1;
}

export function shouldConsumeRuntimePickerOutsidePointer(
  guardParentDialogDismissal: boolean,
  targetInsideParentDialog: boolean,
): boolean {
  return guardParentDialogDismissal && !targetInsideParentDialog;
}

export function alignRuntimeOptionToTop(
  list: Pick<HTMLElement, "clientHeight" | "scrollHeight" | "scrollTop" | "getBoundingClientRect">,
  option: Pick<HTMLElement, "getBoundingClientRect">,
) {
  const listRect = list.getBoundingClientRect();
  const optionRect = option.getBoundingClientRect();
  const requestedTop = list.scrollTop + optionRect.top - listRect.top;
  const maximumTop = Math.max(0, list.scrollHeight - list.clientHeight);
  list.scrollTop = Math.min(Math.max(0, requestedTop), maximumTop);
}
