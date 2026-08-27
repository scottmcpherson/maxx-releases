import type { ReactNode } from "react";
import { ChevronRightIcon } from "lucide-react";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "./ui/collapsible";
import { cn } from "../lib/utils";

export function TimelineDisclosure({
  summary,
  leadingIcon,
  children,
  contentClassName,
  open,
  onOpenChange,
}: {
  summary: ReactNode;
  leadingIcon?: ReactNode;
  children: ReactNode;
  contentClassName?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  return (
    <Collapsible
      className="min-w-0 text-xs text-muted-foreground"
      open={open}
      onOpenChange={onOpenChange}
    >
      <CollapsibleTrigger className="group flex w-full min-w-0 cursor-default items-center gap-1.5 rounded-sm text-left text-muted-foreground outline-none">
        {leadingIcon ? (
          <>
            <span className="flex shrink-0 items-center justify-center" aria-hidden="true">
              {leadingIcon}
            </span>
            <span className="flex min-w-0 items-center gap-1.5">{summary}</span>
            <ChevronRightIcon
              aria-hidden="true"
              data-disclosure-chevron="trailing"
              size={14}
              className="shrink-0 opacity-0 transition-[opacity,transform] duration-150 ease-out group-hover:opacity-100 group-focus-visible:opacity-100 group-data-panel-open:rotate-90 group-data-panel-open:opacity-100"
            />
            <span className="min-w-0 flex-1" aria-hidden="true" />
          </>
        ) : (
          <>
            <ChevronRightIcon
              aria-hidden="true"
              size={14}
              className="shrink-0 transition-transform duration-150 ease-out group-data-panel-open:rotate-90"
            />
            {summary}
          </>
        )}
      </CollapsibleTrigger>
      <CollapsibleContent className="h-[var(--collapsible-panel-height)] overflow-hidden transition-[height] duration-150 ease-out data-ending-style:h-0 data-starting-style:h-0">
        <div className={cn("min-w-0 max-w-full overflow-hidden pb-1 ps-5 pt-1.5", contentClassName)}>
          {children}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
