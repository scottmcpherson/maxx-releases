import type { AgentDefinition, RuntimeAgentStatus } from "@/contract/types";
import { cn } from "@/lib/utils";
import { AgentAvatar } from "./AgentAvatar";
import { Icons } from "./Icons";

export type SubagentStatus = RuntimeAgentStatus | "needs_attention";

export function subagentStatusText(status: SubagentStatus): string {
  switch (status) {
    case "pending": return "queued";
    case "running": return "started working";
    case "waiting": return "waiting";
    case "completed": return "finished";
    case "failed": return "failed";
    case "cancelled": return "cancelled";
    case "needs_attention": return "needs attention";
    case "idle": return "idle";
  }
}

export function SubagentStatusRow({
  name,
  status,
  agent,
  onOpen,
}: {
  name: string;
  status: SubagentStatus;
  agent?: AgentDefinition;
  onOpen: () => void;
}) {
  const statusText = subagentStatusText(status);
  const alert = status === "failed" || status === "needs_attention";

  return (
    <div className="flex min-w-0 items-center gap-2 py-0.5 text-xs">
      <button
        type="button"
        className="inline-flex h-7 min-w-0 max-w-[min(100%,20rem)] items-center gap-1.5 rounded-full border border-border bg-muted/35 px-2 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        aria-label={`Open ${name} in Subagents, ${statusText}`}
        onClick={onOpen}
      >
        {agent ? (
          <AgentAvatar
            name={name}
            colorHex={agent.colorHex}
            emoji={agent.emoji}
            imagePath={agent.imagePath}
            size={16}
          />
        ) : (
          <Icons.sparkles className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
        )}
        <span className="truncate font-medium">{name}</span>
      </button>
      <span
        className={cn(
          "shrink-0 text-muted-foreground",
          alert && "text-amber-500",
        )}
        role="status"
      >
        {statusText}
      </span>
    </div>
  );
}
