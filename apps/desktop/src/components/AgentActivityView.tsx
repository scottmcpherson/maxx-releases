import { useMemo, useState } from "react";
import { buildAgentRuns, isAgentActive, type AgentRun } from "@/contract/agentActivity";
import { providerDisplayName, type ChatProvider, type ProviderRuntimeEvent } from "@/contract/types";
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
import { Icons } from "./Icons";

function AgentBadge({ run }: { run: AgentRun }) {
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

function depthFor(run: AgentRun, runsByID: Map<string, AgentRun>): number {
  let depth = 0;
  let parentID = run.parentID;
  const seen = new Set<string>();
  while (parentID && runsByID.has(parentID) && !seen.has(parentID)) {
    seen.add(parentID);
    depth += 1;
    parentID = runsByID.get(parentID)?.parentID;
  }
  return depth;
}

function AgentListRow({
  run,
  depth,
  onSelect,
}: {
  run: AgentRun;
  depth: number;
  onSelect: (runID: string) => void;
}) {
  const inset = Math.min(depth, 3) * 16;
  const description = [run.role, run.model].filter(Boolean).join(" · ");
  return (
    <Item
      render={<button type="button" onClick={() => onSelect(run.id)} />}
      size="sm"
      className="flex-nowrap px-0 text-left"
      style={{ marginLeft: `${inset}px`, width: `calc(100% - ${inset}px)` }}
      aria-label={`View ${run.title} output`}
    >
      <ItemMedia variant="icon"><AgentBadge run={run} /></ItemMedia>
      <ItemContent className="min-w-0">
        <ItemTitle>{run.title}</ItemTitle>
        {description && <ItemDescription className="truncate">{description}</ItemDescription>}
      </ItemContent>
      <ItemActions><Icons.chevronRight /></ItemActions>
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
  runs: AgentRun[];
  runsByID: Map<string, AgentRun>;
  emptyText: string;
  onSelect: (runID: string) => void;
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
              key={run.id}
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

function AgentOutput({
  provider,
  run,
  onBack,
}: {
  provider: ChatProvider;
  run: AgentRun;
  onBack: () => void;
}) {
  const metadata = [run.role, run.model].filter(Boolean).join(" · ");
  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex min-w-0 items-center gap-2 p-2">
        <Button variant="ghost" size="icon-sm" onClick={onBack} aria-label="Back to Subagents">
          <Icons.chevronLeft />
        </Button>
        <AgentBadge run={run} />
        <span className="flex min-w-0 flex-1 flex-col">
          <strong className="truncate text-sm font-medium text-foreground">{run.title}</strong>
          {metadata && <span className="truncate text-xs text-muted-foreground">{metadata}</span>}
        </span>
        <Badge variant={run.status === "failed" ? "destructive" : "secondary"} className="capitalize">
          {run.status}
        </Badge>
      </header>
      <Separator />
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <div className="flex flex-col gap-4 text-sm leading-relaxed">
          {run.detail && <p className="whitespace-pre-wrap text-muted-foreground">{run.detail}</p>}
          {run.output && <pre className="whitespace-pre-wrap font-sans text-foreground">{run.output}</pre>}
          {provider === "cursor" && !run.output && !isAgentActive(run.status) && (
            <p className="text-muted-foreground">
              Cursor ACP reports that this subagent completed, but does not include the subagent&apos;s final response.
            </p>
          )}
          {!run.detail && !run.output && isAgentActive(run.status) && (
            <p className="text-muted-foreground">This subagent has not produced output yet.</p>
          )}
          {provider !== "cursor" && !run.detail && !run.output && !isAgentActive(run.status) && (
            <p className="text-muted-foreground">No output was reported.</p>
          )}
        </div>
      </div>
    </div>
  );
}

export function AgentActivityView({
  provider,
  events,
}: {
  provider: ChatProvider;
  events: ProviderRuntimeEvent[];
}) {
  const runs = useMemo(() => buildAgentRuns(events), [events]);
  const runsByID = useMemo(() => new Map(runs.map((run) => [run.id, run])), [runs]);
  const activeRuns = useMemo(() => runs.filter((run) => isAgentActive(run.status)), [runs]);
  const doneRuns = useMemo(() => runs.filter((run) => !isAgentActive(run.status)), [runs]);
  const [selectedRunID, setSelectedRunID] = useState<string | null>(null);
  const selectedRun = selectedRunID ? runsByID.get(selectedRunID) ?? null : null;

  if (runs.length === 0) {
    return (
      <Empty className="h-full rounded-none">
        <EmptyHeader>
          <EmptyMedia variant="icon"><Icons.agent /></EmptyMedia>
          <EmptyTitle>No subagents yet</EmptyTitle>
          <EmptyDescription>
            Native {providerDisplayName(provider)} subagent activity will appear here automatically.
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  if (selectedRun) {
    return <AgentOutput provider={provider} run={selectedRun} onBack={() => setSelectedRunID(null)} />;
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
