import type { BrowserWindow } from "electron";
import type { JsonValue } from "./contracts.js";

interface ChatRegressionSmokeOptions {
  window: BrowserWindow;
  projectID: string;
  parentThreadID: string;
  shortThreadLabel: string;
  attachmentCount: number;
  enforcePerformance: boolean;
  enforceCompatibility: boolean;
  emitRenderer: (event: string, payload: JsonValue) => void;
}

interface GeometryProbe {
  found: boolean;
  bottomDistance: number;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  visible: boolean;
}

interface ChatRegressionReport {
  ok: boolean;
  functional: Record<string, boolean>;
  performance: Record<string, number | boolean>;
  knownCompatibilityFailures: string[];
  knownPerformanceFailures: string[];
}

const sleep = (duration: number) => new Promise<void>((resolve) => setTimeout(resolve, duration));

async function evaluate<T>(window: BrowserWindow, source: string): Promise<T> {
  return await window.webContents.executeJavaScript(source) as T;
}

async function waitFor<T>(
  window: BrowserWindow,
  source: string,
  accept: (value: T) => boolean,
  timeout = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeout;
  let value = await evaluate<T>(window, source);
  while (!accept(value) && Date.now() < deadline) {
    await sleep(50);
    value = await evaluate<T>(window, source);
  }
  return value;
}

const geometrySource = `(() => {
  const log = document.querySelector('[role="log"]');
  const viewport = log?.firstElementChild;
  if (!(viewport instanceof HTMLElement)) return { found: false, bottomDistance: Infinity, scrollTop: 0, scrollHeight: 0, clientHeight: 0, visible: false };
  const style = getComputedStyle(log);
  return {
    found: true,
    bottomDistance: viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight,
    scrollTop: viewport.scrollTop,
    scrollHeight: viewport.scrollHeight,
    clientHeight: viewport.clientHeight,
    visible: style.visibility !== 'hidden' && viewport.clientHeight > 0
  };
})()`;

export async function runChatRegressionSmoke(options: ChatRegressionSmokeOptions): Promise<ChatRegressionReport> {
  const { window } = options;
  const functional: Record<string, boolean> = {};
  const performance: Record<string, number | boolean> = {};
  const knownCompatibilityFailures: string[] = [];
  const knownPerformanceFailures: string[] = [];
  const baselinePerformanceRegressions: string[] = [];

  const initial = await waitFor<GeometryProbe>(
    window,
    geometrySource,
    (value) => value.found && value.visible && value.scrollHeight > value.clientHeight,
    30_000,
  );
  functional.tournamentLoaded = initial.found && initial.visible;
  functional.initialThreadAtBottom = Math.abs(initial.bottomDistance) <= 2;

  const subagentState = await evaluate<{ count: number; labels: string[] }>(window, `(() => {
    const buttons = [...document.querySelectorAll('button[aria-label*=" in Subagents,"]')];
    return { count: buttons.length, labels: buttons.map((button) => button.getAttribute('aria-label') ?? '') };
  })()`);
  functional.fiveSubagentsDisplayed = subagentState.count === 5;

  const browserArtifact = await waitFor<{ images: number; failed: boolean }>(window, `(() => ({
    images: [...document.images].filter((image) => image.alt === 'Browser regression artifact' && image.complete && image.naturalWidth === 1218 && image.naturalHeight === 1396).length,
    failed: document.body.innerText.includes('Could not load image')
  }))()`, (value) => value.images > 0 || value.failed, 10_000);
  functional.browserArtifactRendered = browserArtifact.images === 1 && !browserArtifact.failed;

  const subagentDetail = await evaluate<boolean>(window, `(() => {
    const button = document.querySelector('button[aria-label*=" in Subagents,"]');
    if (!(button instanceof HTMLElement)) return false;
    button.click();
    return true;
  })()`);
  const detailVisible = subagentDetail && await waitFor<boolean>(
    window,
    `Boolean(document.querySelector('[aria-label="Agent chat transcript"]'))`,
    Boolean,
    5_000,
  );
  functional.subagentDetailOpens = detailVisible;
  await evaluate(window, `document.querySelector('button[aria-label="Close panel"]')?.click()`);

  const switchedToShort = await evaluate<boolean>(window, `(() => {
    const label = ${JSON.stringify(options.shortThreadLabel)};
    const button = [...document.querySelectorAll('button')].find((candidate) => candidate.getAttribute('aria-label') === label);
    if (!(button instanceof HTMLElement)) return false;
    button.click();
    return true;
  })()`);
  const shortGeometry = switchedToShort
    ? await waitFor<GeometryProbe>(window, geometrySource, (value) => value.found && value.visible, 10_000)
    : initial;
  functional.switchToShortAtBottom = switchedToShort && Math.abs(shortGeometry.bottomDistance) <= 2;
  const switchedBack = await evaluate<boolean>(window, `(() => {
    const button = document.querySelector('button[aria-current="page"]');
    const rows = [...document.querySelectorAll('.thread-row-select')];
    const parent = rows.find((candidate) => candidate !== button && candidate.getAttribute('aria-label') !== ${JSON.stringify(options.shortThreadLabel)});
    if (!(parent instanceof HTMLElement)) return false;
    parent.click();
    return true;
  })()`);
  const parentGeometry = switchedBack
    ? await waitFor<GeometryProbe>(window, geometrySource, (value) => value.found && value.visible && value.scrollHeight > value.clientHeight, 30_000)
    : shortGeometry;
  functional.switchBackToTournamentAtBottom = switchedBack && Math.abs(parentGeometry.bottomDistance) <= 2;

  await evaluate(window, `(() => {
    const log = document.querySelector('[role="log"]');
    const viewport = log?.firstElementChild;
    if (!(viewport instanceof HTMLElement)) return false;
    viewport.scrollTop = 0;
    viewport.dispatchEvent(new Event('scroll', { bubbles: true }));
    return true;
  })()`);
  const scrollButtonShown = await waitFor<boolean>(
    window,
    `Boolean(document.querySelector('button[aria-label="Scroll to bottom"]'))`,
    Boolean,
    5_000,
  );
  const scrollButtonClicked = scrollButtonShown && await evaluate<boolean>(window, `(() => {
    const button = document.querySelector('button[aria-label="Scroll to bottom"]');
    if (!(button instanceof HTMLElement)) return false;
    button.click();
    return true;
  })()`);
  const afterScrollButton = scrollButtonClicked
    ? await waitFor<GeometryProbe>(window, geometrySource, (value) => Math.abs(value.bottomDistance) <= 2, 5_000)
    : initial;
  functional.scrollToBottomButton = scrollButtonShown && scrollButtonClicked && Math.abs(afterScrollButton.bottomDistance) <= 2;

  const jitter = await evaluate<{ drift: number; frameMax: number }>(window, `(async () => {
    const viewport = document.querySelector('[role="log"]')?.firstElementChild;
    if (!(viewport instanceof HTMLElement)) return { drift: Infinity, frameMax: Infinity };
    viewport.scrollTop = Math.round((viewport.scrollHeight - viewport.clientHeight) * 0.52);
    viewport.dispatchEvent(new Event('scroll', { bubbles: true }));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const start = viewport.scrollTop;
    let previous = performance.now();
    let frameMax = 0;
    for (let index = 0; index < 20; index += 1) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const now = performance.now();
      frameMax = Math.max(frameMax, now - previous);
      previous = now;
    }
    return { drift: Math.abs(viewport.scrollTop - start), frameMax };
  })()`);
  performance.idleScrollDriftPx = jitter.drift;
  performance.maxSampledFrameMs = jitter.frameMax;
  performance.noUncommandedScrollJitter = jitter.drift <= 1;
  performance.baselineMaxIdleScrollDriftPx = 32;
  if (jitter.drift > 1) knownPerformanceFailures.push(`idle scroll position drifted ${Math.round(jitter.drift)} px (target <=1 px)`);
  if (jitter.drift > 32) baselinePerformanceRegressions.push(`idle scroll drift exceeded the 32 px captured-baseline ceiling (${Math.round(jitter.drift)} px)`);

  await evaluate(window, `(() => {
    const viewport = document.querySelector('[role="log"]')?.firstElementChild;
    if (viewport instanceof HTMLElement) {
      viewport.scrollTop = viewport.scrollHeight;
      viewport.dispatchEvent(new Event('scroll', { bubbles: true }));
    }
  })()`);
  const streamTurnID = "33333333-3333-4333-8333-333333333333";
  for (let sequence = 1; sequence <= 6; sequence += 1) {
    options.emitRenderer("runtime://event", {
      projectID: options.projectID,
      threadID: options.parentThreadID,
      event: {
        schemaVersion: 1,
        id: `33333333-3333-4333-8333-${String(sequence).padStart(12, "0")}`,
        providerInstanceID: "00000000-0000-4000-8000-000000000002",
        threadID: options.parentThreadID,
        turnID: streamTurnID,
        sequence,
        occurredAt: Date.now() / 1_000 + sequence / 1_000,
        kind: "assistant.text.delta",
        payload: { text: sequence === 6 ? " STREAM_AUTOSCROLL_SENTINEL" : ` stream-${sequence}` },
      },
    });
    await sleep(35);
  }
  const streamGeometry = await waitFor<GeometryProbe & { sentinel: boolean; button: boolean }>(window, `(() => {
    const base = ${geometrySource};
    return { ...base, sentinel: document.body.innerText.includes('STREAM_AUTOSCROLL_SENTINEL'), button: Boolean(document.querySelector('button[aria-label="Scroll to bottom"]')) };
  })()`, (value) => value.sentinel, 5_000);
  functional.bottomPinnedStreaming = streamGeometry.sentinel && streamGeometry.bottomDistance <= 2 && !streamGeometry.button;

  options.emitRenderer("turn://finished", {
    projectID: options.projectID,
    threadID: options.parentThreadID,
    turnID: streamTurnID,
    terminalState: "completed",
  });
  await sleep(50);

  const unpinnedBefore = await evaluate<number>(window, `(() => {
    const viewport = document.querySelector('[role="log"]')?.firstElementChild;
    if (!(viewport instanceof HTMLElement)) return -1;
    viewport.scrollTop = Math.round((viewport.scrollHeight - viewport.clientHeight) * 0.45);
    viewport.dispatchEvent(new Event('scroll', { bubbles: true }));
    return viewport.scrollTop;
  })()`);
  const unpinnedTurnID = "44444444-4444-4444-8444-444444444444";
  options.emitRenderer("runtime://event", {
    projectID: options.projectID,
    threadID: options.parentThreadID,
    event: {
      schemaVersion: 1,
      id: "44444444-4444-4444-8444-000000000001",
      providerInstanceID: "00000000-0000-4000-8000-000000000002",
      threadID: options.parentThreadID,
      turnID: unpinnedTurnID,
      sequence: 1,
      occurredAt: Date.now() / 1_000,
      kind: "assistant.text.delta",
      payload: { text: " STREAM_UNPINNED_SENTINEL" },
    },
  });
  await sleep(100);
  const unpinnedAfter = await evaluate<{ scrollTop: number; button: boolean }>(window, `(() => {
    const viewport = document.querySelector('[role="log"]')?.firstElementChild;
    return {
      scrollTop: viewport instanceof HTMLElement ? viewport.scrollTop : -1,
      button: Boolean(document.querySelector('button[aria-label="Scroll to bottom"]'))
    };
  })()`);
  functional.streamingDoesNotStealScroll = Math.abs(unpinnedAfter.scrollTop - unpinnedBefore) <= 1 && unpinnedAfter.button;
  options.emitRenderer("turn://finished", {
    projectID: options.projectID,
    threadID: options.parentThreadID,
    turnID: unpinnedTurnID,
    terminalState: "completed",
  });
  await evaluate(window, `(() => {
    const viewport = document.querySelector('[role="log"]')?.firstElementChild;
    if (viewport instanceof HTMLElement) {
      viewport.scrollTop = viewport.scrollHeight;
      viewport.dispatchEvent(new Event('scroll', { bubbles: true }));
    }
  })()`);
  await sleep(50);

  const attachState = await evaluate<boolean>(window, `(async () => {
    const button = document.querySelector('button[aria-label="Attach files"]');
    if (!(button instanceof HTMLElement)) return false;
    button.click();
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (document.querySelector('[aria-label="${options.attachmentCount} attached files"]')) return true;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return false;
  })()`);
  functional.mediaPendingComposer = attachState;

  const messageText = `CHAT_REGRESSION_${Date.now()}`;
  const sendStartedAt = Date.now();
  const submitted = await evaluate<boolean>(window, `(async () => {
    const textarea = document.querySelector('textarea[aria-label="Send follow-up"]');
    if (!(textarea instanceof HTMLTextAreaElement)) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    setter?.call(textarea, ${JSON.stringify(messageText)});
    textarea.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ${JSON.stringify(messageText)} }));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const button = document.querySelector('button[aria-label="Send message"]');
    if (!(button instanceof HTMLElement)) return false;
    button.click();
    return true;
  })()`);
  const messageProbeSource = `(() => {
        const node = [...document.querySelectorAll('[data-slot="bubble-content"]')].find((candidate) => candidate.textContent?.includes(${JSON.stringify(messageText)}));
        const message = node?.closest('[data-slot="message"]');
        const viewport = document.querySelector('[role="log"]')?.firstElementChild;
        if (!(message instanceof HTMLElement) || !(viewport instanceof HTMLElement)) return { visible: false, topOffset: Infinity, mediaKinds: [] };
        const kinds = [];
        if (message.querySelector('img')) kinds.push('image');
        if (message.querySelector('audio')) kinds.push('audio');
        if (message.querySelector('video')) kinds.push('video');
        if ([...message.querySelectorAll('*')].some((element) => element.textContent?.includes('fixture.txt'))) kinds.push('file');
        return { visible: true, topOffset: Math.abs(message.getBoundingClientRect().top - viewport.getBoundingClientRect().top), mediaKinds: kinds };
      })()`;
  const messageVisible = submitted
    ? await waitFor<{ visible: boolean; topOffset: number; mediaKinds: string[] }>(window, messageProbeSource, (value) => value.visible, 20_000)
    : { visible: false, topOffset: Number.POSITIVE_INFINITY, mediaKinds: [] };
  const sendVisibleMs = Date.now() - sendStartedAt;
  await sleep(500);
  const messageProbe = messageVisible.visible
    ? await evaluate<{ visible: boolean; topOffset: number; mediaKinds: string[] }>(window, messageProbeSource)
    : messageVisible;
  performance.sendClickToVisibleMs = sendVisibleMs;
  performance.messageTopOffsetPx = messageProbe.topOffset;
  performance.baselineMaxSendClickToVisibleMs = 5_000;
  performance.baselineMaxMessageTopOffsetPx = 600;
  functional.sentMessageDisplayed = messageProbe.visible;
  functional.sentMediaClassesRendered = ["image", "audio", "video", "file"].every((kind) => messageProbe.mediaKinds.includes(kind));
  if (!functional.sentMediaClassesRendered) {
    knownCompatibilityFailures.push("sent audio/video attachments are blocked by the current media-src CSP before controls can remain playable");
  }
  const sendFast = sendVisibleMs < 100;
  const topAligned = messageProbe.topOffset <= 24;
  performance.sendMessageUnder100Ms = sendFast;
  performance.sentMessageTopAligned = topAligned;
  if (!sendFast) knownPerformanceFailures.push(`send click-to-visible was ${sendVisibleMs} ms (target <100 ms)`);
  if (!topAligned) knownPerformanceFailures.push(`sent message top offset was ${Math.round(messageProbe.topOffset)} px (target <=24 px)`);
  if (sendVisibleMs > 5_000) baselinePerformanceRegressions.push(`send click-to-visible exceeded the 5000 ms captured-baseline ceiling (${sendVisibleMs} ms)`);
  if (messageProbe.topOffset > 600) baselinePerformanceRegressions.push(`sent message top offset exceeded the 600 px captured-baseline ceiling (${Math.round(messageProbe.topOffset)} px)`);

  await sleep(300);
  const reloaded = new Promise<void>((resolve) => window.webContents.once("did-finish-load", () => resolve()));
  window.webContents.reload();
  await reloaded;
  await waitFor<GeometryProbe>(window, geometrySource, (value) => value.found && value.visible, 30_000);
  const persistence = await waitFor<{ domCount: number; persistedCount: number; attachmentCount: number }>(window, `(async () => {
    const messageText = ${JSON.stringify(messageText)};
    const domCount = [...document.querySelectorAll('[data-slot="bubble-content"]')]
      .filter((candidate) => candidate.textContent?.includes(messageText)).length;
    const workspace = await globalThis.maxx.invoke('workspace_snapshot', {});
    const project = workspace.projects.find((candidate) => candidate.id === ${JSON.stringify(options.projectID)});
    const thread = project?.threads.find((candidate) => candidate.id === ${JSON.stringify(options.parentThreadID)});
    const messages = thread?.messages.filter((message) => message.content === messageText) ?? [];
    return { domCount, persistedCount: messages.length, attachmentCount: messages[0]?.attachments?.length ?? 0 };
  })()`, (value) => value.domCount === 1 && value.persistedCount === 1, 15_000);
  functional.sentMessagePersistsWithoutDuplicate = persistence.domCount === 1
    && persistence.persistedCount === 1
    && persistence.attachmentCount === options.attachmentCount;

  const allowedKnownFailures = new Set(["sentMediaClassesRendered"]);
  const functionalFailures = Object.entries(functional)
    .filter(([name, passed]) => !passed && !allowedKnownFailures.has(name))
    .map(([name]) => name);
  if (functionalFailures.length > 0) throw new Error(`Chat compatibility failures: ${functionalFailures.join(", ")}`);
  if (baselinePerformanceRegressions.length > 0) {
    throw new Error(`Chat captured-baseline regressions: ${baselinePerformanceRegressions.join("; ")}`);
  }
  if (options.enforceCompatibility && knownCompatibilityFailures.length > 0) {
    throw new Error(`Known chat compatibility failures: ${knownCompatibilityFailures.join("; ")}`);
  }
  if (options.enforcePerformance && knownPerformanceFailures.length > 0) {
    throw new Error(`Chat performance failures: ${knownPerformanceFailures.join("; ")}`);
  }
  return { ok: true, functional, performance, knownCompatibilityFailures, knownPerformanceFailures };
}
