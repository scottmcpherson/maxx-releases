import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type UIEvent } from "react";
import { createPortal } from "react-dom";
import { useVirtualizer, type Virtualizer } from "@tanstack/react-virtual";
import { Streamdown } from "streamdown";
import { code } from "@streamdown/code";
import { BrainIcon } from "lucide-react";
import { delegationAgentStatus } from "../contract/agentActivity";
import { bylineAnchors, buildRows, rendersRow, TimelineRow } from "../contract/timelineRows";
import type { BrowserAnnotation } from "../browser";
import { pinnedScrollFloorCompensation, sentMessageSpacerHeight } from "../chatScroll";
import {
  boundedTimelineRange,
  estimateTimelineRowHeight,
  MAX_MOUNTED_TIMELINE_ROWS,
  shouldVirtualizeTimeline,
  TIMELINE_OVERSCAN_ROWS,
} from "../timelineVirtualization";
import {
  readTimelineRowHeight,
  rememberTimelineRowHeight,
  timelineWidthBucket,
} from "../timelineHeightCache";
import {
  AgentDefinition,
  ChatProject,
  ChatThread,
  WorkspaceDocument,
  isChatsProject,
  projectName,
  RuntimeInteractionDecision,
} from "../contract/types";
import { formatKeyboardShortcut } from "../keyboardShortcuts";
import { parseMessageContent } from "../media";
import { providerSupportsSteering } from "../messageQueue";
import { splitMentions } from "../mentions";
import { relativeTime } from "../relativeTime";
import { parseMaxxAgentChatCommand } from "../slashCommands";
import { threadPresentationKey, useAppStore } from "../store/appStore";
import { buildThreadPresentation } from "../store/threadPresentation";
import { showsPinnedSummary } from "../summary";
import { beginWindowDrag } from "../windowDrag";
import { ipc } from "../ipc";
import {
  threadWorkingDirectory,
} from "../git";
import { useDictation } from "../voice/useDictation";
import { DEFAULT_VOICE_SETTINGS } from "../voice/types";
import { useVoiceConversation } from "../voice/useVoiceConversation";
import { AgentAvatar } from "./AgentAvatar";
import { AgentHoverCard } from "./AgentHoverCard";
import { DictationButton, DictationStatus } from "./DictationButton";
import {
  composerPrimaryAction,
  StopGenerationActionButton,
  VoiceConversationActionButton,
  VoiceConversationControls,
} from "./VoiceConversationControls";
import { ActivityCard, ActivityGroupCard, InteractionCard } from "./EventCards";
import { ContextRail, SummaryToggle } from "./ThreadSummary";
import { Icons } from "./Icons";
import { MentionMenu, useMentionMenu } from "./MentionMenu";
import { MentionTextarea } from "./MentionTextarea";
import { SlashCommandMenu, useSlashCommandMenu } from "./SlashCommandMenu";
import { MessageMedia } from "./MessageMedia";
import { AttachFilesButton, PendingAttachmentStrip, useComposerAttachments, type ComposerAttachment } from "./ComposerAttachments";
import { RuntimePicker } from "./RuntimePicker";
import { QueuedMessages } from "./QueuedMessages";
import { BrowserAnnotationPills } from "./BrowserAnnotationPills";
import { SideThreadPanel } from "./SideThreadPanel";
import { SideThreadResizer } from "./SideThreadResizer";
import { TerminalView, type TerminalViewHandle } from "./TerminalView";
import { HostFolderPicker } from "./HostFolderPicker";
import { NewThreadContextBar } from "./NewThreadContextBar";
import { ProjectFolderIcon } from "./ProjectFolderIcon";
import { createChatTextSelection } from "../sideChat";
import { TextSelectionPill } from "./TextSelectionPill";
import { Button } from "./ui/button";
import { IconButton } from "./ui/icon-button";
import { Badge } from "./ui/badge";
import { Alert, AlertDescription } from "./ui/alert";
import { Bubble, BubbleContent } from "./ui/bubble";
import { Message, MessageContent } from "./ui/message";
import { Marker, MarkerContent } from "./ui/marker";
import { Spinner } from "./ui/spinner";
import { cn } from "../lib/utils";
import { formatActivityName } from "../lib/activityName";
import { TimelineDisclosure } from "./TimelineDisclosure";
import { SentAttachment } from "./SentAttachment";
import { SubagentStatusRow } from "./SubagentStatusRow";
import { rendererSafeModeEnabled, resumeFullRenderer } from "../rendererRecovery";
import { recordRendererDuration, recordRendererMeasure } from "../rendererTelemetry";

// Stable references so Streamdown's memoization survives re-renders.
const markdownPlugins = { code };
const EMPTY_BROWSER_ANNOTATIONS = [] as const;

function setMembership(
  current: ReadonlySet<string>,
  key: string,
  included: boolean,
): ReadonlySet<string> {
  if (current.has(key) === included) return current;
  const next = new Set(current);
  if (included) next.add(key);
  else next.delete(key);
  return next;
}

interface PrimaryTextSelection {
  selection: NonNullable<ReturnType<typeof createChatTextSelection>>;
  left: number;
  top: number;
}

interface OptimisticSentMessage {
  id: string;
  threadID: string;
  text: string;
  attachments: ComposerAttachment[];
  annotations: BrowserAnnotation[];
  baselineUserMessageIDs: string[];
  at: number;
}

function TextSelectionActions({
  selected,
  onAskInSideChat,
  onDismiss,
}: {
  selected: PrimaryTextSelection;
  onAskInSideChat: () => void;
  onDismiss: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const dismiss = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) onDismiss();
    };
    const dismissWithEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") onDismiss();
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", dismissWithEscape);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", dismissWithEscape);
    };
  }, [onDismiss]);
  return createPortal(
    <div
      ref={ref}
      className="fixed z-40 flex items-center gap-1 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
      role="toolbar"
      aria-label="Selected text actions"
      style={{ left: selected.left, top: selected.top }}
    >
      <Button type="button" size="sm" variant="ghost" onClick={onAskInSideChat}>
        <Icons.bubble data-icon="inline-start" />
        <span>Ask in side chat</span>
      </Button>
    </div>,
    document.body,
  );
}

function Markdown({
  text,
  isAnimating,
  projectID,
  threadID,
  hostID,
  tone = "primary",
}: {
  text: string;
  isAnimating: boolean;
  projectID?: string;
  threadID?: string;
  hostID?: string;
  tone?: "primary" | "muted";
}) {
  const segments = useMemo(() => parseMessageContent(text), [text]);
  return (
    <div className="flex w-full min-w-0 flex-col items-start gap-3">
      {segments.map((segment) => segment.kind === "markdown" ? (
        <Streamdown
          key={segment.id}
          className={cn("markdown-body w-full", tone === "muted" ? "text-muted-foreground" : "text-foreground")}
          animated
          plugins={markdownPlugins}
          isAnimating={isAnimating}
        >
          {segment.text}
        </Streamdown>
      ) : projectID && threadID ? (
        <MessageMedia key={segment.id} media={segment.media} projectID={projectID} threadID={threadID} hostID={hostID} />
      ) : null)}
    </div>
  );
}

export type { TimelineRow };
export { buildRows };

/**
 * `summaryFits` comes from `App`, which owns the two pane widths the rail has
 * to fit around. It is the *layout* verdict only; whether the slot is already
 * taken (an open side thread) is decided here.
 */
export function ThreadView({
  summaryFits,
  browserExpanded = false,
}: {
  summaryFits: boolean;
  browserExpanded?: boolean;
}) {
  const workspace = useAppStore((state) => state.workspace);
  const remoteSessions = useAppStore((state) => state.remoteSessions);
  const selectedHostID = useAppStore((state) => state.selectedHostID);
  const selectedProjectID = useAppStore((state) => state.selectedProjectID);
  const selectedThreadID = useAppStore((state) => state.selectedThreadID);
  const selectedPresentation = useAppStore((state) => selectedThreadID
    ? state.threadPresentations[threadPresentationKey(selectedHostID, selectedThreadID)]
    : undefined);
  const selectedThreadHydrated = useAppStore((state) => !selectedThreadID
    || Boolean(state.hydratedThreadKeys[threadPresentationKey(selectedHostID, selectedThreadID)]));
  const selectedQueuedMessages = useAppStore((state) => selectedThreadID
    ? state.queuedMessagesByThread[selectedThreadID]
    : undefined);
  const selectedMessageSending = useAppStore((state) => selectedThreadID
    ? state.sendingMessageByThread[selectedThreadID]
    : undefined);
  const sendPrompt = useAppStore((state) => state.sendPrompt);
  const steerQueuedMessage = useAppStore((state) => state.steerQueuedMessage);
  const retryQueuedMessage = useAppStore((state) => state.retryQueuedMessage);
  const removeQueuedMessage = useAppStore((state) => state.removeQueuedMessage);
  const startSideThread = useAppStore((state) => state.startSideThread);
  const openSideThreadID = useAppStore((state) => state.openSideThreadID);
  const setOpenSideThreadID = useAppStore((state) => state.setOpenSideThreadID);
  const cancelActiveTurn = useAppStore((state) => state.cancelActiveTurn);
  const resolveRequest = useAppStore((state) => state.resolveRequest);
  const updateThreadRuntime = useAppStore((state) => state.updateThreadRuntime);
  const startNewThread = useAppStore((state) => state.startNewThread);
  const sidebarOpen = useAppStore((state) => state.sidebarOpen);
  const summaryPinned = useAppStore((state) => state.summaryPinned);
  const browserOpen = useAppStore((state) => state.browserOpen);
  const toggleBrowser = useAppStore((state) => state.toggleBrowser);
  const requestSideChat = useAppStore((state) => state.requestSideChat);
  const toggleBrowserShortcut = useAppStore((state) => state.keyboardShortcuts.toggleBrowser);
  const dictationShortcut = useAppStore((state) => state.keyboardShortcuts.toggleDictation);
  const pendingVoiceConversationThreadID = useAppStore((state) => state.pendingVoiceConversationThreadID);
  const consumeVoiceConversationRequest = useAppStore((state) => state.consumeVoiceConversationRequest);
  const voiceSettings = useAppStore((state) => state.workspace?.voice ?? DEFAULT_VOICE_SETTINGS);
  const voiceEnabled = voiceSettings.isEnabled;
  const error = useAppStore((state) => state.error);
  const browserAnnotations = useAppStore((state) => selectedThreadID
    ? state.browserAnnotationsByThread[selectedThreadID] ?? EMPTY_BROWSER_ANNOTATIONS
    : EMPTY_BROWSER_ANNOTATIONS);
  const clearBrowserAnnotations = useAppStore((state) => state.clearBrowserAnnotations);
  const terminalModeEnabled = useAppStore((state) => state.terminalModeEnabled);
  const refresh = useAppStore((state) => state.refresh);
  const terminalViewRef = useRef<TerminalViewHandle>(null);
  const [switchingSurface, setSwitchingSurface] = useState(false);
  const [surfaceError, setSurfaceError] = useState<string | null>(null);
  const [primaryTextSelection, setPrimaryTextSelection] = useState<PrimaryTextSelection | null>(null);
  const [optimisticSentMessage, setOptimisticSentMessage] = useState<OptimisticSentMessage | null>(null);
  const [creatingFirstTurn, setCreatingFirstTurn] = useState(false);
  const [safeModeRowCount, setSafeModeRowCount] = useState(40);

  const projectWorkspace = useMemo(() => {
    if (!selectedHostID || selectedHostID === "local") return workspace;
    return remoteSessions.find((session) => session.host.id === selectedHostID)?.workspace ?? workspace;
  }, [remoteSessions, selectedHostID, workspace]);
  const project = useMemo(
    () => projectWorkspace?.projects.find((candidate) => candidate.id === selectedProjectID),
    [projectWorkspace, selectedProjectID],
  );
  const selectedRemoteHost = useMemo(
    () => remoteSessions.find((session) => session.host.id === selectedHostID)?.host,
    [remoteSessions, selectedHostID],
  );
  const threadSnapshot = useMemo(
    () => project?.threads.find((candidate) => candidate.id === selectedThreadID),
    [project, selectedThreadID],
  );
  const fallbackPresentation = useMemo(
    () => threadSnapshot ? buildThreadPresentation(threadSnapshot) : undefined,
    [threadSnapshot],
  );
  const presentation = selectedPresentation ?? fallbackPresentation;
  const thread = useMemo(() => threadSnapshot && presentation ? {
    ...threadSnapshot,
    runtimeEvents: presentation.events,
    interactionRequests: presentation.interactionRequests,
    providerSessionID: presentation.providerSessionID,
  } : threadSnapshot, [presentation, threadSnapshot]);
  const activeTurnID = useAppStore((state) => threadSnapshot
    ? state.activeTurnByThread[threadSnapshot.id]
    : undefined);
  const timeline = presentation?.timeline ?? [];
  const terminalTurnIDs = useMemo(
    () => new Set(presentation?.terminalTurnIDs ?? []),
    [presentation],
  );
  const projectedRows = useMemo(() => {
    const startedAt = performance.now();
    const value = buildRows(thread, timeline);
    return { value, durationMs: performance.now() - startedAt };
  }, [thread, timeline]);
  const persistedRows = projectedRows.value;
  useLayoutEffect(() => {
    recordRendererDuration("maxx.thread.projection", projectedRows.durationMs, {
      threadID: thread?.id,
      presentationRevision: presentation?.revision,
      totalRows: persistedRows.length,
    });
  }, [persistedRows.length, presentation?.revision, projectedRows, thread?.id]);
  const persistedOptimisticRow = useMemo(() => {
    if (!optimisticSentMessage || optimisticSentMessage.threadID !== thread?.id) return undefined;
    const baseline = new Set(optimisticSentMessage.baselineUserMessageIDs);
    return persistedRows.find((row) => row.kind === "user"
      && !baseline.has(row.messageID)
      && row.text === optimisticSentMessage.text);
  }, [optimisticSentMessage, persistedRows, thread?.id]);
  const optimisticRowKey = optimisticSentMessage
    ? `optimistic-message-${optimisticSentMessage.id}`
    : undefined;
  const pendingOptimisticMessage = optimisticSentMessage && !persistedOptimisticRow
    ? optimisticSentMessage
    : undefined;
  const rows = useMemo(() => {
    if (!pendingOptimisticMessage) return persistedRows;
    const optimisticRow: TimelineRow = {
      key: `optimistic-message-${pendingOptimisticMessage.id}`,
      at: pendingOptimisticMessage.at,
      kind: "user",
      messageID: pendingOptimisticMessage.id,
      text: pendingOptimisticMessage.text,
      attachments: [],
      annotations: pendingOptimisticMessage.annotations,
      textSelections: [],
    };
    return [...persistedRows, optimisticRow].sort((left, right) => left.at - right.at);
  }, [pendingOptimisticMessage, persistedRows]);
  const displayedRows = useMemo(
    () => rendererSafeModeEnabled ? rows.slice(-safeModeRowCount) : rows,
    [rows, safeModeRowCount],
  );
  const sentMessageAnchorKey = persistedOptimisticRow?.key
    ?? (pendingOptimisticMessage ? optimisticRowKey : undefined);

  const agents = useMemo(() => projectWorkspace?.agents ?? workspace?.agents ?? [], [projectWorkspace, workspace]);
  const agentsByID = useMemo(
    () => new Map(agents.map((agent) => [agent.id, agent])),
    [agents],
  );
  // Side threads branched off this thread, grouped by their anchor message.
  const sideThreadsByMessage = useMemo(() => {
    const map = new Map<string, ChatThread[]>();
    if (!project || !thread) return map;
    for (const candidate of project.threads) {
      if (candidate.agentID || candidate.parentThreadID !== thread.id || !candidate.anchorMessageID) continue;
      const bucket = map.get(candidate.anchorMessageID);
      if (bucket) bucket.push(candidate);
      else map.set(candidate.anchorMessageID, [candidate]);
    }
    return map;
  }, [project, thread]);
  const busySideThreadKey = useAppStore((state) => project && thread
    ? project.threads
        .filter((candidate) => !candidate.agentID
          && candidate.parentThreadID === thread.id
          && state.activeTurnByThread[candidate.id])
        .map((candidate) => candidate.id)
        .sort()
        .join("\n")
    : "");
  const busySideThreadIDs = useMemo(
    () => new Set(busySideThreadKey ? busySideThreadKey.split("\n") : []),
    [busySideThreadKey],
  );
  const openSideThread = useMemo(
    () =>
      openSideThreadID && project
        ? project.threads.find(
            (candidate) =>
              candidate.id === openSideThreadID && candidate.parentThreadID === thread?.id,
          ) ?? null
        : null,
    [openSideThreadID, project, thread],
  );

  const voiceConversation = useVoiceConversation({
    binding: project && thread && thread.surface !== "terminal"
      ? {
          projectID: project.id,
          threadID: thread.id,
          executionHostID: selectedHostID,
          thread,
        }
      : null,
    enabled: voiceEnabled && thread?.surface !== "terminal",
    settings: voiceSettings,
  });
  // Dictation owns the draft: a transcript rewrites the region it owns, while
  // typing takes that region back. Conversation owns the microphone while it
  // is active, including the dictation keyboard shortcut.
  const dictation = useDictation({
    boundTo: selectedThreadID,
    enabled: voiceEnabled && !voiceConversation.isActive && thread?.surface !== "terminal",
    settings: voiceSettings,
    shortcut: dictationShortcut,
  });
  useEffect(() => {
    if (
      !thread
      || pendingVoiceConversationThreadID !== thread.id
      || !voiceConversation.canStart
      || voiceConversation.snapshot.state !== "idle"
    ) return;
    consumeVoiceConversationRequest(thread.id);
    voiceConversation.start();
  }, [consumeVoiceConversationRequest, pendingVoiceConversationThreadID, thread, voiceConversation]);
  const { draft, setDraft } = dictation;
  const draftRef = useRef<HTMLTextAreaElement>(null);
  const mentionMenu = useMentionMenu({ agents, textareaRef: draftRef, setDraft });
  const slashCommandMenu = useSlashCommandMenu({
    provider: thread?.provider ?? "codex",
    profileId: thread?.providerInstanceID,
    workingDirectory: project?.folderPath,
    hostId: selectedHostID,
    textareaRef: draftRef,
    setDraft,
  });
  const composerAttachments = useComposerAttachments();
  const [submitting, setSubmitting] = useState(false);
  const focusAfterNewThreadRef = useRef(selectedThreadID === null);

  useEffect(() => {
    const element = draftRef.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, 180)}px`;
  }, [draft]);

  useEffect(() => {
    if (selectedThreadID === null) {
      focusAfterNewThreadRef.current = true;
      return;
    }
    if (!focusAfterNewThreadRef.current) return;
    focusAfterNewThreadRef.current = false;
    const frame = requestAnimationFrame(() => draftRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [selectedThreadID]);

  useEffect(() => composerAttachments.discard(), [composerAttachments.discard, selectedThreadID]);
  useEffect(() => {
    setPrimaryTextSelection(null);
    setOptimisticSentMessage(null);
    setSafeModeRowCount(40);
  }, [selectedThreadID]);

  // Turning the experiment off must not strand an existing terminal chat with
  // its return control hidden. Restore that chat's persisted GUI surface as
  // soon as it is selected.
  const terminalProjectID = project?.id;
  const terminalThreadID = thread?.id;
  const selectedSurface = thread?.surface;
  useEffect(() => {
    if (
      terminalModeEnabled
      || !terminalProjectID
      || !terminalThreadID
      || selectedSurface !== "terminal"
    ) return;
    let cancelled = false;
    setSwitchingSurface(true);
    setSurfaceError(null);
    void ipc.terminalStop(terminalProjectID, terminalThreadID, null, selectedHostID)
      .then(() => refresh())
      .catch((cause) => {
        if (!cancelled) setSurfaceError(String(cause));
      })
      .finally(() => {
        if (!cancelled) setSwitchingSurface(false);
      });
    return () => {
      cancelled = true;
    };
  }, [refresh, selectedHostID, selectedSurface, terminalModeEnabled, terminalProjectID, terminalThreadID]);

  if (!workspace) {
    return <main className="flex flex-1 min-w-0 items-center justify-center gap-2 bg-background text-sm text-muted-foreground"><Spinner />Loading workspace…</main>;
  }

  if (selectedThreadID && !selectedThreadHydrated && !creatingFirstTurn) {
    return <main className="flex flex-1 min-w-0 items-center justify-center gap-2 bg-background text-sm text-muted-foreground"><Spinner />Loading chat…</main>;
  }

  if (!thread || !project || creatingFirstTurn) {
    return (
      <NewAgentView
        projects={workspace.projects}
        remotes={remoteSessions}
        initialProjectID={selectedProjectID}
        initialHostID={selectedHostID}
        sidebarOpen={sidebarOpen}
        onCreationStart={() => setCreatingFirstTurn(true)}
        onCreationComplete={(created, prompt) => {
          if (!created && prompt) setDraft(prompt);
          setCreatingFirstTurn(false);
          requestAnimationFrame(() => draftRef.current?.focus());
        }}
      />
    );
  }

  const isRunning = !!activeTurnID;
  const hasComposerContent = draft.trim().length > 0
    || composerAttachments.attachments.length > 0
    || browserAnnotations.length > 0;
  const primaryComposerAction = composerPrimaryAction({
    conversationActive: voiceConversation.isActive,
    generationRunning: isRunning,
    hasContent: hasComposerContent,
    voiceEnabled,
  });
  const queuedMessages = selectedQueuedMessages ?? [];
  const queueActionPending = !!selectedMessageSending;
  const terminalSurface = thread.surface === "terminal";
  // The reply panel and the rail share one slot, so an open side thread leaves
  // the rail nowhere to sit — same as a window too narrow for it, and the
  // toggle falls back to the popover for both.
  const summarySlotFree = summaryFits && !openSideThread;
  const showSummaryRail = showsPinnedSummary({ pinned: summaryPinned, fits: summarySlotFree });
  const resolvedStatus = (requestID: string | undefined): string | null => {
    if (!requestID) return null;
    const record = thread.interactionRequests.find((request) => request.id === requestID);
    return record && record.status !== "pending" ? record.status : null;
  };
  const toggleTerminalSurface = async () => {
    if (switchingSurface || (!terminalSurface && (isRunning || !thread.providerSessionID))) return;
    setSwitchingSurface(true);
    setSurfaceError(null);
    try {
      if (terminalSurface) {
        await ipc.terminalStop(
          project.id,
          thread.id,
          terminalViewRef.current?.archiveText() || null,
          selectedHostID,
        );
      } else {
        dictation.stop();
        clearBrowserAnnotations(thread.id);
        setOpenSideThreadID(null);
        await ipc.terminalStart(project.id, thread.id, 32, 120, selectedHostID);
      }
      await refresh();
    } catch (cause) {
      setSurfaceError(String(cause));
    } finally {
      setSwitchingSurface(false);
    }
  };
  const submit = async () => {
    if ((!draft.trim() && composerAttachments.attachments.length === 0 && browserAnnotations.length === 0) || submitting) return;
    // Mentions are references for the current harness. Only Maxx's explicit
    // `/chat @agent …` command branches into an immediately visible side thread.
    const agentChat = parseMaxxAgentChatCommand(draft, agents);
    if (agentChat && agentChat.agentIDs.length === 0) {
      setSurfaceError("Use /chat @agent followed by the message for that agent.");
      return;
    }
    setSurfaceError(null);
    setSubmitting(true);
    const prompt = draft.trim();
    const attachmentPaths = composerAttachments.payload.attachmentPaths;
    const attachmentIds = composerAttachments.payload.attachmentIds;
    const annotations = [...browserAnnotations];
    const dispatchesImmediately = !agentChat && !isRunning && !queueActionPending && queuedMessages.length === 0;
    const optimisticID = dispatchesImmediately ? crypto.randomUUID() : null;
    if (optimisticID) {
      setOptimisticSentMessage({
        id: optimisticID,
        threadID: thread.id,
        text: prompt,
        attachments: [...composerAttachments.attachments],
        annotations,
        baselineUserMessageIDs: thread.messages
          .filter((message) => message.role === "user")
          .map((message) => message.id),
        at: Math.max(thread.updatedAt, ...persistedRows.map((row) => row.at)) + 0.001,
      });
    }
    const sent = await (agentChat
      ? startSideThread(project.id, thread.id, agentChat.agentIDs, agentChat.prompt, attachmentPaths, annotations, attachmentIds)
      : sendPrompt(prompt, attachmentPaths, annotations, attachmentIds));
    setSubmitting(false);
    if (!sent) {
      if (optimisticID) {
        setOptimisticSentMessage((current) => current?.id === optimisticID ? null : current);
      }
      return;
    }
    // Sending is a turn boundary: anything still being transcribed has already
    // gone with the message, so the microphone closes with it.
    dictation.clear();
    composerAttachments.clear();
    clearBrowserAnnotations(thread.id);
    mentionMenu.dismiss();
    slashCommandMenu.dismiss();
    requestAnimationFrame(() => draftRef.current?.focus());
  };
  const changedFiles = new Set(
    thread.runtimeEvents.flatMap((event) => event.payload.files?.map((file) => file.path) ?? []),
  ).size;
  const askSelectionInSideChat = () => {
    if (!primaryTextSelection) return;
    requestSideChat({
      id: crypto.randomUUID(),
      parentThreadID: thread.id,
      selection: primaryTextSelection.selection,
    });
    window.getSelection()?.removeAllRanges();
    setPrimaryTextSelection(null);
  };

  return (
    <div className="workspace-stage flex h-full min-h-0 min-w-0 flex-1 bg-background" aria-hidden={browserExpanded} inert={browserExpanded}>
      <main className="flex min-w-0 flex-1 flex-col bg-background">
        <header
          className={cn(
            "flex h-[var(--titlebar-height)] shrink-0 items-center gap-2 pe-3 [-webkit-app-region:drag]",
            sidebarOpen ? "ps-3" : "ps-[var(--collapsed-content-clearance)]",
          )}
          onMouseDown={beginWindowDrag}
        >
          {!sidebarOpen && <span className="window-sidebar-toggle-cutout" aria-hidden="true" />}
          <div className="flex items-center gap-2 [-webkit-app-region:no-drag]">
            {!sidebarOpen && (
              <>
                <IconButton label="New chat" tooltip="New chat" onClick={() => startNewThread()}>
                  <Icons.compose />
                </IconButton>
                <span className="h-4 w-px bg-border" aria-hidden="true" />
              </>
            )}
          </div>
          <div
            className="flex min-w-0 flex-1 items-center gap-2 truncate text-sm"
            title={`${projectName(project)} / ${thread.title}`}
          >
            {!isChatsProject(project) && (
              <ProjectFolderIcon
                remote={Boolean(selectedRemoteHost)}
                hostName={selectedRemoteHost?.name}
              />
            )}
            <span className="max-w-40 shrink truncate text-muted-foreground">{projectName(project)}</span>
            <span className="shrink-0 text-muted-foreground" aria-hidden="true">/</span>
            <span className="min-w-0 flex-1 truncate text-foreground">{thread.title}</span>
            {selectedRemoteHost && <span className="sr-only">Remote project on {selectedRemoteHost.name}</span>}
          </div>
          <div className="flex items-center justify-end gap-2 [-webkit-app-region:no-drag]">
            <SummaryToggle project={project} thread={thread} hostID={selectedHostID} fits={summarySlotFree} />
            {terminalModeEnabled && !isChatsProject(project) && (
              <IconButton
                className={cn(terminalSurface && "bg-muted text-foreground")}
                label={terminalSurface ? "Return to GUI chat" : "Open terminal chat"}
                tooltip={
                  terminalSurface
                    ? "Return to GUI chat"
                    : isRunning
                      ? "Wait for the current turn before opening terminal mode"
                      : !thread.providerSessionID
                        ? "Send a first message before opening terminal mode"
                        : "Open this chat in terminal mode"
                }
                aria-pressed={terminalSurface}
                disabled={switchingSurface || (!terminalSurface && (isRunning || !thread.providerSessionID))}
                onClick={() => void toggleTerminalSurface()}
              >
                {switchingSurface ? <Spinner /> : <Icons.terminal />}
              </IconButton>
            )}
            {(!selectedHostID || selectedHostID === "local") && (
            <IconButton
              className={cn(browserOpen && "bg-muted text-foreground")}
              label="Toggle right sidebar"
              tooltip={`${browserOpen ? "Hide" : "Show"} right sidebar (${formatKeyboardShortcut(toggleBrowserShortcut)})`}
              aria-pressed={browserOpen}
              onClick={() => toggleBrowser()}
            >
              <Icons.panel />
            </IconButton>
            )}
          </div>
        </header>

        {(surfaceError || (terminalSurface ? error : null)) && (
          <Alert variant="destructive" className="mx-auto mt-2 w-[calc(100%-3rem)] max-w-3xl py-1.5"><AlertDescription className="text-xs">{surfaceError || error}</AlertDescription></Alert>
        )}
        {rendererSafeModeEnabled && !terminalSurface && (
          <Alert role="status" className="mx-auto mt-2 w-[calc(100%-3rem)] max-w-3xl py-2" data-renderer-safe-mode="true">
            <AlertDescription className="flex items-center justify-between gap-3 text-xs">
              <span>
                Safe mode is showing the newest {displayedRows.length} transcript rows with media paused. Your chat data was not changed.
              </span>
              <span className="flex shrink-0 gap-2">
                {displayedRows.length < rows.length && (
                  <Button size="sm" variant="outline" onClick={() => setSafeModeRowCount((count) => count + 40)}>
                    Load earlier
                  </Button>
                )}
                <Button size="sm" onClick={resumeFullRenderer}>Resume full transcript</Button>
              </span>
            </AlertDescription>
          </Alert>
        )}
        {terminalSurface ? (
          <TerminalView
            key={`${selectedHostID ?? "local"}:${thread.id}`}
            ref={terminalViewRef}
            project={project}
            thread={thread}
            hostID={selectedHostID}
            initialTurnRunning={isRunning}
            onReturnToGUI={() => void toggleTerminalSurface()}
          />
        ) : (
        <>
        <StableThreadTimeline
          projectID={project.id}
          threadID={thread.id}
          hostID={selectedHostID}
          rows={displayedRows}
          presentationRevision={presentation?.revision ?? 0}
          optimisticMessage={pendingOptimisticMessage}
          sentMessageAnchorID={optimisticSentMessage?.id}
          sentMessageAnchorKey={sentMessageAnchorKey}
          terminalTurnIDs={terminalTurnIDs}
          activeTurnID={activeTurnID}
          resolvedStatus={resolvedStatus}
          onResolve={(requestID, decision) =>
            void resolveRequest(project.id, thread.id, requestID, decision)}
          sideThreadsByMessage={sideThreadsByMessage}
          busySideThreadIDs={busySideThreadIDs}
          openSideThreadID={openSideThreadID}
          agentsByID={agentsByID}
          onOpenSideThread={setOpenSideThreadID}
          onTextSelection={(selection, rect) => setPrimaryTextSelection({
            selection,
            left: Math.max(12, Math.min(rect.left + rect.width / 2, window.innerWidth - 170)),
            top: Math.min(window.innerHeight - 48, rect.bottom + 8),
          })}
        />

        {primaryTextSelection && (
          <TextSelectionActions
            selected={primaryTextSelection}
            onAskInSideChat={askSelectionInSideChat}
            onDismiss={() => setPrimaryTextSelection(null)}
          />
        )}

        <footer className="flex shrink-0 flex-col gap-2 px-4 pb-4">
          {error && <Alert variant="destructive" className="mx-auto w-full max-w-3xl py-1.5"><AlertDescription className="text-xs">{error}</AlertDescription></Alert>}
          {changedFiles > 0 && (
            <div className="mx-auto flex w-full max-w-3xl gap-1.5">
              <Badge variant="outline"><Icons.files data-icon="inline-start" />{changedFiles} {changedFiles === 1 ? "File Changed" : "Files Changed"}</Badge>
            </div>
          )}
          <DictationStatus dictation={dictation} />
          <VoiceConversationControls
            conversation={voiceConversation}
            visible={voiceEnabled && thread.surface !== "terminal"}
            manual={voiceSettings.turnDetection === "manual"}
          />
          <QueuedMessages
            messages={queuedMessages}
            isRunning={isRunning}
            canSteer={providerSupportsSteering(thread.provider)}
            actionPending={queueActionPending}
            onSteer={(messageID) => void steerQueuedMessage(thread.id, messageID)}
            onRetry={(messageID) => void retryQueuedMessage(thread.id, messageID)}
            onRemove={(messageID) => removeQueuedMessage(thread.id, messageID)}
          />
          <ChatComposerSurface
            className="mx-auto w-full max-w-3xl"
            onPaste={composerAttachments.onPaste}
            onDragOver={composerAttachments.onDragOver}
            onDrop={composerAttachments.onDrop}
          >
            <SlashCommandMenu menu={slashCommandMenu} />
            <MentionMenu menu={mentionMenu} />
            <BrowserAnnotationPills
              annotations={[...browserAnnotations]}
              onClear={() => {
                clearBrowserAnnotations(thread.id);
                requestAnimationFrame(() => draftRef.current?.focus());
              }}
            />
            <PendingAttachmentStrip attachments={composerAttachments.attachments} onRemove={composerAttachments.remove} />
            <MentionTextarea
              ref={draftRef}
              agents={agents}
              rows={1}
              value={draft}
              aria-label="Send follow-up"
              aria-controls={slashCommandMenu.open ? "composer-slash-menu" : undefined}
              aria-expanded={slashCommandMenu.open}
              placeholder={agents.length > 0 ? "Send follow-up · / commands · @ agents" : "Send follow-up · / for commands and skills"}
              onChange={(event) => {
                setDraft(event.target.value);
                mentionMenu.refresh();
                slashCommandMenu.refresh();
              }}
              onClick={() => {
                mentionMenu.refresh();
                slashCommandMenu.refresh();
              }}
              onKeyUp={(event) => {
                if (event.key.startsWith("Arrow")) {
                  mentionMenu.refresh();
                  slashCommandMenu.refresh();
                }
              }}
              onKeyDown={(event) => {
                if (slashCommandMenu.onKeyDown(event)) return;
                if (mentionMenu.onKeyDown(event)) return;
                // Escape abandons the utterance in flight rather than keeping
                // a half-transcribed sentence in the draft.
                if (event.key === "Escape" && dictation.isActive) {
                  event.preventDefault();
                  dictation.cancel();
                  return;
                }
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void submit();
                }
              }}
            />
            <div className="-mx-0.5 -mb-0.5 flex min-h-7 items-end justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1">
                <AttachFilesButton disabled={false} onChoose={() => void composerAttachments.choose()} />
                <RuntimePicker
                provider={thread.provider}
                model={thread.model}
                effort={thread.effort}
                speed={thread.speed}
                profiles={projectWorkspace?.providerProfiles ?? workspace.providerProfiles}
                hostId={selectedHostID}
                workingDirectory={threadWorkingDirectory(project.folderPath, thread)}
                disabled={isRunning}
                triggerVariant="ghost"
                onChange={(next) => {
                  if (selectedProjectID) {
                    void updateThreadRuntime(
                      selectedProjectID,
                      thread.id,
                      next.provider,
                      next.model,
                      next.effort,
                      next.speed,
                    );
                  }
                }}
                />
              </div>
              {/* Grouped so the toolbar keeps two flex children and the model
                  picker stays pinned to the leading edge. */}
              <div className="flex items-center gap-2">
                <DictationButton
                  dictation={dictation}
                  visible={voiceEnabled}
                  disabled={voiceConversation.isActive}
                  shortcut={dictationShortcut}
                />
                {primaryComposerAction === "stop-conversation" ? (
                  <VoiceConversationActionButton
                    active
                    onClick={voiceConversation.end}
                  />
                ) : primaryComposerAction === "stop-generation" ? (
                  <StopGenerationActionButton onClick={() => void cancelActiveTurn(thread.id)} />
                ) : primaryComposerAction === "send" ? (
                  <IconButton className="rounded-full" label={submitting ? "Sending message" : "Send message"} tooltip={submitting ? "Sending message" : "Send message"} variant="default" size="icon-sm" disabled={submitting || !hasComposerContent} onClick={() => void submit()}>
                    <Icons.arrowUp />
                  </IconButton>
                ) : (
                  <VoiceConversationActionButton
                    onClick={voiceConversation.start}
                    disabled={!voiceConversation.canStart || dictation.isActive || submitting}
                    title={!voiceConversation.canStart
                      ? "Configure a TTS endpoint, model, and named voice in Settings first."
                      : dictation.isActive
                        ? "Stop dictation before starting a conversation."
                        : undefined}
                  />
                )}
              </div>
            </div>
          </ChatComposerSurface>
        </footer>
        </>
        )}
      </main>
      {!terminalSurface && (openSideThread && project ? (
        <>
          <SideThreadResizer />
          <SideThreadPanel
            project={project}
            thread={openSideThread}
            agentsByID={agentsByID}
            onClose={() => setOpenSideThreadID(null)}
          />
        </>
      ) : (
        showSummaryRail && <ContextRail project={project} thread={thread} hostID={selectedHostID} />
      ))}
    </div>
  );
}

/**
 * Owns guarded native scrolling for one thread mount. The viewport stays
 * hidden until its initial bottom snap so long threads never paint at the top.
 * ResizeObserver mutates scroll position only; it never feeds layout changes
 * back into React state.
 */
interface ThreadTimelineProps {
  projectID: string;
  threadID: string;
  hostID?: string;
  rows: TimelineRow[];
  presentationRevision?: number;
  optimisticMessage?: OptimisticSentMessage;
  sentMessageAnchorID?: string;
  sentMessageAnchorKey?: string;
  terminalTurnIDs: Set<string>;
  activeTurnID: string | undefined;
  resolvedStatus: (requestID: string | undefined) => string | null;
  onResolve: (requestID: string, decision: RuntimeInteractionDecision) => void;
  /** Side threads anchored to a user message of this thread. */
  sideThreadsByMessage?: Map<string, ChatThread[]>;
  busySideThreadIDs?: Set<string>;
  openSideThreadID?: string | null;
  onOpenSideThread?: (threadID: string) => void;
  agentsByID?: Map<string, AgentDefinition>;
  /** Agent attribution per turn: renders a byline above each agent reply. */
  turnAgents?: Map<string, AgentDefinition>;
  /** Turn start times (Apple epoch seconds) for byline timestamps. */
  turnTimes?: Map<string, number>;
  /** Primary-chat text selection action. Omitted in child/side timelines. */
  onTextSelection?: (selection: NonNullable<ReturnType<typeof createChatTextSelection>>, rect: DOMRect) => void;
  /** Atomically replaces the previous thread after this timeline is stable. */
  onInitialReady?: () => void;
}

/**
 * Keeps the last stable primary transcript painted while the next thread
 * measures offscreen. The incoming layer replaces it in the same React batch
 * that marks its bottom-aligned layout ready, so switching never exposes the
 * virtualizer's estimated or blank intermediate frames.
 */
function StableThreadTimeline(props: ThreadTimelineProps) {
  const [displayedThreadID, setDisplayedThreadID] = useState(props.threadID);
  const displayedPropsRef = useRef(props);
  const switching = displayedThreadID !== props.threadID;
  if (!switching) displayedPropsRef.current = props;

  const layers = switching ? [displayedPropsRef.current, props] : [props];
  return (
    <div
      className="relative flex min-h-0 min-w-0 flex-1"
      data-chat-timeline-switching={switching ? "true" : "false"}
    >
      {layers.map((layerProps) => {
        const incoming = layerProps.threadID === props.threadID;
        const retained = switching && !incoming;
        return (
          <div
            key={layerProps.threadID}
            className={cn("absolute inset-0 flex min-h-0 min-w-0", retained && "pointer-events-none")}
            aria-hidden={retained ? true : undefined}
            data-chat-timeline-layer={retained ? "retained" : "incoming"}
          >
            <ThreadTimeline
              {...layerProps}
              onInitialReady={incoming ? () => setDisplayedThreadID(props.threadID) : undefined}
            />
          </div>
        );
      })}
    </div>
  );
}

export function ThreadTimeline({
  projectID,
  threadID,
  hostID,
  rows,
  presentationRevision,
  optimisticMessage,
  sentMessageAnchorID,
  sentMessageAnchorKey,
  terminalTurnIDs,
  activeTurnID,
  resolvedStatus,
  onResolve,
  sideThreadsByMessage,
  busySideThreadIDs,
  openSideThreadID,
  onOpenSideThread,
  agentsByID,
  turnAgents,
  turnTimes,
  onTextSelection,
  onInitialReady,
}: ThreadTimelineProps) {
  const commitStartedAt = performance.now();
  const [ready, setReady] = useState(false);
  const readyRef = useRef(false);
  const [isAtBottom, setIsAtBottom] = useState(true);
  const [expandedActivityGroups, setExpandedActivityGroups] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [expandedActivityItems, setExpandedActivityItems] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const sendSpacerRef = useRef<HTMLDivElement>(null);
  const isAtBottomRef = useRef(true);
  const bottomPinnedRef = useRef(true);
  const manualScrollIntentRef = useRef(false);
  const sentMessageAnchorActiveRef = useRef(false);
  const sentMessageAnchorIDRef = useRef<string | null>(null);
  const sentMessageAnchorKeyRef = useRef<string | null>(null);
  const timelineWidthRef = useRef(720);
  const visualAnchorRef = useRef<{ key: string; top: number } | null>(null);
  const activeScrollUntilRef = useRef(0);
  const showProviderDiagnostics = useAppStore((state) => state.showProviderDiagnostics);
  const revealAgentActivity = useAppStore((state) => state.revealAgentActivity);

  const setActivityGroupOpen = useCallback((key: string, open: boolean) => {
    setExpandedActivityGroups((current) => setMembership(current, key, open));
  }, []);
  const setActivityItemOpen = useCallback((key: string, open: boolean) => {
    setExpandedActivityItems((current) => setMembership(current, key, open));
  }, []);

  const revealTimeline = useCallback(() => {
    if (readyRef.current) return;
    readyRef.current = true;
    setReady(true);
    onInitialReady?.();
  }, [onInitialReady]);

  const updateAtBottom = useCallback((next: boolean) => {
    if (isAtBottomRef.current === next) return;
    isAtBottomRef.current = next;
    setIsAtBottom(next);
  }, []);
  const clearSentMessageAnchor = useCallback(() => {
    sentMessageAnchorActiveRef.current = false;
    sentMessageAnchorKeyRef.current = null;
    if (sendSpacerRef.current) sendSpacerRef.current.style.height = "0px";
  }, []);
  const updateSentMessageSpacer = useCallback((): number | null => {
    if (!sentMessageAnchorActiveRef.current || !sentMessageAnchorKeyRef.current) return null;
    const viewport = scrollRef.current;
    const content = contentRef.current;
    const spacer = sendSpacerRef.current;
    if (!viewport || !content || !spacer) return null;
    const anchor = [...content.querySelectorAll<HTMLElement>("[data-row-key]")]
      .find((candidate) => candidate.dataset.rowKey === sentMessageAnchorKeyRef.current);
    if (!anchor) return null;

    const viewportRect = viewport.getBoundingClientRect();
    const anchorTop = viewport.scrollTop + anchor.getBoundingClientRect().top - viewportRect.top;
    const contentEnd = viewport.scrollTop
      + spacer.getBoundingClientRect().top
      - viewportRect.top
      + Number.parseFloat(getComputedStyle(content).paddingBottom || "0");
    const nextHeight = sentMessageSpacerHeight(viewport.clientHeight, anchorTop, contentEnd);
    spacer.style.height = `${nextHeight}px`;
    return anchorTop;
  }, []);
  const scrollToBottom = useCallback(() => {
    const viewport = scrollRef.current;
    if (!viewport) return;
    clearSentMessageAnchor();
    bottomPinnedRef.current = true;
    viewport.scrollTop = viewport.scrollHeight;
    updateAtBottom(true);
  }, [clearSentMessageAnchor, updateAtBottom]);
  const handleTimelineScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    const viewport = event.currentTarget;
    const distance = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
    const atBottom = distance <= 70;
    if (atBottom) {
      bottomPinnedRef.current = true;
    }
    // Browser-driven anchor/layout corrections are trusted scroll events and
    // must not revoke bottom pinning. Synthetic regression input and explicit
    // pointer/wheel/touch intent do revoke it.
    else if (!event.nativeEvent.isTrusted || manualScrollIntentRef.current) {
      bottomPinnedRef.current = false;
      clearSentMessageAnchor();
    }
    updateAtBottom(atBottom);
  }, [clearSentMessageAnchor, updateAtBottom]);

  // Agents referenced by mention rendering inside user bubbles.
  const mentionAgents = useMemo(
    () => (agentsByID ? [...agentsByID.values()] : []),
    [agentsByID],
  );

  const bylineByRowKey = useMemo(
    () => bylineAnchors(rows, turnAgents, terminalTurnIDs, showProviderDiagnostics),
    [rows, showProviderDiagnostics, terminalTurnIDs, turnAgents],
  );
  const renderableRows = useMemo(
    () => rows.filter((row) => row.kind !== "item"
      || rendersRow(row.item, terminalTurnIDs, showProviderDiagnostics)),
    [rows, showProviderDiagnostics, terminalTurnIDs],
  );
  const virtualized = useMemo(() => shouldVirtualizeTimeline(renderableRows), [renderableRows]);
  const estimateRowSize = useCallback(
    (index: number) => {
      const row = renderableRows[index];
      if (!row) return 36;
      return readTimelineRowHeight(threadID, row.key, timelineWidthRef.current)
        ?? estimateTimelineRowHeight(row, timelineWidthRef.current);
    },
    [renderableRows, threadID],
  );
  const rowKey = useCallback(
    (index: number) => renderableRows[index]?.key ?? index,
    [renderableRows],
  );
  const restoreVisualAnchor = useCallback(() => {
    const viewport = scrollRef.current;
    const content = contentRef.current;
    const anchor = visualAnchorRef.current;
    visualAnchorRef.current = null;
    if (!viewport || !content || !anchor || bottomPinnedRef.current || sentMessageAnchorActiveRef.current) return;
    const viewportTop = viewport.getBoundingClientRect().top;
    const element = [...content.querySelectorAll<HTMLElement>('[data-timeline-row="true"]')]
      .find((candidate) => candidate.dataset.rowKey === anchor.key);
    if (!element) return;
    const visualDelta = element.getBoundingClientRect().top - viewportTop - anchor.top;
    if (Math.abs(visualDelta) > 0.25) viewport.scrollTop += visualDelta;
  }, []);
  const measureTimelineElement = useCallback((
    element: HTMLElement,
    entry: ResizeObserverEntry | undefined,
    instance: Virtualizer<HTMLDivElement, HTMLElement>,
  ): number => {
    const borderSize = entry?.borderBoxSize[0]?.blockSize;
    const height = borderSize && borderSize > 0 ? borderSize : element.getBoundingClientRect().height;
    const index = Number(element.dataset.index);
    const row = Number.isInteger(index) ? renderableRows[index] : undefined;
    const previousHeight = row
      ? instance.itemSizeCache.get(row.key) ?? instance.measurementsCache[index]?.size
      : undefined;
    const previousStart = Number.isInteger(index) ? instance.measurementsCache[index]?.start : undefined;
    const previousEnd = previousHeight !== undefined && previousStart !== undefined
      ? previousStart + previousHeight
      : undefined;
    const viewport = scrollRef.current;
    const content = contentRef.current;
    if (
      viewport && content && !bottomPinnedRef.current && !sentMessageAnchorActiveRef.current
      && (entry !== undefined || manualScrollIntentRef.current || performance.now() <= activeScrollUntilRef.current)
      && visualAnchorRef.current === null
      && previousHeight !== undefined && Math.abs(height - previousHeight) > 0.25
      && previousEnd !== undefined && previousEnd <= (instance.scrollOffset ?? 0) + 1
    ) {
      const viewportTop = viewport.getBoundingClientRect().top;
      const anchor = [...content.querySelectorAll<HTMLElement>('[data-timeline-row="true"]')]
        .filter((candidate) => candidate !== element && candidate.getBoundingClientRect().top >= viewportTop - 0.5)
        .sort((left, right) => left.getBoundingClientRect().top - right.getBoundingClientRect().top)[0];
      if (anchor?.dataset.rowKey) {
        visualAnchorRef.current = {
          key: anchor.dataset.rowKey,
          top: anchor.getBoundingClientRect().top - viewportTop,
        };
      }
    }
    if (row) rememberTimelineRowHeight(threadID, row.key, timelineWidthRef.current, height);
    return height;
  }, [renderableRows, restoreVisualAnchor, threadID]);
  const rowVirtualizer = useVirtualizer({
    count: renderableRows.length,
    enabled: virtualized,
    getScrollElement: () => scrollRef.current,
    estimateSize: estimateRowSize,
    getItemKey: rowKey,
    rangeExtractor: boundedTimelineRange,
    overscan: TIMELINE_OVERSCAN_ROWS,
    gap: 12,
    paddingStart: 8,
    paddingEnd: 24,
    // Count changes must not remap the virtual container's endpoint because
    // the real chat endpoint also includes the external sent-message spacer.
    anchorTo: "start",
    // The sent-message spacer lives outside the virtual container, so the
    // virtualizer's own end is not the viewport's true end. The timeline's
    // ResizeObserver below is the sole bottom-follow owner.
    followOnAppend: false,
    measureElement: measureTimelineElement,
    directDomUpdates: true,
    directDomUpdatesMode: "transform",
    useFlushSync: false,
    useAnimationFrameWithResizeObserver: true,
    onChange: restoreVisualAnchor,
  });
  rowVirtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
    if (
      bottomPinnedRef.current
      || sentMessageAnchorActiveRef.current
      || manualScrollIntentRef.current
      || performance.now() <= activeScrollUntilRef.current
    ) return false;
    const offset = (instance.scrollOffset ?? 0) + instance.scrollAdjustments;
    const firstMeasurement = !instance.itemSizeCache.has(item.key);
    return firstMeasurement
      ? item.start < offset
      : item.end <= offset && instance.scrollDirection !== "backward";
  };
  const virtualRows = rowVirtualizer.getVirtualItems();
  const mountedRows = virtualized
    ? virtualRows.map((virtualRow) => ({ index: virtualRow.index }))
    : renderableRows.map((_, index) => ({ index }));

  useLayoutEffect(() => {
    const content = contentRef.current;
    recordRendererMeasure("maxx.thread.commit", commitStartedAt, {
      threadID,
      presentationRevision,
      totalRows: renderableRows.length,
      mountedRows: content?.querySelectorAll('[data-timeline-row="true"]').length ?? mountedRows.length,
      decodedMedia: content?.querySelectorAll('[data-media-state="loaded"]').length ?? 0,
    });
  }, [mountedRows.length, presentationRevision, renderableRows.length, threadID]);

  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    let frame: number | null = null;
    const observer = new ResizeObserver(() => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        const width = content.clientWidth;
        if (!width || timelineWidthBucket(width) === timelineWidthBucket(timelineWidthRef.current)) return;
        timelineWidthRef.current = width;
        if (virtualized) rowVirtualizer.measure();
      });
    });
    observer.observe(content);
    return () => {
      observer.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [rowVirtualizer, virtualized]);

  useLayoutEffect(() => {
    readyRef.current = false;
    setReady(false);
    bottomPinnedRef.current = true;
    scrollToBottom();
  }, [scrollToBottom, threadID]);

  useLayoutEffect(() => {
    if (!sentMessageAnchorID || !sentMessageAnchorKey) {
      clearSentMessageAnchor();
      sentMessageAnchorIDRef.current = null;
      return;
    }
    const newSend = sentMessageAnchorIDRef.current !== sentMessageAnchorID;
    sentMessageAnchorIDRef.current = sentMessageAnchorID;
    sentMessageAnchorKeyRef.current = sentMessageAnchorKey;
    if (newSend) sentMessageAnchorActiveRef.current = true;
    if (!sentMessageAnchorActiveRef.current) return;
    bottomPinnedRef.current = true;
    const viewport = scrollRef.current;
    const anchorTop = updateSentMessageSpacer();
    if (viewport && anchorTop !== null) {
      viewport.scrollTop = anchorTop;
      updateAtBottom(true);
    }
  }, [clearSentMessageAnchor, sentMessageAnchorID, sentMessageAnchorKey, updateAtBottom, updateSentMessageSpacer]);

  useEffect(() => {
    const viewport = scrollRef.current;
    const content = contentRef.current;
    if (!viewport || !content) return;
    let scrollFrame: number | null = null;
    let initialStableBottomFrames = 0;
    let initialBottomAttempts = 0;
    const commitBottomWrite = () => {
      scrollFrame = null;
      if (!bottomPinnedRef.current) {
        // A user scroll can revoke following after this frame was queued.
        // Never let the stale write snap the transcript back to the bottom.
        revealTimeline();
        return;
      }
      // Capture the pinned intent when ResizeObserver fires. A content-size
      // change can dispatch a scroll event before this frame and make the
      // newly positive bottom distance look like a user scroll.
      const previousScrollTop = viewport.scrollTop;
      const anchorTop = updateSentMessageSpacer();
      const spacer = sendSpacerRef.current;
      let spacerHeight = spacer?.getBoundingClientRect().height ?? 0;
      const anchoringSentMessage = anchorTop !== null && spacerHeight > 0;
      if (sentMessageAnchorActiveRef.current && !anchoringSentMessage && spacer) {
        const compensation = pinnedScrollFloorCompensation(
          viewport.clientHeight,
          viewport.scrollHeight,
          previousScrollTop,
        );
        if (compensation > 0) {
          spacerHeight += compensation;
          spacer.style.height = `${spacerHeight}px`;
        }
      }
      viewport.scrollTop = anchoringSentMessage
        ? anchorTop
        : viewport.scrollHeight;
      updateAtBottom(true);
      initialBottomAttempts += 1;
      const bottomDistance = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
      const waitingForVisibleMedia = content.querySelector('[data-media-state="loading"]') !== null;
      initialStableBottomFrames = !waitingForVisibleMedia && Math.abs(bottomDistance) <= 1
        ? initialStableBottomFrames + 1
        : 0;
      // Virtualized rows can report their last measured sizes a frame after
      // the bottom itself first appears stable. Keep the incoming transcript
      // hidden through that trailing measurement so a thread switch never
      // exposes one corrected frame after the atomic layer swap.
      if (initialStableBottomFrames < 8 && initialBottomAttempts < 120) {
        scrollFrame = requestAnimationFrame(commitBottomWrite);
      } else {
        revealTimeline();
      }
    };
    const scheduleBottomWrite = () => {
      if (!bottomPinnedRef.current || scrollFrame !== null) return;
      scrollFrame = requestAnimationFrame(commitBottomWrite);
    };
    const observer = new ResizeObserver(scheduleBottomWrite);
    observer.observe(content);
    observer.observe(viewport);
    // Keep a newly mounted transcript hidden until its measured bottom has
    // settled. The primary timeline switcher keeps the previous chat visible
    // during these frames, then swaps the stable transcript atomically.
    scheduleBottomWrite();
    return () => {
      observer.disconnect();
      if (scrollFrame !== null) cancelAnimationFrame(scrollFrame);
    };
  }, [revealTimeline, threadID, updateAtBottom, updateSentMessageSpacer]);

  return (
    <div
      className={cn("relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden", !ready && "invisible")}
      role="log"
      data-chat-timeline-thread={threadID}
      data-chat-timeline-ready={ready ? "true" : "false"}
      onPointerUp={(event) => {
        if (!onTextSelection) return;
        const selection = window.getSelection();
        if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;
        const range = selection.getRangeAt(0);
        if (!event.currentTarget.contains(range.commonAncestorContainer)) return;
        const chatSelection = createChatTextSelection(selection.toString());
        if (!chatSelection) return;
        onTextSelection(chatSelection, range.getBoundingClientRect());
      }}
    >
      <div
        ref={scrollRef}
        data-chat-scroll-viewport="true"
        className="min-h-0 flex-1 overflow-auto"
        style={{ scrollbarGutter: "stable both-edges", overflowAnchor: "none" }}
        onScroll={handleTimelineScroll}
        onWheel={() => {
          activeScrollUntilRef.current = performance.now() + 160;
          manualScrollIntentRef.current = true;
          requestAnimationFrame(() => { manualScrollIntentRef.current = false; });
        }}
        onPointerDown={() => {
          activeScrollUntilRef.current = performance.now() + 160;
          manualScrollIntentRef.current = true;
        }}
        onPointerUp={() => { manualScrollIntentRef.current = false; }}
        onPointerCancel={() => { manualScrollIntentRef.current = false; }}
        onTouchStart={() => {
          activeScrollUntilRef.current = performance.now() + 160;
          manualScrollIntentRef.current = true;
        }}
        onTouchEnd={() => { manualScrollIntentRef.current = false; }}
      >
        <div ref={contentRef} className="relative mx-auto min-h-full w-[calc(100%-2rem)] max-w-3xl overflow-x-hidden">
        <div
          key={virtualized ? "virtual" : "static"}
          ref={virtualized ? rowVirtualizer.containerRef : undefined}
          className={cn("relative w-full", !virtualized && "flex flex-col gap-3 py-2 pb-6")}
          data-total-rows={renderableRows.length}
          data-mounted-row-ceiling={MAX_MOUNTED_TIMELINE_ROWS}
        >
        {mountedRows.map((mountedRow) => {
          const row = renderableRows[mountedRow.index];
          if (!row) return null;
          return (
            <div
              key={row.key}
              ref={virtualized ? rowVirtualizer.measureElement : undefined}
              data-index={virtualized ? mountedRow.index : undefined}
              data-virtual-row={virtualized ? "true" : undefined}
              data-timeline-row="true"
              data-row-key={row.key}
              className={cn("w-full", virtualized && "absolute left-0 top-0")}
            >
            {(() => {
          if (row.kind === "user") {
            const anchored = sideThreadsByMessage?.get(row.messageID) ?? [];
            const optimistic = optimisticMessage?.id === row.messageID ? optimisticMessage : undefined;
            return (
              <Message
                key={row.key}
                align="end"
                className="flex flex-col items-end gap-1.5"
                data-row-key={row.key}
                data-message-id={row.messageID}
                data-optimistic={optimistic ? "true" : undefined}
              >
                <MessageContent className="items-end gap-1.5">
                {optimistic && optimistic.attachments.length > 0 && (
                  <div className="flex w-fit max-w-[min(82%,35rem)] justify-end">
                    <PendingAttachmentStrip attachments={optimistic.attachments} />
                  </div>
                )}
                {row.attachments.length > 0 && (
                  <div className="flex w-fit max-w-[min(82%,35rem)] flex-wrap justify-end gap-1.5">
                    {row.attachments.map((attachment) => (
                      <SentAttachment key={attachment.id} attachment={attachment} projectID={projectID} threadID={threadID} hostID={hostID} />
                    ))}
                  </div>
                )}
                <TextSelectionPill selections={row.textSelections} />
                <BrowserAnnotationPills annotations={row.annotations} readonly />
                {row.text && (
                  <Bubble variant="muted" align="end">
                    <BubbleContent className="whitespace-pre-wrap text-foreground select-text"><MentionText text={row.text} agents={mentionAgents} /></BubbleContent>
                  </Bubble>
                )}
                {anchored.length > 0 && onOpenSideThread && (
                  <div className="flex justify-end gap-1.5">
                    {anchored.map((side) => (
                      <SideThreadChip
                        key={side.id}
                        side={side}
                        agentsByID={agentsByID}
                        busy={busySideThreadIDs?.has(side.id) ?? false}
                        active={side.id === openSideThreadID}
                        onOpen={() => onOpenSideThread(side.id)}
                      />
                    ))}
                  </div>
                )}
                </MessageContent>
              </Message>
            );
          }
          if (row.kind === "system") {
            return (
              <Marker key={row.key} variant="separator" className="justify-center py-1 text-xs"><MarkerContent className="flex items-center gap-1.5"><Icons.arrowUp aria-hidden="true" />{row.text}</MarkerContent></Marker>
            );
          }
          if (row.kind === "assistant") {
            return (
              <Message key={row.key} align="start"><MessageContent><Bubble variant="ghost" align="start"><BubbleContent className="w-full p-0 leading-relaxed text-foreground"><Markdown text={row.text} isAnimating={false} projectID={projectID} threadID={threadID} hostID={hostID} /></BubbleContent></Bubble></MessageContent></Message>
            );
          }
          if (row.kind === "terminalArchive") {
            return (
              <details key={row.key} className="overflow-hidden rounded-lg border border-border bg-muted/50">
                <summary className="flex min-h-9 cursor-default list-none items-center gap-2 px-3 text-sm text-muted-foreground marker:hidden [&::-webkit-details-marker]:hidden"><Icons.terminal aria-hidden="true" />Terminal session</summary>
                <pre className="max-h-[26.25rem] overflow-auto border-t border-border p-3 font-mono text-xs leading-snug text-foreground select-text">{row.text}</pre>
              </details>
            );
          }
          if (row.kind === "delegation") {
            const delegationAgent = agentsByID?.get(row.delegation.agentID);
            return (
              <SubagentStatusRow
                key={row.key}
                name={row.delegation.agentName?.trim() || delegationAgent?.name || "Agent"}
                status={
                  row.delegation.needsAttention || row.delegation.status === "needs_attention"
                    ? "needs_attention"
                    : delegationAgentStatus(row.delegation)
                }
                agent={delegationAgent}
                onOpen={() => revealAgentActivity(threadID, `maxx:${row.delegation.id}`)}
              />
            );
          }
          const byline = bylineByRowKey.get(row.key);
          const item = row.item;
          const rendered = (() => {
          switch (item.type) {
            case "assistantText":
              return (
                <Message key={row.key} align="start"><MessageContent><Bubble variant="ghost" align="start"><BubbleContent className="w-full p-0 leading-relaxed text-foreground"><Markdown text={item.text} isAnimating={activeTurnID === item.turnID} projectID={projectID} threadID={threadID} hostID={hostID} /></BubbleContent></Bubble></MessageContent></Message>
              );
            case "reasoning":
              return (
                <TimelineDisclosure
                  key={row.key}
                  summary="Thought briefly"
                  leadingIcon={(
                    <BrainIcon
                      data-activity-icon="reasoning"
                      size={14}
                      strokeWidth={1.8}
                      className="shrink-0 text-muted-foreground"
                    />
                  )}
                  contentClassName="leading-relaxed"
                >
                  <Markdown text={item.text} isAnimating={activeTurnID === item.turnID} tone="muted" />
                </TimelineDisclosure>
              );
            case "status":
              return <div key={row.key} className="text-xs text-muted-foreground">{item.text}</div>;
            case "agent":
              return (
                <SubagentStatusRow
                  key={row.key}
                  name={formatActivityName(item.run.title)}
                  status={item.run.status}
                  onOpen={() => revealAgentActivity(threadID, `native:${item.run.id}`)}
                />
              );
            case "interaction":
              return (
                <InteractionCard
                  key={row.key}
                  event={item.event}
                  resolved={resolvedStatus(item.event.requestID)}
                  onResolve={(decision: RuntimeInteractionDecision) => {
                    if (item.event.requestID) onResolve(item.event.requestID, decision);
                  }}
                />
              );
            case "terminal":
              return <Badge key={row.key} variant={item.state === "failed" ? "destructive" : "secondary"} className="w-fit">Turn {item.state}</Badge>;
            case "card":
              return <ActivityCard key={row.key} event={item.event} threadID={threadID} />;
            case "activityGroup":
              return (
                <ActivityGroupCard
                  key={row.key}
                  group={item}
                  threadID={threadID}
                  open={expandedActivityGroups.has(item.key)}
                  openItemKeys={expandedActivityItems}
                  onOpenChange={(open) => setActivityGroupOpen(item.key, open)}
                  onItemOpenChange={setActivityItemOpen}
                />
              );
            default:
              return null;
          }
          })();
          if (!byline || rendered === null) return rendered;
          const bylineTime = turnTimes?.get(item.turnID);
          return (
            <Fragment key={`byline-${row.key}`}>
              <div className="mt-2 flex items-center gap-2 text-xs font-medium text-muted-foreground first:mt-0">
                <AgentAvatar
                  name={byline.name}
                  colorHex={byline.colorHex}
                  emoji={byline.emoji}
                  imagePath={byline.imagePath}
                  size={18}
                />
                <span>{byline.name}</span>
                {bylineTime !== undefined && (
                  <span className="text-xs font-normal tabular-nums text-muted-foreground">{relativeTime(bylineTime)}</span>
                )}
              </div>
              {rendered}
            </Fragment>
          );
            })()}
            </div>
          );
        })}
        </div>
        <div ref={sendSpacerRef} className="shrink-0" aria-hidden="true" style={{ height: 0 }} />
        {rows.length === 0 && <p className="m-auto text-center text-sm text-muted-foreground">Send a message to begin.</p>}
        </div>
      </div>
      <ScrollToBottomButton isAtBottom={isAtBottom} onScrollToBottom={scrollToBottom} />
    </div>
  );
}

/** Message text with agent mentions rendered as accent tokens. */
function MentionText({ text, agents }: { text: string; agents: AgentDefinition[] }) {
  const segments = useMemo(() => splitMentions(text, agents), [agents, text]);
  return (
    <>
      {segments.map((segment, index) =>
        segment.kind === "mention" ? (
          <MentionToken key={index} text={segment.text} agent={segment.agent} />
        ) : (
          <Fragment key={index}>{segment.text}</Fragment>
        ),
      )}
    </>
  );
}

/** One @mention token; hovering it pops the agent's identity card. */
function MentionToken({ text, agent }: { text: string; agent: AgentDefinition }) {
  const spanRef = useRef<HTMLSpanElement>(null);
  const timerRef = useRef<number | null>(null);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  return (
    <span
      ref={spanRef}
      className="cursor-default font-medium text-primary"
      onMouseEnter={() => {
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          if (spanRef.current) setAnchor(spanRef.current.getBoundingClientRect());
        }, 140);
      }}
      onMouseLeave={() => {
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        timerRef.current = null;
        setAnchor(null);
      }}
    >
      {text}
      {anchor && <AgentHoverCard agent={agent} anchor={anchor} />}
    </span>
  );
}

/** Slack-style reply chip under a mention message: participants, count, time. */
function SideThreadChip({
  side,
  agentsByID,
  busy,
  active,
  onOpen,
}: {
  side: ChatThread;
  agentsByID?: Map<string, AgentDefinition>;
  busy: boolean;
  active: boolean;
  onOpen: () => void;
}) {
  // Every agent that spoke in the side thread, current responder last.
  const participants = useMemo(() => {
    const ids = new Map<string, AgentDefinition>();
    for (const message of side.messages) {
      if (!message.agentID) continue;
      const agent = agentsByID?.get(message.agentID);
      if (agent) ids.set(agent.id, agent);
    }
    const current = side.agentID ? agentsByID?.get(side.agentID) : undefined;
    if (current) ids.set(current.id, current);
    return [...ids.values()];
  }, [agentsByID, side]);
  const replies = side.messages.filter((message) => message.role === "assistant").length;

  return (
    <Button
      type="button"
      variant={active ? "secondary" : "outline"}
      size="sm"
      className="h-7 gap-1.5 rounded-full pe-2 ps-1 text-xs"
      title={side.title}
      onClick={onOpen}
    >
      <span className="inline-flex items-center">
        {participants.slice(0, 3).map((agent) => (
          <AgentAvatar
            key={agent.id}
            name={agent.name}
            colorHex={agent.colorHex}
            emoji={agent.emoji}
            imagePath={agent.imagePath}
          />
        ))}
        {participants.length === 0 && <Icons.bubble aria-hidden="true" />}
      </span>
      <span className="font-medium">
        {busy ? "Replying…" : replies === 1 ? "1 reply" : `${replies} replies`}
      </span>
      {busy ? (
        <Spinner className="size-3" />
      ) : (
        <span className="text-xs tabular-nums text-muted-foreground">{relativeTime(side.updatedAt)}</span>
      )}
    </Button>
  );
}

function ScrollToBottomButton({
  isAtBottom,
  onScrollToBottom,
}: {
  isAtBottom: boolean;
  onScrollToBottom: () => void;
}) {
  if (isAtBottom) return null;
  return (
    <IconButton label="Scroll to bottom" tooltip="Scroll to bottom" className="absolute bottom-3 start-1/2 -translate-x-1/2 rounded-full border border-border bg-card shadow-lg" onClick={onScrollToBottom}>
      <Icons.arrowDown />
    </IconButton>
  );
}

function ChatComposerSurface({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="chat-composer"
      className={cn(
        "relative flex min-h-16 flex-col gap-1 rounded-xl border border-border bg-card p-2.5 shadow-sm",
        className,
      )}
      {...props}
    />
  );
}

function NewAgentView({
  projects,
  remotes,
  initialProjectID,
  initialHostID,
  sidebarOpen,
  onCreationStart,
  onCreationComplete,
}: {
  projects: ChatProject[];
  remotes: { host: { id: string; name: string }; workspace: WorkspaceDocument }[];
  initialProjectID: string | null;
  initialHostID: string;
  sidebarOpen: boolean;
  onCreationStart: () => void;
  onCreationComplete: (created: boolean, prompt?: string) => void;
}) {
  const localWorkspace = useAppStore((state) => state.workspace);
  const profiles = localWorkspace?.providerProfiles ?? [];
  const createThreadAndSend = useAppStore((state) => state.createThreadAndSend);
  const addThread = useAppStore((state) => state.addThread);
  const requestVoiceConversation = useAppStore((state) => state.requestVoiceConversation);
  const runtime = useAppStore((state) => state.newThreadRuntime);
  const setRuntime = useAppStore((state) => state.setNewThreadRuntime);
  const surface = useAppStore((state) => state.newThreadSurface);
  const setSurface = useAppStore((state) => state.setNewThreadSurface);
  const environment = useAppStore((state) => state.newThreadEnvironment);
  const setEnvironment = useAppStore((state) => state.setNewThreadEnvironment);
  const addProject = useAppStore((state) => state.addProject);
  const hostStatus = useAppStore((state) => state.hostStatus);
  const terminalModeEnabled = useAppStore((state) => state.terminalModeEnabled);
  const setNewThreadProject = useAppStore((state) => state.setNewThreadProject);
  const error = useAppStore((state) => state.error);
  const hosted = [
    ...projects.filter((project) => !isChatsProject(project)).map((project) => ({
      project,
      hostId: "local",
      hostName: hostStatus?.name ?? "This computer",
    })),
    ...remotes.flatMap((session) =>
      session.workspace.projects.filter((project) => !isChatsProject(project)).map((project) => ({
        project,
        hostId: session.host.id,
        hostName: session.host.name,
      })),
    ),
  ];
  const selectedProject = hosted.find((item) =>
    item.project.id === initialProjectID && item.hostId === initialHostID,
  ) ?? hosted.find((item) => item.project.id === initialProjectID);
  const projectID = selectedProject?.project.id ?? null;
  const selectedContextHostID = selectedProject?.hostId ?? "local";
  const selectedWorkspace = selectedContextHostID === "local"
    ? localWorkspace
    : remotes.find((session) => session.host.id === selectedContextHostID)?.workspace ?? localWorkspace;
  const selectedProfiles = selectedWorkspace?.providerProfiles ?? profiles;
  const agents = selectedWorkspace?.agents ?? [];
  const dictationShortcut = useAppStore((state) => state.keyboardShortcuts.toggleDictation);
  const voiceSettings = useAppStore((state) => state.workspace?.voice ?? DEFAULT_VOICE_SETTINGS);
  const voiceEnabled = voiceSettings.isEnabled;
  const conversationReady = voiceEnabled
    && voiceSettings.ttsApiBase.trim().length > 0
    && voiceSettings.ttsModel.trim().length > 0
    && voiceSettings.voiceID.trim().length > 0;
  const dictation = useDictation({
    boundTo: "new-agent",
    enabled: voiceEnabled && surface === "gui",
    settings: voiceSettings,
    shortcut: dictationShortcut,
  });
  const { draft, setDraft } = dictation;
  const primaryComposerAction = composerPrimaryAction({
    conversationActive: false,
    generationRunning: false,
    hasContent: draft.trim().length > 0,
    voiceEnabled: voiceEnabled && surface === "gui",
  });
  const [sending, setSending] = useState(false);
  const [addingOnHost, setAddingOnHost] = useState<{ id: string; name: string } | null>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const mentionMenu = useMentionMenu({ agents, textareaRef: textRef, setDraft });
  const slashCommandMenu = useSlashCommandMenu({
    provider: runtime.provider,
    profileId: selectedProfiles.find((profile) => profile.provider === runtime.provider)?.id,
    workingDirectory: selectedProject?.project.folderPath,
    hostId: selectedContextHostID,
    textareaRef: textRef,
    setDraft,
  });
  const composerAttachments = useComposerAttachments();

  useEffect(() => textRef.current?.focus(), []);
  const addLocalProject = async () => {
    const folder = await ipc.openProjectDialog();
    if (folder) await addProject(folder, "local");
  };

  const submit = async () => {
    if ((!draft.trim() && (surface === "terminal" || composerAttachments.attachments.length === 0)) || sending) return;
    const prompt = draft.trim();
    const attachmentPaths = surface === "terminal" ? [] : composerAttachments.payload.attachmentPaths;
    const attachmentIds = surface === "terminal" ? [] : composerAttachments.payload.attachmentIds;
    onCreationStart();
    dictation.clear();
    setSending(true);
    const created = await createThreadAndSend(
      projectID,
      runtime.provider,
      runtime.model,
      prompt,
      attachmentPaths,
      runtime.effort,
      runtime.speed,
      surface,
      environment,
      selectedContextHostID,
      attachmentIds,
    );
    setSending(false);
    if (created) composerAttachments.clear();
    else setDraft(prompt);
    onCreationComplete(created, prompt);
    requestAnimationFrame(() => textRef.current?.focus());
  };

  const startConversation = async () => {
    if (!conversationReady || sending) return;
    onCreationStart();
    setSending(true);
    const thread = await addThread(
      projectID,
      runtime.provider,
      runtime.model,
      "Voice conversation",
      runtime.effort,
      runtime.speed,
      "gui",
      environment,
    );
    if (thread) {
      composerAttachments.discard();
      requestVoiceConversation(thread.id);
      onCreationComplete(true);
    } else {
      setSending(false);
      onCreationComplete(false);
    }
  };

  return (
    <div className="workspace-stage flex h-full min-h-0 min-w-0 flex-1 bg-background">
      <main className="relative flex min-w-0 flex-1 flex-col bg-background">
        <header
          className={cn(
            "h-[var(--titlebar-height)] shrink-0 pe-3 [-webkit-app-region:drag]",
            sidebarOpen ? "ps-3" : "ps-[var(--collapsed-content-clearance)]",
          )}
          onMouseDown={beginWindowDrag}
        >
          {!sidebarOpen && <span className="window-sidebar-toggle-cutout" aria-hidden="true" />}
        </header>
        <div className="relative min-h-0 flex-1 overflow-y-auto" data-chat-timeline-thread="new">
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center px-6 pb-[8vh]">
            <h1 data-slot="new-thread-heading" className="text-center text-xl font-semibold tracking-tight text-foreground">
              {selectedProject
                ? <>What should we work on in <span className="border-b border-dotted border-muted-foreground">{projectName(selectedProject.project)}</span>?</>
                : "What should we work on?"}
            </h1>
          </div>
        </div>
        <footer className="flex shrink-0 flex-col gap-2 px-4 pb-4">
          {error && <Alert variant="destructive" className="mx-auto w-full max-w-3xl py-1.5"><AlertDescription className="text-xs">{error}</AlertDescription></Alert>}
          {surface === "gui" && <DictationStatus dictation={dictation} />}
          <div className="mx-auto w-full max-w-3xl rounded-2xl bg-card/80 shadow-sm">
            <NewThreadContextBar
              projects={hosted}
              remoteHosts={remotes.map((session) => session.host)}
              selected={selectedProject}
              environment={environment}
              disabled={sending}
              onSelectProject={(item) => {
                setNewThreadProject(item.project.id, item.hostId);
              }}
              onClearProject={() => {
                setNewThreadProject(null, "local");
                setSurface("gui");
              }}
              onEnvironmentChange={setEnvironment}
              onAddLocalProject={() => void addLocalProject()}
              onAddRemoteProject={setAddingOnHost}
            />
            <ChatComposerSurface
              className="shadow-none"
              onPaste={composerAttachments.onPaste}
              onDragOver={composerAttachments.onDragOver}
              onDrop={composerAttachments.onDrop}
            >
            <SlashCommandMenu menu={slashCommandMenu} />
            <MentionMenu menu={mentionMenu} />
            {surface === "gui" && <PendingAttachmentStrip attachments={composerAttachments.attachments} onRemove={composerAttachments.remove} />}
            <MentionTextarea
              ref={textRef}
              agents={agents}
              rows={1}
              value={draft}
              aria-label="New agent prompt"
              aria-controls={slashCommandMenu.open ? "composer-slash-menu" : undefined}
              aria-expanded={slashCommandMenu.open}
              placeholder="Plan, build, or ask anything"
              onChange={(event) => {
                setDraft(event.target.value);
                mentionMenu.refresh();
                slashCommandMenu.refresh();
              }}
              onClick={() => {
                mentionMenu.refresh();
                slashCommandMenu.refresh();
              }}
              onKeyUp={(event) => {
                if (event.key.startsWith("Arrow")) {
                  mentionMenu.refresh();
                  slashCommandMenu.refresh();
                }
              }}
              onKeyDown={(event) => {
                if (slashCommandMenu.onKeyDown(event)) return;
                if (mentionMenu.onKeyDown(event)) return;
                if (event.key === "Escape" && dictation.isActive) {
                  event.preventDefault();
                  dictation.cancel();
                  return;
                }
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void submit();
                }
              }}
            />
            <div className="-mx-0.5 -mb-0.5 flex min-h-7 items-end justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1">
                {surface === "gui" && <AttachFilesButton disabled={sending} onChoose={() => void composerAttachments.choose()} />}
                <RuntimePicker
                  provider={runtime.provider}
                  model={runtime.model}
                  effort={runtime.effort}
                  speed={runtime.speed}
                  profiles={
                    selectedContextHostID === "local"
                      ? profiles
                      : remotes.find((session) => session.host.id === selectedContextHostID)
                          ?.workspace.providerProfiles ?? profiles
                  }
                  hostId={selectedContextHostID}
                  workingDirectory={selectedProject?.project.folderPath}
                  triggerVariant="ghost"
                  onChange={setRuntime}
                />
              </div>
              <div className="flex items-center gap-2">
                {terminalModeEnabled && selectedProject && (
                  <IconButton
                    className={cn("rounded-full", surface === "terminal" && "bg-muted text-foreground")}
                    label={surface === "terminal" ? "Use GUI chat" : "Start in terminal mode"}
                    tooltip={surface === "terminal" ? "Use GUI chat" : "Start in terminal mode"}
                    aria-pressed={surface === "terminal"}
                    disabled={sending}
                    onClick={() => {
                      const next = surface === "terminal" ? "gui" : "terminal";
                      if (next === "terminal") {
                        dictation.stop();
                        composerAttachments.discard();
                      }
                      setSurface(next);
                      requestAnimationFrame(() => textRef.current?.focus());
                    }}
                  >
                    <Icons.terminal />
                  </IconButton>
                )}
                {surface === "gui" && (
                  <DictationButton
                    dictation={dictation}
                    visible={voiceEnabled}
                    disabled={sending}
                    shortcut={dictationShortcut}
                  />
                )}
                {surface === "gui" && composerAttachments.attachments.length === 0 && primaryComposerAction === "conversation" ? (
                  <VoiceConversationActionButton
                    onClick={() => void startConversation()}
                    disabled={!conversationReady || sending || dictation.isActive}
                    title={!conversationReady
                      ? "Configure a TTS endpoint, model, and named voice in Settings first."
                      : dictation.isActive
                        ? "Stop dictation before starting a conversation."
                        : "Create a chat and start a voice conversation"}
                  />
                ) : (
                  <IconButton className="rounded-full" label={surface === "terminal" ? "Start terminal chat" : "Start agent"} tooltip={surface === "terminal" ? "Start terminal chat" : "Start agent"} variant="default" size="icon-sm" disabled={(!draft.trim() && (surface === "terminal" || composerAttachments.attachments.length === 0)) || sending} onClick={() => void submit()}>
                    {sending ? <Spinner /> : <Icons.arrowUp />}
                  </IconButton>
                )}
              </div>
            </div>
            </ChatComposerSurface>
          </div>
        </footer>
        {addingOnHost && (
          <HostFolderPicker
            hostId={addingOnHost.id}
            hostName={addingOnHost.name}
            onSelect={(folder) => {
              const hostID = addingOnHost.id;
              setAddingOnHost(null);
              void addProject(folder, hostID);
            }}
            onCancel={() => setAddingOnHost(null)}
          />
        )}
      </main>
    </div>
  );
}
