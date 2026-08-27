import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EventKind, type ProviderRuntimeEvent } from "../contract/types";
import type { ActivityGroupTimelineItem, ActivityTimelineItem } from "../contract/activityGroups";
import { ActivityCard, ActivityGroupCard, InteractionCard } from "./EventCards";

function toolEvent(): ProviderRuntimeEvent {
  return {
    schemaVersion: 1,
    id: "event-1",
    providerInstanceID: "provider-1",
    threadID: "thread-1",
    turnID: "turn-1",
    itemID: "item-1",
    sequence: 1,
    occurredAt: 1,
    kind: EventKind.tool,
    payload: {
      title: "Read package.json",
      tool: {
        name: "read",
        input: "/Users/scott/Developer/maxx/package.json",
        output: "package contents",
        state: "completed",
      },
    },
  };
}

function activityItem(event: ProviderRuntimeEvent, key = event.itemID ?? event.id): ActivityTimelineItem {
  return {
    type: "card",
    key: `card:${event.turnID}:${key}`,
    turnID: event.turnID,
    kind: event.kind,
    event,
  };
}

function activityGroup(
  items: ActivityTimelineItem[],
  live: boolean,
): ActivityGroupTimelineItem {
  return {
    type: "activityGroup",
    key: `activity-group:${items[0]?.turnID}:${items[0]?.key}`,
    turnID: items[0]?.turnID ?? "turn-1",
    items,
    live,
  };
}

describe("ActivityCard", () => {
  it("renders tool activity as a collapsed disclosure row", () => {
    const markup = renderToStaticMarkup(
      <ActivityCard event={toolEvent()} threadID="thread-1" />,
    );

    expect(markup).toContain('aria-expanded="false"');
    expect(markup).toContain('data-activity-icon="read"');
    expect(markup).toContain('data-disclosure-chevron="trailing"');
    expect(markup.indexOf('data-activity-icon="read"')).toBeLessThan(markup.indexOf("Read"));
    expect(markup.indexOf("Read package.json")).toBeLessThan(markup.indexOf('data-disclosure-chevron="trailing"'));
    expect(markup).toContain("Read");
    expect(markup).toContain("Read package.json");
    expect(markup).not.toContain("px-2");
    expect(markup).not.toContain("package contents");
  });

  it("formats identifier-style tool names as sentence-case labels", () => {
    const event = toolEvent();
    event.payload.title = "send_to_agent";
    event.payload.tool!.name = "send_to_agent";

    const markup = renderToStaticMarkup(
      <ActivityCard event={event} threadID="thread-1" />,
    );

    expect(markup).toContain("Send to agent");
    expect(markup).not.toContain("send_to_agent");
  });
});

describe("ActivityGroupCard", () => {
  const renderGroup = (
    group: ActivityGroupTimelineItem,
    open = false,
    openItemKeys: ReadonlySet<string> = new Set(),
  ) => renderToStaticMarkup(
    <ActivityGroupCard
      group={group}
      threadID="thread-1"
      open={open}
      openItemKeys={openItemKeys}
      onOpenChange={() => undefined}
      onItemOpenChange={() => undefined}
    />,
  );

  it("keeps a finalized one-off call specific instead of replacing it with a generic summary", () => {
    const item = activityItem(toolEvent());
    const markup = renderGroup(activityGroup([item], false));

    expect(markup).toContain("Read package.json");
    expect(markup).not.toContain("Read files");
    expect(markup).toContain('data-activity-count="1"');
  });

  it("summarizes a finalized multi-call chain by normalized activity category", () => {
    const read = activityItem(toolEvent(), "read");
    const command = activityItem({
      ...toolEvent(),
      id: "event-command",
      itemID: "command",
      kind: EventKind.command,
      payload: { command: "git status", state: "completed" },
    });
    const edit = activityItem({
      ...toolEvent(),
      id: "event-edit",
      itemID: "edit",
      kind: EventKind.fileChange,
      payload: { files: [{ path: "SidePanel.tsx", changeType: "update" }], state: "completed" },
    });
    const markup = renderGroup(activityGroup([command, read, edit], false));

    expect(markup).toContain("Edited files, read files, ran commands");
    expect(markup).toContain('data-activity-icon="used"');
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).not.toContain("git status");
    expect(markup).toContain('data-activity-count="3"');
  });

  it("shows only the newest active call while a multi-call chain is collapsed", () => {
    const readEvent = toolEvent();
    readEvent.itemID = "read";
    readEvent.payload.tool!.state = "running";
    const commandEvent: ProviderRuntimeEvent = {
      ...toolEvent(),
      id: "event-command",
      itemID: "command",
      kind: EventKind.command,
      payload: { command: "git diff", state: "running" },
    };
    const markup = renderGroup(activityGroup([
      activityItem(readEvent),
      activityItem(commandEvent),
    ], true));

    expect(markup).toContain("git diff");
    expect(markup).toContain('data-activity-icon="ran"');
    expect(markup).toContain("2 active");
    expect(markup).not.toContain("Read package.json");
    expect(markup).toContain('data-activity-shimmer="true"');
    expect(markup).toContain("activity-text-shimmer");
    expect(markup).not.toContain("activity-line-shimmer");
    expect(markup).not.toContain('data-slot="spinner"');
    expect(markup).toContain("working");
  });

  it("keeps finalized activity rows static", () => {
    const markup = renderGroup(activityGroup([activityItem(toolEvent())], false));

    expect(markup).not.toContain("data-activity-shimmer");
    expect(markup).not.toContain("working");
  });

  it("keeps the chain and an inspected item visible when open during processing", () => {
    const read = activityItem(toolEvent(), "read");
    const command = activityItem({
      ...toolEvent(),
      id: "event-command",
      itemID: "command",
      kind: EventKind.command,
      payload: { command: "git diff", state: "running" },
    });
    const markup = renderGroup(activityGroup([read, command], true), true, new Set([read.key]));

    expect(markup).toContain('aria-expanded="true"');
    expect(markup).toContain("Read package.json");
    expect(markup).toContain("package contents");
    expect(markup).toContain("git diff");
  });
});

describe("InteractionCard", () => {
  it("places rejection actions before session and one-time approvals", () => {
    const event: ProviderRuntimeEvent = {
      ...toolEvent(),
      kind: EventKind.approvalRequest,
      payload: {
        approval: {
          kind: "command",
          title: "Run command?",
          paths: [],
          options: [
            { id: "once", title: "Allow once", kind: "approve", isPersistent: false },
            { id: "session", title: "Always allow", kind: "approveForSession", isPersistent: true },
            { id: "deny", title: "Deny", kind: "deny", isPersistent: false },
            { id: "cancel", title: "Cancel turn", kind: "cancel", isPersistent: false },
          ],
        },
      },
    };

    const markup = renderToStaticMarkup(
      <InteractionCard event={event} resolved={null} onResolve={() => undefined} />,
    );

    expect(markup.indexOf("Cancel turn")).toBeLessThan(markup.indexOf("Deny"));
    expect(markup.indexOf("Deny")).toBeLessThan(markup.indexOf("Always allow"));
    expect(markup.indexOf("Always allow")).toBeLessThan(markup.indexOf("Allow once"));
    expect(markup).toContain("justify-end");
  });
});
