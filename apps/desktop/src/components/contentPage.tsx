import type { ReactNode, Ref } from "react";
import { PageTitlebar } from "./PageTitlebar";

export function ContentPage({ children, headerAction, scrollRef }: {
  children: ReactNode;
  headerAction?: ReactNode;
  scrollRef?: Ref<HTMLDivElement>;
}) {
  return (
    <main className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
      <PageTitlebar>
        {headerAction && <div className="ms-auto flex items-center [-webkit-app-region:no-drag]">{headerAction}</div>}
      </PageTitlebar>
      <div ref={scrollRef} className="@container flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto overscroll-contain p-6 [overflow-anchor:none] *:shrink-0">
        <div className="mx-auto flex w-full max-w-[var(--content-max-width)] shrink-0 flex-col gap-6">
          {children}
        </div>
      </div>
    </main>
  );
}

export const contentPageHeaderClass = "flex items-start justify-between gap-4";

export const contentPageTitleClass = "text-xl font-semibold tracking-tight";

export const contentPageDescriptionClass =
  "max-w-2xl text-sm leading-relaxed text-muted-foreground";
