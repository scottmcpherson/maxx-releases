import type { ReactNode } from "react";
import { cn } from "../lib/utils";
import { useAppStore } from "../store/appStore";
import { beginWindowDrag } from "../windowDrag";

export function PageTitlebar({ children }: { children?: ReactNode }) {
  const sidebarOpen = useAppStore((state) => state.sidebarOpen);

  return (
    <header
      data-slot="page-titlebar"
      className={cn(
        "flex h-[var(--titlebar-height)] shrink-0 items-center gap-2 pe-3 [-webkit-app-region:drag]",
        sidebarOpen ? "ps-3" : "ps-[var(--collapsed-content-clearance)]",
      )}
      onMouseDown={beginWindowDrag}
    >
      {!sidebarOpen && <span className="window-sidebar-toggle-cutout" aria-hidden="true" />}
      {children}
    </header>
  );
}
