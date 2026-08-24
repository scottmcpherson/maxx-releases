export function rendererSafeModeFromSearch(search: string): boolean {
  return new URLSearchParams(search).get("maxx-renderer-safe-mode") === "1";
}

export const rendererSafeModeEnabled = typeof window !== "undefined"
  && rendererSafeModeFromSearch(window.location.search);

export function resumeFullRenderer(): void {
  void window.maxx.invoke("renderer_recovery_resume", {}).catch(() => undefined);
}
