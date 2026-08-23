import { useEffect, useState } from "react";
import type { AgentDefinition, AgentDelegation } from "@/contract/types";
import { cn } from "@/lib/utils";
import { AgentAvatar } from "./AgentAvatar";
import { Icons } from "./Icons";
import { Spinner } from "./ui/spinner";

const APPLE_EPOCH_OFFSET = 978_307_200;

function appleNow(): number {
  return Date.now() / 1_000 - APPLE_EPOCH_OFFSET;
}

export function delegationIsActive(delegation: AgentDelegation): boolean {
  return delegation.status === "pending"
    || delegation.status === "running"
    || delegation.status === "waiting";
}

export function delegationStatusText(delegation: AgentDelegation, name: string): string {
  if (delegation.status === "needs_attention" || delegation.needsAttention) {
    return `${name} needs attention`;
  }
  if (delegation.status === "completed" || delegation.terminalState === "completed") {
    return `${name} completed`;
  }
  if (delegation.status === "failed" || delegation.terminalState === "failed") {
    return `${name} failed`;
  }
  if (
    delegation.status === "cancelled"
    || delegation.terminalState === "cancelled"
    || delegation.terminalState === "interrupted"
  ) {
    return `${name} was cancelled`;
  }
  return `${name} is working…`;
}

export function formatDelegationElapsed(startedAt: number, endedAt: number): string {
  const seconds = Math.max(0, Math.floor(endedAt - startedAt));
  if (seconds < 60) return "<1m";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function DelegationStatusRow({
  delegation,
  agent,
  onOpen,
}: {
  delegation: AgentDelegation;
  agent?: AgentDefinition;
  onOpen: () => void;
}) {
  const active = delegationIsActive(delegation);
  const [, setTick] = useState(0);
  const name = delegation.agentName?.trim() || agent?.name || "Agent";
  const label = delegationStatusText(delegation, name);
  const endedAt = active ? appleNow() : Math.max(delegation.updatedAt, delegation.createdAt);
  const elapsed = formatDelegationElapsed(delegation.createdAt, endedAt);

  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setTick((value) => value + 1), 30_000);
    return () => window.clearInterval(timer);
  }, [active]);

  const attention = delegation.status === "needs_attention" || Boolean(delegation.needsAttention);
  const failed = delegation.status === "failed" || delegation.terminalState === "failed";

  return (
    <button
      type="button"
      className="mx-2 flex min-h-10 w-[calc(100%-1rem)] items-center gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2 text-left text-sm transition-colors hover:bg-muted"
      aria-label={`Open ${name} in Subagents, ${label}, duration ${elapsed}`}
      onClick={onOpen}
    >
      <AgentAvatar
        name={name}
        colorHex={agent?.colorHex}
        emoji={agent?.emoji}
        imagePath={agent?.imagePath}
        size={24}
      />
      <span className="min-w-0 flex-1 truncate font-medium text-foreground">{label}</span>
      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">· {elapsed}</span>
      {active && <Spinner className="size-3 shrink-0" aria-hidden="true" />}
      {!active && (
        <Icons.check
          className={cn("size-3.5 shrink-0 text-muted-foreground", (attention || failed) && "hidden")}
          aria-hidden="true"
        />
      )}
      {(attention || failed) && <Icons.warning className="size-3.5 shrink-0 text-amber-500" aria-hidden="true" />}
      <Icons.chevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
    </button>
  );
}
