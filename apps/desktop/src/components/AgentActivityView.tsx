import { useMemo, useState } from "react";
import { buildAgentRuns, isAgentActive, type AgentRun } from "@/contract/agentActivity";
import {
  providerDisplayName,
  type AgentDefinition,
  type AgentDelegation,
  type ChatMessage,
  type ChatProvider,
  type ChatThread,
  type ProviderRuntimeEvent,
  type RuntimeAgentStatus,
} from "@/contract/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import { AgentAvatar } from "./AgentAvatar";
import { Icons } from "./Icons";

const EMPTY_DELEGATIONS: AgentDelegation[] = [];
const EMPTY_AGENTS: AgentDefinition[] = [];
const EMPTY_THREADS: ChatThread[] = [];

export interface DisplayAgentRun extends AgentRun {
  displayID: string;
  source: "native" | "maxx";
  provider: ChatProvider;
  agent?: AgentDefinition;
  childThread?: ChatThread;
  task?: string;
  attempt?: number;
  needsAttention?: string;
  requiresAttention?: boolean;
}

function managedStatus(delegation: AgentDelegation): RuntimeAgentStatus {
  if (delegation.needsAttention || delegation.status === "needs_attention") return "waiting";
  if (delegation.status) return delegation.status;
  if (delegation.terminalState === "completed") return "completed";
  if (delegation.terminalState === "failed") return "failed";
  if (delegation.terminalState === "cancelled" || delegation.terminalState === "interrupted") {
    return "cancelled";
  }
  return "pending";
}

function latestAssistantMessage(messages: ChatMessage[] | undefined): string | undefined {
  if (!messages) return undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === "assistant" && message.content.trim()) return message.content;
  }
  return undefined;
}

/** Convert durable Maxx delegations into the same presentation model as native runs. */
export function buildManagedAgentRuns({
  delegations,
  agents,
  childThreads,
  fallbackProvider,
}: {
  delegations: AgentDelegation[];
  agents: AgentDefinition[];
  childThreads: ChatThread[];
  fallbackProvider: ChatProvider;
}): DisplayAgentRun[] {
  const agentsByID = new Map(agents.map((agent) => [agent.id, agent]));
  const threadsByID = new Map(childThreads.map((thread) => [thread.id, thread]));
  return delegations.map((delegation) => {
    const agent = agentsByID.get(delegation.agentID);
    const childThread = threadsByID.get(delegation.childThreadID);
    const provider = delegation.provider ?? agent?.provider ?? childThread?.provider ?? fallbackProvider;
    const task = delegation.task?.trim() || childThread?.title || "Delegated task";
    return {
      id: delegation.id,
      displayID: `maxx:${delegation.id}`,
      source: "maxx",
      provider,
      title: delegation.agentName?.trim() || agent?.name || "Maxx agent",
      role: "Maxx agent",
      model: delegation.model || agent?.model || childThread?.model,
      status: managedStatus(delegation),
      detail: delegation.detail || delegation.needsAttention || task,
      output: delegation.output || latestAssistantMessage(childThread?.messages),
      turnID: delegation.parentTurnID || `delegation:${delegation.id}`,
      startedAt: delegation.createdAt ?? childThread?.createdAt ?? 0,
      updatedAt: delegation.updatedAt ?? childThread?.updatedAt ?? delegation.createdAt ?? 0,
      agent,
      childThread,
      task,
      attempt: delegation.attempt,
      needsAttention: delegation.needsAttention,
      requiresAttention: delegation.status === "needs_attention" || Boolean(delegation.needsAttention),
    };
  });
}

function AgentBadge({ run }: { run: DisplayAgentRun }) {
  if (run.source === "maxx" && run.agent) {
    return (
      <AgentAvatar
        name={run.agent.name}
        colorHex={run.agent.colorHex}
        emoji={run.agent.emoji}
        imagePath={run.agent.imagePath}
        size={28}
      />
    );
  }
  return (
    <Badge
      variant={run.status === "failed" ? "destructive" : isAgentActive(run.status) ? "default" : "secondary"}
      className="size-7 rounded-full p-0"
      aria-label={run.status}
    >
      <Icons.agent />
    </Badge>
  );
}

function statusLabel(run: DisplayAgentRun): string {
  return run.requiresAttention ? "needs attention" : run.status;
}

function depthFor(run: DisplayAgentRun, runsByID: Map<string, DisplayAgentRun>): number {
  let depth = 0;
  let parentID = run.parentID;
  const seen = new Set<string>();
  while (parentID && runsByID.has(`native:${parentID}`) && !seen.has(parentID)) {
    seen.add(parentID);
    depth += 1;
    parentID = runsByID.get(`native:${parentID}`)?.parentID;
  }
  return depth;
}

function AgentListRow({
  run,
  depth,
  onSelect,
}: {
  run: DisplayAgentRun;
  depth: number;
  onSelect: (displayID: string) => void;
}) {
  const source = run.source === "maxx"
    ? `Maxx agent · ${providerDisplayName(run.provider)}`
    : `Native ${providerDisplayName(run.provider)}`;
  const description = [source, run.source === "native" ? run.role : null, run.model]
    .filter(Boolean)
    .join(" · ");
  const inset = Math.min(depth, 3) * 16;
  return (
    <Item
      render={<button type="button" onClick={() => onSelect(run.displayID)} />}
      size="sm"
      className="flex-nowrap px-0 text-left"
      style={{ marginLeft: `${inset}px`, width: `calc(100% - ${inset}px)` }}
      aria-label={`View ${run.title} output`}
    >
      <ItemMedia variant="icon"><AgentBadge run={run} /></ItemMedia>
      <ItemContent className="min-w-0">
        <ItemTitle>{run.title}</ItemTitle>
        <ItemDescription className="truncate">{description}</ItemDescription>
      </ItemContent>
      <ItemActions>
        <Badge variant={run.status === "failed" ? "destructive" : "secondary"} className="capitalize">
          {statusLabel(run)}
        </Badge>
        <Icons.chevronRight />
      </ItemActions>
    </Item>
  );
}

function AgentGroup({
  title,
  runs,
  runsByID,
  emptyText,
  onSelect,
}: {
  title: string;
  runs: DisplayAgentRun[];
  runsByID: Map<string, DisplayAgentRun>;
  emptyText: string;
  onSelect: (displayID: string) => void;
}) {
  return (
    <section className="flex flex-col gap-2" aria-label={`${title} subagents`}>
      <h2 className="text-xs font-medium text-muted-foreground">{title} · {runs.length}</h2>
      {runs.length === 0 ? (
        <p className="text-sm text-muted-foreground">{emptyText}</p>
      ) : (
        <ItemGroup className="gap-1">
          {runs.map((run) => (
            <AgentListRow
              key={run.displayID}
              run={run}
              depth={depthFor(run, runsByID)}
              onSelect={onSelect}
            />
          ))}
        </ItemGroup>
      )}
    </section>
  );
}

function ChildTranscript({ thread }: { thread: ChatThread }) {
  if (thread.messages.length === 0) return null;
  return (
    <section className="flex flex-col gap-2" aria-label="Agent chat transcript">
      <h2 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Agent chat</h2>
      {thread.messages.map((message) => (
        <div key={message.id} className="rounded-lg border border-border bg-muted/40 p-2.5">
          <strong className="text-xs font-medium capitalize text-muted-foreground">{message.role}</strong>
          <p className="mt-1 whitespace-pre-wrap text-sm text-foreground">{message.content}</p>
        </div>
      ))}
    </section>
  );
}

export function AgentActivityDetail({ run, onBack }: { run: DisplayAgentRun; onBack: () => void }) {
  const source = run.source === "maxx"
    ? `Maxx agent · ${providerDisplayName(run.provider)}`
    : `Native ${providerDisplayName(run.provider)}`;
  const metadata = [source, run.source === "native" ? run.role : null, run.model]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex min-w-0 items-center gap-2 p-2">
        <Button variant="ghost" size="icon-sm" onClick={onBack} aria-label="Back to Subagents">
          <Icons.chevronLeft />
        </Button>
        <AgentBadge run={run} />
        <span className="flex min-w-0 flex-1 flex-col">
          <strong className="truncate text-sm font-medium text-foreground">{run.title}</strong>
          <span className="truncate text-xs text-muted-foreground">{metadata}</span>
        </span>
        <Badge variant={run.status === "failed" ? "destructive" : "secondary"} className="capitalize">
          {statusLabel(run)}
        </Badge>
      </header>
      <Separator />
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <div className="flex flex-col gap-4 text-sm leading-relaxed">
          {run.task && <p className="whitespace-pre-wrap text-muted-foreground">{run.task}</p>}
          {run.needsAttention && (
            <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-foreground">
              Needs attention: {run.needsAttention}
            </p>
          )}
          {run.attempt && run.attempt > 1 && (
            <p className="text-xs text-muted-foreground">Attempt {run.attempt}</p>
          )}
          {run.detail && run.detail !== run.task && run.detail !== run.needsAttention && (
            <p className="whitespace-pre-wrap text-muted-foreground">{run.detail}</p>
          )}
          {run.output && <pre className="whitespace-pre-wrap font-sans text-foreground">{run.output}</pre>}
          {run.provider === "cursor" && run.source === "native" && !run.output && !isAgentActive(run.status) && (
            <p className="text-muted-foreground">
              Cursor ACP reports that this subagent completed, but does not include the subagent&apos;s final response.
            </p>
          )}
          {!run.detail && !run.output && isAgentActive(run.status) && (
            <p className="text-muted-foreground">This subagent has not produced output yet.</p>
          )}
          {run.provider !== "cursor" && !run.detail && !run.output && !isAgentActive(run.status) && (
            <p className="text-muted-foreground">No output was reported.</p>
          )}
          {run.childThread && <ChildTranscript thread={run.childThread} />}
        </div>
      </div>
    </div>
  );
}

export function AgentActivityView({
  provider,
  events,
  delegations = EMPTY_DELEGATIONS,
  agents = EMPTY_AGENTS,
  childThreads = EMPTY_THREADS,
  selectedRunID: controlledSelectedRunID,
  onSelectedRunIDChange,
}: {
  provider: ChatProvider;
  events: ProviderRuntimeEvent[];
  delegations?: AgentDelegation[];
  agents?: AgentDefinition[];
  childThreads?: ChatThread[];
  selectedRunID?: string | null;
  onSelectedRunIDChange?: (displayID: string | null) => void;
}) {
  const runs = useMemo<DisplayAgentRun[]>(() => {
    const nativeRuns = buildAgentRuns(events).map((run) => ({
      ...run,
      displayID: `native:${run.id}`,
      source: "native" as const,
      provider,
    }));
    const managedRuns = buildManagedAgentRuns({
      delegations,
      agents,
      childThreads,
      fallbackProvider: provider,
    });
    return [...nativeRuns, ...managedRuns].sort(
      (left, right) => left.startedAt - right.startedAt || left.displayID.localeCompare(right.displayID),
    );
  }, [agents, childThreads, delegations, events, provider]);
  const runsByID = useMemo(() => new Map(runs.map((run) => [run.displayID, run])), [runs]);
  const activeRuns = useMemo(() => runs.filter((run) => isAgentActive(run.status)), [runs]);
  const doneRuns = useMemo(() => runs.filter((run) => !isAgentActive(run.status)), [runs]);
  const [internalSelectedRunID, setInternalSelectedRunID] = useState<string | null>(null);
  const selectedRunID = controlledSelectedRunID === undefined
    ? internalSelectedRunID
    : controlledSelectedRunID;
  const setSelectedRunID = onSelectedRunIDChange ?? setInternalSelectedRunID;
  const selectedRun = selectedRunID ? runsByID.get(selectedRunID) ?? null : null;

  if (runs.length === 0) {
    return (
      <Empty className="h-full rounded-none">
        <EmptyHeader>
          <EmptyMedia variant="icon"><Icons.agent /></EmptyMedia>
          <EmptyTitle>No subagents yet</EmptyTitle>
          <EmptyDescription>
            Native {providerDisplayName(provider)} subagents and delegated Maxx agents will appear here.
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  if (selectedRun) {
    return <AgentActivityDetail run={selectedRun} onBack={() => setSelectedRunID(null)} />;
  }

  return (
    <div className="h-full min-h-0 overflow-y-auto">
      <div className="flex flex-col gap-5 p-4">
        <AgentGroup
          title="Active"
          runs={activeRuns}
          runsByID={runsByID}
          emptyText="No active subagents"
          onSelect={setSelectedRunID}
        />
        <AgentGroup
          title="Done"
          runs={doneRuns}
          runsByID={runsByID}
          emptyText="No completed subagents"
          onSelect={setSelectedRunID}
        />
      </div>
    </div>
  );
}
