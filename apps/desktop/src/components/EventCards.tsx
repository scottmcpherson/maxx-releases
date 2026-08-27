// Runtime cards: commands, tools, file changes, plans, diffs, usage, warnings,
// errors, and interactive approval/question cards.

import { useEffect, useState } from "react";
import {
  BookOpenIcon,
  FileDiffIcon,
  PencilIcon,
  SquareTerminalIcon,
  WrenchIcon,
  type LucideIcon,
} from "lucide-react";
import {
  EventKind,
  ProviderRuntimeEvent,
  RuntimeArtifact,
  RuntimeDecisionKind,
  RuntimeInteractionDecision,
  RuntimeQuestion,
} from "../contract/types";
import type {
  ActivityGroupTimelineItem,
  ActivityTimelineItem,
} from "../contract/activityGroups";
import { ipc } from "../ipc";
import { browserArtifactDataURL } from "../browser";
import { objectURLFromBase64, scheduleMediaLoad, type RevocableMediaURL } from "../mediaLifecycle";
import { cn } from "../lib/utils";
import { formatActivityName } from "../lib/activityName";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "./ui/card";
import { Input } from "./ui/input";
import { Skeleton } from "./ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "./ui/toggle-group";
import { TimelineDisclosure } from "./TimelineDisclosure";
import { useViewportMedia } from "./useViewportMedia";
import { rendererSafeModeEnabled } from "../rendererRecovery";
import {
  mediaDimensionKey,
  mediaFrameStyle,
  pngDimensionsFromBase64,
  readMediaDimensions,
  rememberMediaDimensions,
  type MediaDimensions,
} from "../mediaDimensions";

const ROW_KINDS = new Set<string>([
  EventKind.command,
  EventKind.tool,
  EventKind.fileChange,
  EventKind.diff,
]);

interface ActivityCardProps {
  event: ProviderRuntimeEvent;
  threadID: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export function ActivityCard({ event, threadID, open, onOpenChange }: ActivityCardProps) {
  const payload = event.payload;
  if (event.kind === EventKind.usage) return null;
  if (event.kind === EventKind.plan && payload.plan) {
    return (
      <Card size="sm" className="gap-3 border-border/70 bg-card/80">
        <CardHeader className="px-3 py-0"><CardTitle className="text-sm">Plan</CardTitle></CardHeader>
        <CardContent className="px-3">
          <ul className="flex list-none flex-col gap-1.5 p-0 text-sm">
            {payload.plan.map((step) => (
              <li key={step.id} className={cn("flex items-start gap-2", step.state === "completed" && "text-muted-foreground line-through")}>
                <span className={cn("shrink-0 text-primary", step.state === "completed" && "text-muted-foreground")} aria-hidden="true">{step.state === "completed" ? "✓" : "○"}</span>
                <span>{step.title}</span>
              </li>
            ))}
          </ul>
        </CardContent>
      </Card>
    );
  }
  if (ROW_KINDS.has(event.kind)) {
    return (
      <ActivityRow
        event={event}
        threadID={threadID}
        open={open}
        onOpenChange={onOpenChange}
      />
    );
  }

  const title = event.kind === EventKind.error
    ? payload.error?.message ?? "Error"
    : payload.title ?? (event.kind === EventKind.warning ? "Warning" : event.kind);
  const detail = payload.detail ?? payload.error?.detail;
  const isError = event.kind === EventKind.error;
  return (
    <Alert variant={isError ? "destructive" : "default"} className="gap-2 bg-card/80">
      <AlertTitle>{title}</AlertTitle>
      {detail && <AlertDescription><pre className="max-h-64 max-w-full overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 font-mono text-xs text-foreground">{detail}</pre></AlertDescription>}
      {payload.error?.suggestedAction && <AlertDescription>{payload.error.suggestedAction}</AlertDescription>}
    </Alert>
  );
}

interface ActivityGroupCardProps {
  group: ActivityGroupTimelineItem;
  threadID: string;
  open: boolean;
  openItemKeys: ReadonlySet<string>;
  onOpenChange: (open: boolean) => void;
  onItemOpenChange: (key: string, open: boolean) => void;
}

export function ActivityGroupCard({
  group,
  threadID,
  open,
  openItemKeys,
  onOpenChange,
  onItemOpenChange,
}: ActivityGroupCardProps) {
  const current = currentActivity(group.items);
  if (!current) return null;

  const sharedData = {
    "data-activity-group": group.key,
    "data-activity-group-live": group.live ? "true" : "false",
    "data-activity-count": group.items.length,
  } as const;

  if (group.items.length === 1) {
    return (
      <div {...sharedData}>
        <ActivityCard
          event={current.event}
          threadID={threadID}
          open={openItemKeys.has(current.key)}
          onOpenChange={(nextOpen) => {
            onItemOpenChange(current.key, nextOpen);
            if (group.live) onOpenChange(nextOpen);
          }}
        />
      </div>
    );
  }

  const activeCount = group.items.filter(isActiveActivity).length;
  const summary = group.live
    ? <ActivitySummary event={current.event} activeCount={activeCount} />
    : <CompletedActivitySummary items={group.items} />;

  return (
    <div {...sharedData}>
      <TimelineDisclosure
        summary={summary}
        leadingIcon={(
          <ActivityGlyph
            category={group.live
              ? activityCategoryForEvent(current.event)
              : groupActivityCategory(group.items)}
          />
        )}
        open={open}
        onOpenChange={(nextOpen) => {
          onOpenChange(nextOpen);
          if (nextOpen && group.live) onItemOpenChange(current.key, true);
        }}
        contentClassName="flex flex-col gap-1.5"
      >
        {group.items.map((item) => (
          <ActivityCard
            key={item.key}
            event={item.event}
            threadID={threadID}
            open={openItemKeys.has(item.key)}
            onOpenChange={(nextOpen) => onItemOpenChange(item.key, nextOpen)}
          />
        ))}
      </TimelineDisclosure>
    </div>
  );
}

function ActivityRow({ event, threadID, open, onOpenChange }: ActivityCardProps) {
  const payload = event.payload;
  const detail = payload.command ?? payload.tool?.input ?? payload.detail;
  const output = payload.output ?? payload.tool?.output ?? payload.diff;
  const files = payload.files;
  const imageArtifacts = (payload.artifacts ?? []).filter((artifact) => artifact.mimeType.startsWith("image/"));
  const hasBody = !!(detail || output || (files && files.length > 0));
  const summary = <ActivitySummary event={event} />;
  const leadingIcon = <ActivityGlyph category={activityCategoryForEvent(event)} />;

  const row = !hasBody ? (
    <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
      {leadingIcon}
      {summary}
    </div>
  ) : (
    <TimelineDisclosure
      summary={summary}
      leadingIcon={leadingIcon}
      contentClassName="flex flex-col gap-1.5"
      open={open}
      onOpenChange={onOpenChange}
    >
      {detail && <pre className={cn("max-h-64 max-w-full overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 font-mono text-xs text-muted-foreground", event.kind === EventKind.command && "before:content-['$ ']")}>{detail}</pre>}
      {files && files.length > 0 && (
        <ul className="flex list-none flex-col gap-1 p-0 text-xs">
          {files.map((file) => <li key={file.path} className="flex justify-between gap-2"><code className="min-w-0 truncate">{file.path}</code><span className="shrink-0 text-primary">{file.changeType}</span></li>)}
        </ul>
      )}
      {output && <pre className="max-h-64 max-w-full overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 font-mono text-xs text-muted-foreground">{output}</pre>}
    </TimelineDisclosure>
  );

  if (imageArtifacts.length === 0) return row;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {row}
      <div className="flex min-w-0 flex-col gap-2">
        {imageArtifacts.map((artifact) => <BrowserArtifactImage key={artifact.id} artifact={artifact} threadID={threadID} />)}
      </div>
    </div>
  );
}

function ActivitySummary({
  event,
  activeCount = 0,
}: {
  event: ProviderRuntimeEvent;
  activeCount?: number;
}) {
  const payload = event.payload;
  const verb = event.kind === EventKind.command
    ? "Run"
    : event.kind === EventKind.fileChange
      ? "Edit"
      : event.kind === EventKind.diff
        ? "Diff"
        : formatActivityName(payload.tool?.name ?? "Tool") || "Tool";
  const rawTitle = event.kind === EventKind.command
    ? payload.title ?? payload.command
    : event.kind === EventKind.tool
      ? payload.title ?? payload.tool?.input
      : payload.title ?? payload.files?.map((file) => file.path).join(", ");
  const summaryTitle = firstLine(rawTitle);
  const title = summaryTitle && formatActivityName(summaryTitle) !== verb ? summaryTitle : undefined;
  const state = payload.state ?? payload.tool?.state;
  const active = state === "pending" || state === "running";

  return (
    <span
      className="flex min-w-0 flex-1 items-center gap-1.5"
      data-activity-shimmer={active ? "true" : undefined}
    >
      <span className={cn("flex min-w-0 items-center gap-1.5", active && "activity-text-shimmer")}>
        <span className="shrink-0 font-medium">{verb}</span>
        {title && (
          <span className={cn("min-w-0 truncate", active ? "opacity-75" : "text-muted-foreground/75")}>
            {title}
          </span>
        )}
      </span>
      {active && <span className="sr-only">working</span>}
      {state === "failed" && <Badge variant="destructive">failed</Badge>}
      {state === "waiting" && <Badge variant="secondary">waiting</Badge>}
      {activeCount > 1 && <Badge variant="secondary">{activeCount} active</Badge>}
    </span>
  );
}

const READ_TOOL_NAMES = new Set(["read", "read_file", "read_many_files"]);
const EDIT_TOOL_NAMES = new Set(["apply_patch", "edit_file", "write_file"]);
const COMMAND_TOOL_NAMES = new Set(["exec_command", "shell", "bash"]);

type ActivityCategory = "edited" | "read" | "ran" | "reviewed" | "used";

const ACTIVITY_CATEGORY_LABELS: Array<[ActivityCategory, string]> = [
  ["edited", "edited files"],
  ["read", "read files"],
  ["ran", "ran commands"],
  ["reviewed", "reviewed diffs"],
  ["used", "used tools"],
];

function activityCategoryForEvent(event: ProviderRuntimeEvent): ActivityCategory {
  if (event.kind === EventKind.fileChange) return "edited";
  if (event.kind === EventKind.command) return "ran";
  if (event.kind === EventKind.diff) return "reviewed";
  const toolName = (event.payload.tool?.name ?? "")
    .split(":", 1)[0]
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  if (READ_TOOL_NAMES.has(toolName)) return "read";
  if (EDIT_TOOL_NAMES.has(toolName)) return "edited";
  if (COMMAND_TOOL_NAMES.has(toolName)) return "ran";
  return "used";
}

function activityCategory(item: ActivityTimelineItem): ActivityCategory {
  return activityCategoryForEvent(item.event);
}

function groupActivityCategory(items: ActivityTimelineItem[]): ActivityCategory {
  const categories = new Set(items.map(activityCategory));
  return categories.size === 1 ? categories.values().next().value ?? "used" : "used";
}

const ACTIVITY_ICONS: Record<ActivityCategory, LucideIcon> = {
  edited: PencilIcon,
  read: BookOpenIcon,
  ran: SquareTerminalIcon,
  reviewed: FileDiffIcon,
  used: WrenchIcon,
};

function ActivityGlyph({ category }: { category: ActivityCategory }) {
  const Icon = ACTIVITY_ICONS[category];
  return (
    <Icon
      aria-hidden="true"
      data-activity-icon={category}
      size={14}
      strokeWidth={1.8}
      className="shrink-0 text-muted-foreground"
    />
  );
}

function activityState(item: ActivityTimelineItem) {
  return item.event.payload.state ?? item.event.payload.tool?.state;
}

function isActiveActivity(item: ActivityTimelineItem): boolean {
  const state = activityState(item);
  return state === "pending" || state === "running" || state === "waiting";
}

function currentActivity(items: ActivityTimelineItem[]): ActivityTimelineItem | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (isActiveActivity(items[index])) return items[index];
  }
  return items.at(-1);
}

function CompletedActivitySummary({ items }: { items: ActivityTimelineItem[] }) {
  const categories = new Set(items.map(activityCategory));
  const phrases = ACTIVITY_CATEGORY_LABELS
    .filter(([category]) => categories.has(category))
    .map(([, label]) => label);
  const label = phrases.join(", ");
  const failed = items.filter((item) => activityState(item) === "failed").length;
  const waiting = items.filter((item) => activityState(item) === "waiting").length;

  return (
    <>
      <span className="min-w-0 truncate font-medium">
        {label ? `${label.charAt(0).toUpperCase()}${label.slice(1)}` : "Used tools"}
      </span>
      {failed > 0 && <Badge variant="destructive">{failed} failed</Badge>}
      {waiting > 0 && <Badge variant="secondary">{waiting} waiting</Badge>}
    </>
  );
}

function BrowserArtifactImage({ artifact, threadID }: { artifact: RuntimeArtifact; threadID: string }) {
  const dimensionKey = mediaDimensionKey("browser-artifact", threadID, artifact.id);
  const [viewportRef, active] = useViewportMedia();
  const [source, setSource] = useState<RevocableMediaURL | null>(null);
  const [error, setError] = useState(false);
  const [renderReady, setRenderReady] = useState(false);
  const [mediaDimensions, setMediaDimensions] = useState<MediaDimensions | null>(
    () => readMediaDimensions(dimensionKey),
  );

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let resource: RevocableMediaURL | null = null;
    setSource(null);
    setError(false);
    setRenderReady(false);
    setMediaDimensions(readMediaDimensions(dimensionKey));
    const scheduled = scheduleMediaLoad(async () => {
      const content = await ipc.browserUiArtifact(threadID, artifact.id);
      browserArtifactDataURL(content);
      return {
        resource: objectURLFromBase64(content.mimeType, content.dataBase64),
        dimensions: content.mimeType.toLowerCase() === "image/png"
          ? pngDimensionsFromBase64(content.dataBase64)
          : null,
      };
    }, (discarded) => discarded.resource.release());
    void scheduled.promise
      .then((loaded) => {
        resource = loaded.resource;
        if (cancelled) loaded.resource.release();
        else {
          if (loaded.dimensions) {
            rememberMediaDimensions(dimensionKey, loaded.dimensions);
            setMediaDimensions(loaded.dimensions);
          }
          setSource(loaded.resource);
        }
      })
      .catch((reason: unknown) => {
        if (!cancelled && !(reason instanceof DOMException && reason.name === "AbortError")) setError(true);
      });
    return () => {
      cancelled = true;
      scheduled.cancel();
      resource?.release();
    };
  }, [active, artifact.id, dimensionKey, threadID]);

  let content;
  if (error) content = <Alert variant="destructive" role="status"><AlertDescription>Screenshot unavailable</AlertDescription></Alert>;
  else if (rendererSafeModeEnabled) content = <Alert role="status"><AlertDescription>Screenshot paused in safe mode</AlertDescription></Alert>;
  else if (!source) content = (
    <Skeleton
      className="max-w-full rounded-xl"
      style={mediaFrameStyle(mediaDimensions, 460)}
      aria-label="Loading browser screenshot"
    />
  );
  else content = (
    <figure className="flex max-w-full flex-col items-start gap-1.5" style={mediaFrameStyle(mediaDimensions, 460)}>
      <div className="w-full overflow-hidden rounded-xl border border-border bg-muted" style={{ aspectRatio: mediaFrameStyle(mediaDimensions, 460).aspectRatio }}>
        <img
          loading="lazy"
          decoding="async"
          className="block size-full object-contain"
          src={source.url}
          alt={artifact.title ?? "Browser screenshot"}
          onLoad={(event) => {
            const dimensions = {
              width: event.currentTarget.naturalWidth,
              height: event.currentTarget.naturalHeight,
            };
            rememberMediaDimensions(dimensionKey, dimensions);
            setMediaDimensions(dimensions);
            setRenderReady(true);
          }}
          onError={() => setError(true)}
        />
      </div>
      {artifact.title ? <figcaption className="text-xs text-muted-foreground">{artifact.title}</figcaption> : null}
    </figure>
  );
  return <div ref={viewportRef} data-media-state={error ? "error" : source && renderReady ? "loaded" : active ? "loading" : "deferred"}>{content}</div>;
}

function firstLine(text: string | undefined): string | undefined {
  const line = text?.split("\n")[0]?.trim();
  if (!line) return undefined;
  return line.length > 80 ? `${line.slice(0, 80)}…` : line;
}

function approvalOptionPosition(kind: RuntimeDecisionKind): number {
  switch (kind) {
    case "cancel": return 0;
    case "deny": return 1;
    case "approveForSession": return 2;
    case "approve": return 3;
  }
}

export function InteractionCard({
  event,
  resolved,
  onResolve,
}: {
  event: ProviderRuntimeEvent;
  resolved: string | null;
  onResolve: (decision: RuntimeInteractionDecision) => void;
}) {
  if (event.kind === EventKind.approvalRequest && event.payload.approval) {
    const approval = event.payload.approval;
    const orderedOptions = [...approval.options].sort(
      (left, right) => approvalOptionPosition(left.kind) - approvalOptionPosition(right.kind),
    );
    return (
      <Card size="sm" className="border-border bg-card">
        <CardHeader className="flex-row items-center justify-between px-3 py-0">
          <CardTitle className="truncate text-sm">{approval.title}</CardTitle>
          <Badge variant="secondary">approval</Badge>
        </CardHeader>
        <CardContent className="flex flex-col gap-2 px-3">
          {approval.command && <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 font-mono text-xs">{approval.command}</pre>}
          {approval.detail && <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 font-mono text-xs">{approval.detail}</pre>}
          {resolved ? <p className="text-xs text-muted-foreground">Resolved: {resolved}</p> : (
            <div className="flex flex-wrap justify-end gap-1.5">
              {orderedOptions.map((option) => (
                <Button key={option.id} variant={option.kind === "approve" ? "default" : option.kind === "deny" ? "destructive" : "secondary"} size="sm" onClick={() => onResolve({ kind: option.kind, selectedOptionIDs: option.nativeValue ? [option.nativeValue] : [], textAnswers: {} })}>{option.title}</Button>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    );
  }
  if (event.kind === EventKind.userInputRequest && event.payload.userInput) {
    return <QuestionCard questions={event.payload.userInput.questions} resolved={resolved} onResolve={onResolve} />;
  }
  return null;
}

function QuestionCard({
  questions,
  resolved,
  onResolve,
}: {
  questions: RuntimeQuestion[];
  resolved: string | null;
  onResolve: (decision: RuntimeInteractionDecision) => void;
}) {
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [text, setText] = useState<Record<string, string>>({});

  const submit = () => {
    const selectedOptionIDs = Object.entries(selected).flatMap(([questionID, options]) => options.map((option) => `${questionID}:${option}`));
    const textAnswers: Record<string, string> = {};
    for (const [questionID, answer] of Object.entries(text)) if (answer.trim()) textAnswers[questionID] = answer;
    onResolve({ selectedOptionIDs, textAnswers });
  };

  return (
    <Card size="sm" className="border-border bg-card">
      <CardHeader className="flex-row items-center justify-between px-3 py-0"><CardTitle className="text-sm">Provider question</CardTitle><Badge variant="secondary">input</Badge></CardHeader>
      <CardContent className="flex flex-col gap-3 px-3">
        {questions.map((question) => (
          <div key={question.id} className="flex flex-col gap-1.5">
            {question.header && <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{question.header}</p>}
            <p className="text-sm leading-snug">{question.prompt}</p>
            {question.options.length > 0 ? (
              <ToggleGroup
                multiple={question.answerKind === "multiSelect"}
                value={selected[question.id] ?? []}
                onValueChange={(value) => setSelected((current) => ({ ...current, [question.id]: value }))}
                disabled={!!resolved}
                className="flex flex-wrap"
              >
                {question.options.map((option) => <ToggleGroupItem key={option.id} value={option.id} variant="outline" size="sm" title={option.description}>{option.label}</ToggleGroupItem>)}
              </ToggleGroup>
            ) : (
              <Input disabled={!!resolved} placeholder="Type an answer…" value={text[question.id] ?? ""} onChange={(event) => setText((current) => ({ ...current, [question.id]: event.target.value }))} />
            )}
          </div>
        ))}
        {resolved ? <p className="text-xs text-muted-foreground">Resolved: {resolved}</p> : (
          <div className="flex gap-1.5">
            <Button variant="default" size="sm" onClick={submit}>Submit</Button>
            <Button variant="destructive" size="sm" onClick={() => onResolve({ kind: "cancel", selectedOptionIDs: [], textAnswers: {} })}>Cancel</Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
