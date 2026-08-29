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
  stressCycles: number;
  soakMs: number;
  onSoakStarted: () => void;
  rendererHealthSnapshot: () => {
    failures: number;
    unresponsive: number;
    performanceEntries: number;
    safeMode: boolean;
  };
  rendererRuntimeSnapshot: () => Record<string, { calls: number; totalBytes: number; maxBytes: number }>;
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

  const subagentSummaryOpened = await evaluate<boolean>(window, `(() => {
    const button = document.querySelector('button[aria-label^="Open Subagents,"]');
    if (!(button instanceof HTMLElement)) return false;
    button.click();
    return true;
  })()`);
  const subagentState = subagentSummaryOpened
    ? await waitFor<{ count: number; labels: string[] }>(window, `(() => {
      const buttons = [...document.querySelectorAll('button[aria-label^="View "][aria-label$=" output"]')];
      return { count: buttons.length, labels: buttons.map((button) => button.getAttribute('aria-label') ?? '') };
    })()`, (value) => value.count === 5, 5_000)
    : { count: 0, labels: [] };
  functional.fiveSubagentsDisplayed = subagentSummaryOpened && subagentState.count === 5;

  const browserArtifact = await waitFor<{
    images: number;
    failed: boolean;
    frameRatio: number;
    naturalRatio: number;
  }>(window, `(() => {
    const image = [...document.images].find((candidate) => candidate.alt === 'Browser regression artifact'
      && candidate.complete && candidate.naturalWidth === 1218 && candidate.naturalHeight === 1396);
    const frame = image?.parentElement?.getBoundingClientRect();
    return {
      images: image ? 1 : 0,
      failed: document.body.innerText.includes('Could not load image'),
      frameRatio: frame && frame.height > 0 ? frame.width / frame.height : 0,
      naturalRatio: image ? image.naturalWidth / image.naturalHeight : 0
    };
  })()`, (value) => value.images > 0 || value.failed, 10_000);
  functional.browserArtifactRendered = browserArtifact.images === 1 && !browserArtifact.failed;
  functional.browserArtifactAspectRatioPreserved = browserArtifact.images === 1
    && Math.abs(browserArtifact.frameRatio - browserArtifact.naturalRatio) <= 0.02;

  const childThreadIDs = await evaluate<string[]>(window, `(async () => {
    const workspace = await globalThis.maxx.invoke('workspace_catalog', {});
    const project = workspace.projects.find((candidate) => candidate.id === ${JSON.stringify(options.projectID)});
    const parent = project?.threads.find((candidate) => candidate.id === ${JSON.stringify(options.parentThreadID)});
    const ids = new Set((parent?.delegations ?? []).map((delegation) => delegation.childThreadID));
    return [...ids];
  })()`);
  await evaluate(window, `(async () => {
    const log = document.querySelector('[role="log"]');
    globalThis.__maxxChildBurstMutations = 0;
    globalThis.__maxxChildBurstLastMutationAt = performance.now();
    globalThis.__maxxChildBurstObserver = new MutationObserver((records) => {
      globalThis.__maxxChildBurstMutations += records.length;
      globalThis.__maxxChildBurstLastMutationAt = performance.now();
    });
    if (log) globalThis.__maxxChildBurstObserver.observe(log, { childList: true, characterData: true, subtree: true });
    const deadline = performance.now() + 5_000;
    while (performance.now() < deadline) {
      const mediaSettled = document.querySelector('[data-media-state="loading"]') === null;
      const quietFor = performance.now() - globalThis.__maxxChildBurstLastMutationAt;
      if (mediaSettled && quietFor >= 500) break;
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    // Media decode and virtual-row measurement can legitimately finish after
    // the artifact readiness probe. Measure only mutations caused by the child
    // event burst, after the parent transcript has reached a quiet baseline.
    globalThis.__maxxChildBurstMutations = 0;
  })()`);
  const childBurstStartedAt = Date.now();
  for (let index = 0; index < 215 && childThreadIDs.length > 0; index += 1) {
    const childThreadID = childThreadIDs[index % childThreadIDs.length];
    options.emitRenderer("runtime://event", {
      projectID: options.projectID,
      threadID: childThreadID,
      event: {
        schemaVersion: 1,
        id: `55555555-5555-4555-8555-${String(index).padStart(12, "0")}`,
        providerInstanceID: "00000000-0000-4000-8000-000000000003",
        threadID: childThreadID,
        turnID: `55555555-5555-4555-8555-${childThreadID.slice(0, 12)}`,
        sequence: index + 1,
        occurredAt: Date.now() / 1_000 + index / 10_000,
        kind: "assistant.text.delta",
        payload: { text: "x" },
      },
    });
  }
  const childBurstDispatchMs = Date.now() - childBurstStartedAt;
  await sleep(150);
  const childBurst = await evaluate<GeometryProbe & { mutations: number }>(window, `(() => {
    globalThis.__maxxChildBurstObserver?.disconnect();
    const base = ${geometrySource};
    return { ...base, mutations: globalThis.__maxxChildBurstMutations ?? -1 };
  })()`);
  performance.childBurstDispatchMs = childBurstDispatchMs;
  performance.parentMutationsDuringChildBurst = childBurst.mutations;
  functional.childBurstIsolatedFromParent = childThreadIDs.length === 5
    && childBurst.mutations === 0
    && Math.abs(childBurst.bottomDistance) <= 2;

  const subagentDetail = await evaluate<boolean>(window, `(() => {
    const button = document.querySelector('button[aria-label^="View "][aria-label$=" output"]');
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

  const shortSwitch = await evaluate<{ selected: boolean; firstVisibleFrame: number }>(window, `(async () => {
    const label = ${JSON.stringify(options.shortThreadLabel)};
    const button = [...document.querySelectorAll('button')].find((candidate) => candidate.getAttribute('aria-label') === label);
    if (!(button instanceof HTMLElement)) return { selected: false, firstVisibleFrame: -1 };
    button.click();
    let firstVisibleFrame = -1;
    for (let frame = 0; frame < 30; frame += 1) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const selected = document.querySelector('button[aria-current="page"]')?.getAttribute('aria-label') === label;
      const log = document.querySelector('[role="log"]');
      const viewport = log?.firstElementChild;
      if (selected && log instanceof HTMLElement && viewport instanceof HTMLElement
        && getComputedStyle(log).visibility !== 'hidden' && viewport.clientHeight > 0) {
        firstVisibleFrame = frame;
        break;
      }
    }
    return {
      selected: document.querySelector('button[aria-current="page"]')?.getAttribute('aria-label') === label,
      firstVisibleFrame,
    };
  })()`);
  performance.shortSwitchFirstVisibleFrame = shortSwitch.firstVisibleFrame;
  const shortGeometry = shortSwitch.selected
    ? await waitFor<GeometryProbe>(window, geometrySource, (value) => value.found && value.visible, 10_000)
    : initial;
  functional.switchToShortAtBottom = shortSwitch.selected && Math.abs(shortGeometry.bottomDistance) <= 2;
  const mediaAfterThreadSwitch = await evaluate<{ activeObjectURLs: number }>(window, `globalThis.__maxxMediaLifecycle ?? { activeObjectURLs: -1 }`);
  functional.mediaResourcesReleasedOnThreadSwitch = mediaAfterThreadSwitch.activeObjectURLs === 0;
  const longSwitch = await evaluate<{
    selected: boolean;
    visibleFrames: number;
    firstVisibleFrame: number;
    firstVisibleBottomDistance: number;
    maxVisibleBottomDistance: number;
    maxVisibleScrollHeightDelta: number;
    maxVisibleSharedRowShift: number;
    visibleLayoutChangeFrames: number;
    blankFrames: number;
  }>(window, `(async () => {
    const button = document.querySelector('button[aria-current="page"]');
    const rows = [...document.querySelectorAll('.thread-row-select')];
    const parent = rows.find((candidate) => candidate !== button && candidate.getAttribute('aria-label') !== ${JSON.stringify(options.shortThreadLabel)});
    if (!(parent instanceof HTMLElement)) return {
      selected: false,
      visibleFrames: 0,
      firstVisibleFrame: -1,
      firstVisibleBottomDistance: Infinity,
      maxVisibleBottomDistance: Infinity,
      maxVisibleScrollHeightDelta: Infinity,
      maxVisibleSharedRowShift: Infinity,
      visibleLayoutChangeFrames: -1,
      blankFrames: -1,
    };
    parent.click();
    const targetThreadID = ${JSON.stringify(options.parentThreadID)};
    let previous = null;
    let visibleFrames = 0;
    let firstVisibleFrame = -1;
    let firstVisibleBottomDistance = Infinity;
    let maxVisibleBottomDistance = 0;
    let maxVisibleScrollHeightDelta = 0;
    let maxVisibleSharedRowShift = 0;
    let visibleLayoutChangeFrames = 0;
    let blankFrames = 0;
    for (let frame = 0; frame < 90; frame += 1) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const selected = document.querySelector('button[aria-current="page"]')?.getAttribute('aria-label') !== ${JSON.stringify(options.shortThreadLabel)};
      const visibleLogs = [...document.querySelectorAll('[role="log"]')]
        .filter((candidate) => candidate instanceof HTMLElement
          && getComputedStyle(candidate).visibility !== 'hidden'
          && candidate.firstElementChild instanceof HTMLElement
          && candidate.firstElementChild.clientHeight > 0);
      if (selected && visibleLogs.length === 0) blankFrames += 1;
      const log = document.querySelector('[role="log"][data-chat-timeline-thread="' + targetThreadID + '"]');
      const viewport = log?.firstElementChild;
      const visible = selected && log instanceof HTMLElement && viewport instanceof HTMLElement
        && getComputedStyle(log).visibility !== 'hidden' && viewport.clientHeight > 0;
      if (!visible || !(viewport instanceof HTMLElement)) continue;
      const viewportTop = viewport.getBoundingClientRect().top;
      const viewportBottom = viewport.getBoundingClientRect().bottom;
      const rowGeometry = new Map([...viewport.querySelectorAll('[data-timeline-row="true"]')]
        .filter((candidate) => {
          const rect = candidate.getBoundingClientRect();
          return rect.bottom > viewportTop && rect.top < viewportBottom;
        })
        .map((candidate) => [candidate.getAttribute('data-row-key'), candidate.getBoundingClientRect().top - viewportTop]));
      const bottomDistance = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
      if (firstVisibleFrame < 0) {
        firstVisibleFrame = frame;
        firstVisibleBottomDistance = Math.abs(bottomDistance);
      }
      visibleFrames += 1;
      maxVisibleBottomDistance = Math.max(maxVisibleBottomDistance, Math.abs(bottomDistance));
      if (previous) {
        const scrollHeightDelta = Math.abs(viewport.scrollHeight - previous.scrollHeight);
        let sharedRowShift = 0;
        for (const [key, top] of rowGeometry) {
          const previousTop = previous.rowGeometry.get(key);
          if (previousTop !== undefined) sharedRowShift = Math.max(sharedRowShift, Math.abs(top - previousTop));
        }
        maxVisibleScrollHeightDelta = Math.max(maxVisibleScrollHeightDelta, scrollHeightDelta);
        maxVisibleSharedRowShift = Math.max(maxVisibleSharedRowShift, sharedRowShift);
        if (scrollHeightDelta > 0.5 || sharedRowShift > 0.5) visibleLayoutChangeFrames += 1;
      }
      previous = { scrollHeight: viewport.scrollHeight, rowGeometry };
    }
    return {
      selected: document.querySelector('button[aria-current="page"]')?.getAttribute('aria-label') !== ${JSON.stringify(options.shortThreadLabel)},
      visibleFrames,
      firstVisibleFrame,
      firstVisibleBottomDistance,
      maxVisibleBottomDistance,
      maxVisibleScrollHeightDelta,
      maxVisibleSharedRowShift,
      visibleLayoutChangeFrames,
      blankFrames,
    };
  })()`);
  performance.longSwitchFirstVisibleFrame = longSwitch.firstVisibleFrame;
  performance.longSwitchFirstVisibleBottomDistancePx = longSwitch.firstVisibleBottomDistance;
  performance.longSwitchMaxVisibleBottomDistancePx = longSwitch.maxVisibleBottomDistance;
  performance.longSwitchMaxVisibleScrollHeightDeltaPx = longSwitch.maxVisibleScrollHeightDelta;
  performance.longSwitchMaxVisibleSharedRowShiftPx = longSwitch.maxVisibleSharedRowShift;
  performance.longSwitchVisibleLayoutChangeFrames = longSwitch.visibleLayoutChangeFrames;
  performance.longSwitchBlankFrames = longSwitch.blankFrames;
  functional.switchToLongFirstVisibleFrameStable = longSwitch.selected
    && longSwitch.visibleFrames >= 30
    && longSwitch.blankFrames === 0
    && longSwitch.firstVisibleBottomDistance <= 2
    && longSwitch.maxVisibleBottomDistance <= 2
    && longSwitch.maxVisibleSharedRowShift <= 2
    && longSwitch.visibleLayoutChangeFrames === 0;
  const parentGeometry = longSwitch.selected
    ? await waitFor<GeometryProbe>(window, geometrySource, (value) => value.found && value.visible && value.scrollHeight > value.clientHeight, 30_000)
    : shortGeometry;
  functional.switchBackToTournamentAtBottom = longSwitch.selected && Math.abs(parentGeometry.bottomDistance) <= 2;

  const switchThreadsOnce = async (): Promise<boolean> => {
    const shortSelected = await evaluate<boolean>(window, `(() => {
      const button = [...document.querySelectorAll('button')].find((candidate) => candidate.getAttribute('aria-label') === ${JSON.stringify(options.shortThreadLabel)});
      if (!(button instanceof HTMLElement)) return false;
      button.click();
      return true;
    })()`);
    const shortCycle = shortSelected && await waitFor<GeometryProbe & { selected: boolean }>(window, `(() => ({
      ...${geometrySource},
      selected: document.querySelector('button[aria-current="page"]')?.getAttribute('aria-label') === ${JSON.stringify(options.shortThreadLabel)}
    }))()`, (value) => value.selected && value.found && value.visible, 10_000);
    const parentSelected = await evaluate<boolean>(window, `(() => {
      const current = document.querySelector('button[aria-current="page"]');
      const parent = [...document.querySelectorAll('.thread-row-select')]
        .find((candidate) => candidate !== current && candidate.getAttribute('aria-label') !== ${JSON.stringify(options.shortThreadLabel)});
      if (!(parent instanceof HTMLElement)) return false;
      parent.click();
      return true;
    })()`);
    const parentCycle = parentSelected && await waitFor<GeometryProbe & { selected: boolean }>(window, `(() => ({
      ...${geometrySource},
      selected: document.querySelector('button[aria-current="page"]')?.getAttribute('aria-label') !== ${JSON.stringify(options.shortThreadLabel)}
    }))()`, (value) => value.selected && value.found && value.visible && value.scrollHeight > value.clientHeight, 30_000);
    if (!shortCycle || !parentCycle) return false;
    return Math.abs(shortCycle.bottomDistance) <= 2 && Math.abs(parentCycle.bottomDistance) <= 2;
  };
  let repeatedThreadSwitchesStable = true;
  for (let cycle = 1; cycle < options.stressCycles; cycle += 1) {
    repeatedThreadSwitchesStable &&= await switchThreadsOnce();
  }
  performance.threadSwitchStressCycles = options.stressCycles;
  functional.repeatedThreadSwitchesStable = repeatedThreadSwitchesStable;

  const traversal = await evaluate<{
    totalRows: number;
    visitedRows: number;
    maxMountedRows: number;
    mountedCeiling: number;
    duplicateMountedKeys: boolean;
  }>(window, `(async () => {
    const viewport = document.querySelector('[data-chat-scroll-viewport="true"]');
    const windowElement = viewport?.querySelector('[data-total-rows]');
    if (!(viewport instanceof HTMLElement) || !(windowElement instanceof HTMLElement)) {
      return { totalRows: -1, visitedRows: -1, maxMountedRows: Infinity, mountedCeiling: -1, duplicateMountedKeys: true };
    }
    const totalRows = Number(windowElement.dataset.totalRows ?? -1);
    const mountedCeiling = Number(windowElement.dataset.mountedRowCeiling ?? -1);
    const visited = new Set();
    let maxMountedRows = 0;
    let duplicateMountedKeys = false;
    const sample = () => {
      const mounted = [...windowElement.querySelectorAll('[data-virtual-row="true"]')];
      const keys = mounted.map((row) => row.getAttribute('data-row-key')).filter(Boolean);
      maxMountedRows = Math.max(maxMountedRows, mounted.length);
      duplicateMountedKeys ||= new Set(keys).size !== keys.length;
      keys.forEach((key) => visited.add(key));
    };
    let offset = 0;
    let attempts = 0;
    while (attempts < 500) {
      const maximum = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
      viewport.scrollTop = Math.min(offset, maximum);
      viewport.dispatchEvent(new Event('scroll', { bubbles: true }));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      sample();
      if (viewport.scrollTop >= maximum - 1) break;
      offset = Math.max(viewport.scrollTop + Math.max(1, viewport.clientHeight * 0.45), offset + 1);
      attempts += 1;
    }
    viewport.scrollTop = viewport.scrollHeight;
    viewport.dispatchEvent(new Event('scroll', { bubbles: true }));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    sample();
    return { totalRows, visitedRows: visited.size, maxMountedRows, mountedCeiling, duplicateMountedKeys };
  })()`);
  performance.totalTranscriptRows = traversal.totalRows;
  performance.visitedTranscriptRows = traversal.visitedRows;
  performance.maxMountedTranscriptRows = traversal.maxMountedRows;
  performance.mountedTranscriptRowCeiling = traversal.mountedCeiling;
  functional.transcriptRowsEvictedOffscreen = traversal.totalRows > traversal.maxMountedRows
    && traversal.maxMountedRows <= traversal.mountedCeiling;
  functional.fullTranscriptTraversable = traversal.visitedRows === traversal.totalRows
    && !traversal.duplicateMountedKeys;

  const mediaLifecycle = await evaluate<{
    activeLoads: number;
    peakActiveLoads: number;
    queuedLoads: number;
    activeObjectURLs: number;
    peakObjectURLs: number;
    mountedMedia: number;
  }>(window, `(() => ({
    ...(globalThis.__maxxMediaLifecycle ?? { activeLoads: -1, peakActiveLoads: -1, queuedLoads: -1, activeObjectURLs: -1, peakObjectURLs: -1 }),
    mountedMedia: document.querySelectorAll('[data-media-state]').length,
  }))()`);
  performance.peakConcurrentMediaLoads = mediaLifecycle.peakActiveLoads;
  performance.activeMediaObjectURLs = mediaLifecycle.activeObjectURLs;
  performance.peakMediaObjectURLs = mediaLifecycle.peakObjectURLs;
  performance.mountedMediaElements = mediaLifecycle.mountedMedia;
  functional.mediaLoadingBounded = mediaLifecycle.peakActiveLoads <= 3
    && mediaLifecycle.activeLoads <= 3
    && mediaLifecycle.activeObjectURLs <= mediaLifecycle.mountedMedia
    && mediaLifecycle.queuedLoads === 0;

  const activeScroll = await evaluate<{ maxVisualError: number; exercisedResize: boolean }>(window, `(async () => {
    const viewport = document.querySelector('[data-chat-scroll-viewport="true"]');
    if (!(viewport instanceof HTMLElement)) return { maxVisualError: Infinity, exercisedResize: false };
    viewport.scrollTop = Math.round((viewport.scrollHeight - viewport.clientHeight) * 0.62);
    viewport.dispatchEvent(new Event('scroll', { bubbles: true }));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const viewportTop = viewport.getBoundingClientRect().top;
    const mounted = [...viewport.querySelectorAll('[data-virtual-row="true"]')]
      .filter((candidate) => candidate instanceof HTMLElement);
    const anchor = mounted.find((candidate) => candidate.getBoundingClientRect().bottom > viewportTop + 80);
    const resizeTarget = [...mounted].reverse().find((candidate) => candidate !== anchor
      && candidate.getBoundingClientRect().bottom < viewportTop - 20);
    if (!(anchor instanceof HTMLElement) || !(resizeTarget instanceof HTMLElement)) {
      return { maxVisualError: Infinity, exercisedResize: false };
    }
    const initialAnchorTop = anchor.getBoundingClientRect().top - viewportTop;
    const originalPadding = resizeTarget.style.paddingBottom;
    let commanded = 0;
    let maxVisualError = 0;
    for (let frame = 0; frame < 18; frame += 1) {
      const delta = -4;
      viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: delta, bubbles: true }));
      viewport.scrollTop += delta;
      viewport.dispatchEvent(new Event('scroll', { bubbles: true }));
      commanded += delta;
      if (frame === 4) resizeTarget.style.paddingBottom = '160px';
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const expected = initialAnchorTop - commanded;
      const actual = anchor.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
      maxVisualError = Math.max(maxVisualError, Math.abs(actual - expected));
    }
    resizeTarget.style.paddingBottom = originalPadding;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return { maxVisualError, exercisedResize: true };
  })()`);
  performance.activeScrollMaxVisualErrorPx = activeScroll.maxVisualError;
  functional.activeScrollStable = activeScroll.exercisedResize && activeScroll.maxVisualError <= 2;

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

  const jitter = await evaluate<{ visualDrift: number; scrollTopDrift: number; frameMax: number; startTop: number; endTop: number; startHeight: number; endHeight: number }>(window, `(async () => {
    const viewport = document.querySelector('[role="log"]')?.firstElementChild;
    if (!(viewport instanceof HTMLElement)) return { visualDrift: Infinity, scrollTopDrift: Infinity, frameMax: Infinity, startTop: -1, endTop: -1, startHeight: -1, endHeight: -1 };
    viewport.scrollTop = Math.round((viewport.scrollHeight - viewport.clientHeight) * 0.52);
    viewport.dispatchEvent(new Event('scroll', { bubbles: true }));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const start = viewport.scrollTop;
    const startHeight = viewport.scrollHeight;
    const viewportRect = viewport.getBoundingClientRect();
    const anchor = [...viewport.querySelectorAll('[data-virtual-row="true"]')]
      .find((candidate) => {
        const rect = candidate.getBoundingClientRect();
        return rect.bottom > viewportRect.top && rect.top < viewportRect.bottom;
      });
    if (!(anchor instanceof HTMLElement)) return { visualDrift: Infinity, scrollTopDrift: Infinity, frameMax: Infinity, startTop: start, endTop: start, startHeight, endHeight: startHeight };
    const anchorKey = anchor.dataset.rowKey ?? '';
    const anchorStart = anchor.getBoundingClientRect().top - viewportRect.top;
    let previous = performance.now();
    let frameMax = 0;
    let visualDrift = 0;
    for (let index = 0; index < 20; index += 1) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const now = performance.now();
      frameMax = Math.max(frameMax, now - previous);
      previous = now;
      const currentAnchor = [...viewport.querySelectorAll('[data-virtual-row="true"]')]
        .find((candidate) => candidate instanceof HTMLElement && candidate.dataset.rowKey === anchorKey);
      if (!(currentAnchor instanceof HTMLElement)) {
        visualDrift = Infinity;
        break;
      }
      visualDrift = Math.max(visualDrift, Math.abs(currentAnchor.getBoundingClientRect().top - viewport.getBoundingClientRect().top - anchorStart));
    }
    return { visualDrift, scrollTopDrift: Math.abs(viewport.scrollTop - start), frameMax, startTop: start, endTop: viewport.scrollTop, startHeight, endHeight: viewport.scrollHeight };
  })()`);
  performance.idleVisualDriftPx = jitter.visualDrift;
  performance.idleScrollTopAdjustmentPx = jitter.scrollTopDrift;
  performance.maxSampledFrameMs = jitter.frameMax;
  performance.noUncommandedScrollJitter = jitter.visualDrift <= 1;
  performance.idleScrollStartPx = jitter.startTop;
  performance.idleScrollEndPx = jitter.endTop;
  performance.idleScrollHeightDeltaPx = jitter.endHeight - jitter.startHeight;
  performance.baselineMaxIdleVisualDriftPx = 32;
  if (jitter.visualDrift > 1) knownPerformanceFailures.push(`visible transcript content drifted ${Math.round(jitter.visualDrift)} px while idle (target <=1 px)`);
  if (jitter.visualDrift > 32) baselinePerformanceRegressions.push(`visible transcript drift exceeded the 32 px captured-baseline ceiling (${Math.round(jitter.visualDrift)} px)`);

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

  const unpinnedBefore = await evaluate<{ scrollTop: number; rowKey: string; rowOffset: number }>(window, `(async () => {
    const viewport = document.querySelector('[role="log"]')?.firstElementChild;
    if (!(viewport instanceof HTMLElement)) return { scrollTop: -1, rowKey: '', rowOffset: Infinity };
    viewport.scrollTop = Math.round((viewport.scrollHeight - viewport.clientHeight) * 0.45);
    viewport.dispatchEvent(new Event('scroll', { bubbles: true }));
    for (let index = 0; index < 20; index += 1) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    const viewportTop = viewport.getBoundingClientRect().top;
    const row = [...viewport.querySelectorAll('[data-virtual-row="true"]')].find((candidate) => {
      const rect = candidate.getBoundingClientRect();
      return rect.bottom > viewportTop && rect.top < viewport.getBoundingClientRect().bottom;
    });
    return {
      scrollTop: viewport.scrollTop,
      rowKey: row instanceof HTMLElement ? row.dataset.rowKey ?? '' : '',
      rowOffset: row instanceof HTMLElement ? row.getBoundingClientRect().top - viewportTop : Infinity,
    };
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
  const unpinnedAfter = await evaluate<{ scrollTop: number; rowOffset: number; button: boolean }>(window, `(() => {
    const viewport = document.querySelector('[role="log"]')?.firstElementChild;
    const row = viewport instanceof HTMLElement
      ? [...viewport.querySelectorAll('[data-virtual-row="true"]')].find((candidate) => candidate instanceof HTMLElement && candidate.dataset.rowKey === ${JSON.stringify(unpinnedBefore.rowKey)})
      : null;
    return {
      scrollTop: viewport instanceof HTMLElement ? viewport.scrollTop : -1,
      rowOffset: viewport instanceof HTMLElement && row instanceof HTMLElement
        ? row.getBoundingClientRect().top - viewport.getBoundingClientRect().top
        : Infinity,
      button: Boolean(document.querySelector('button[aria-label="Scroll to bottom"]'))
    };
  })()`);
  performance.unpinnedScrollStartPx = unpinnedBefore.scrollTop;
  performance.unpinnedScrollEndPx = unpinnedAfter.scrollTop;
  performance.unpinnedScrollDeltaPx = Math.abs(unpinnedAfter.scrollTop - unpinnedBefore.scrollTop);
  performance.unpinnedVisualDriftPx = Math.abs(unpinnedAfter.rowOffset - unpinnedBefore.rowOffset);
  functional.streamingDoesNotStealScroll = unpinnedBefore.rowKey.length > 0
    && Math.abs(unpinnedAfter.rowOffset - unpinnedBefore.rowOffset) <= 1
    && unpinnedAfter.button;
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
    globalThis.__maxxPersistencePingProbe = (async () => {
      const latencies = [];
      const deadline = performance.now() + 1000;
      while (performance.now() < deadline) {
        const started = performance.now();
        try {
          await globalThis.maxx.invoke('active_turns', {});
        } catch (error) {
          return { samples: latencies.length, maxLatencyMs: Infinity, error: String(error) };
        }
        latencies.push(performance.now() - started);
        await new Promise((resolve) => setTimeout(resolve, 4));
      }
      return { samples: latencies.length, maxLatencyMs: Math.max(0, ...latencies), error: null };
    })();
    button.click();
    return true;
  })()`);
  const messageProbeSource = `(() => {
        const node = [...document.querySelectorAll('[data-slot="bubble-content"]')].find((candidate) => candidate.textContent?.includes(${JSON.stringify(messageText)}));
        const message = node?.closest('[data-slot="message"]');
        const viewport = document.querySelector('[role="log"]')?.firstElementChild;
        if (!(message instanceof HTMLElement) || !(viewport instanceof HTMLElement)) return { visible: false, topOffset: Infinity, mediaKinds: [], optimistic: false };
        const kinds = [];
        if (message.querySelector('img')) kinds.push('image');
        if (message.querySelector('audio')) kinds.push('audio');
        if (message.querySelector('video')) kinds.push('video');
        if ([...message.querySelectorAll('*')].some((element) => element.textContent?.includes('fixture.txt'))) kinds.push('file');
        return {
          visible: true,
          topOffset: Math.abs(message.getBoundingClientRect().top - viewport.getBoundingClientRect().top),
          mediaKinds: kinds,
          optimistic: message.dataset.optimistic === 'true'
        };
      })()`;
  const messageVisible = submitted
    ? await waitFor<{ visible: boolean; topOffset: number; mediaKinds: string[]; optimistic: boolean }>(window, messageProbeSource, (value) => value.visible, 20_000)
    : { visible: false, topOffset: Number.POSITIVE_INFINITY, mediaKinds: [], optimistic: false };
  if (messageVisible.visible) {
    await evaluate<void>(window, `new Promise((resolve) => requestAnimationFrame(() => resolve()))`);
  }
  const immediateProbe = messageVisible.visible
    ? await evaluate<{ visible: boolean; topOffset: number; mediaKinds: string[]; optimistic: boolean }>(window, messageProbeSource)
    : messageVisible;
  const sendVisibleMs = Date.now() - sendStartedAt;
  const persistedProbe = immediateProbe.visible
    ? await waitFor<{ visible: boolean; topOffset: number; mediaKinds: string[]; optimistic: boolean }>(
      window,
      messageProbeSource,
      (value) => value.visible && !value.optimistic,
      20_000,
    )
    : immediateProbe;
  await sleep(500);
  const messageProbe = persistedProbe.visible
    ? await evaluate<{ visible: boolean; topOffset: number; mediaKinds: string[]; optimistic: boolean }>(window, messageProbeSource)
    : persistedProbe;
  const persistencePing = await evaluate<{ samples: number; maxLatencyMs: number; error: string | null }>(
    window,
    `globalThis.__maxxPersistencePingProbe ?? Promise.resolve({ samples: 0, maxLatencyMs: Infinity, error: 'probe missing' })`,
  );
  performance.sendClickToVisibleMs = sendVisibleMs;
  performance.maxBackendPingDuringPersistenceMs = persistencePing.maxLatencyMs;
  performance.backendPingSamplesDuringPersistence = persistencePing.samples;
  performance.messageTopOffsetPx = immediateProbe.topOffset;
  functional.sentMessageDisplayed = immediateProbe.visible;
  functional.sentMessageImmediate = immediateProbe.visible && sendVisibleMs < 100;
  functional.sentMessageTopAligned = immediateProbe.visible && immediateProbe.topOffset <= 24;
  functional.backendResponsiveDuringPersistence = persistencePing.error === null
    && persistencePing.samples >= 5
    && persistencePing.maxLatencyMs < 250;
  functional.sentMediaClassesRendered = ["image", "audio", "video", "file"].every((kind) => messageProbe.mediaKinds.includes(kind));
  if (!functional.sentMediaClassesRendered) {
    knownCompatibilityFailures.push("sent audio/video attachments are blocked by the current media-src CSP before controls can remain playable");
  }
  performance.sendMessageUnder100Ms = functional.sentMessageImmediate;
  performance.sentMessageTopAligned = functional.sentMessageTopAligned;
  performance.messageTopOffsetAfterShortResponsePx = messageProbe.topOffset;
  functional.sentTurnStaysAnchoredWhileResponseFits = messageProbe.topOffset <= 24;

  const sentTurnOverflowID = "77777777-7777-4777-8777-777777777777";
  await evaluate(window, `(() => {
    const viewport = document.querySelector('[role="log"]')?.firstElementChild;
    globalThis.__maxxStreamingScrollProbe = (async () => {
      if (!(viewport instanceof HTMLElement)) return { maxBacktrack: Infinity, totalBacktrack: Infinity, forwardTravel: 0, samples: 0 };
      let previous = viewport.scrollTop;
      let maxBacktrack = 0;
      let totalBacktrack = 0;
      let forwardTravel = 0;
      let samples = 0;
      const deadline = performance.now() + 1_500;
      while (performance.now() < deadline) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
        const current = viewport.scrollTop;
        const delta = current - previous;
        if (delta < 0) {
          maxBacktrack = Math.max(maxBacktrack, -delta);
          totalBacktrack += -delta;
        } else {
          forwardTravel += delta;
        }
        previous = current;
        samples += 1;
      }
      return { maxBacktrack, totalBacktrack, forwardTravel, samples };
    })();
    return true;
  })()`);
  for (let sequence = 1; sequence <= 40; sequence += 1) {
    options.emitRenderer("runtime://event", {
      projectID: options.projectID,
      threadID: options.parentThreadID,
      event: {
        schemaVersion: 1,
        id: `77777777-7777-4777-8777-${String(sequence).padStart(12, "0")}`,
        providerInstanceID: "00000000-0000-4000-8000-000000000002",
        threadID: options.parentThreadID,
        turnID: sentTurnOverflowID,
        sequence,
        occurredAt: Date.now() / 1_000,
        kind: "assistant.text.delta",
        payload: {
          text: `\n\nANCHOR_OVERFLOW_${sequence}: ${"streamed paragraph content ".repeat(8)}`,
        },
      },
    });
    await sleep(16);
  }
  const sentTurnOverflow = await waitFor<GeometryProbe & { sentinel: boolean }>(window, `(() => {
    const base = ${geometrySource};
    return { ...base, sentinel: document.body.innerText.includes('ANCHOR_OVERFLOW_40') };
  })()`, (value) => value.sentinel && Math.abs(value.bottomDistance) <= 2, 5_000);
  const streamingScroll = await evaluate<{
    maxBacktrack: number;
    totalBacktrack: number;
    forwardTravel: number;
    samples: number;
  }>(window, `globalThis.__maxxStreamingScrollProbe`);
  performance.streamingScrollMaxBacktrackPx = streamingScroll.maxBacktrack;
  performance.streamingScrollTotalBacktrackPx = streamingScroll.totalBacktrack;
  performance.streamingScrollForwardTravelPx = streamingScroll.forwardTravel;
  performance.streamingScrollSamples = streamingScroll.samples;
  functional.sentTurnAutoFollowsOverflowingResponse = sentTurnOverflow.sentinel
    && Math.abs(sentTurnOverflow.bottomDistance) <= 2;
  functional.streamingAutoFollowDoesNotWobble = streamingScroll.samples >= 30
    && streamingScroll.forwardTravel > 100
    && streamingScroll.maxBacktrack <= 0.5
    && streamingScroll.totalBacktrack <= 1;
  options.emitRenderer("turn://finished", {
    projectID: options.projectID,
    threadID: options.parentThreadID,
    turnID: sentTurnOverflowID,
    terminalState: "completed",
  });
  await sleep(100);

  await sleep(300);
  const reloaded = new Promise<void>((resolve) => window.webContents.once("did-finish-load", () => resolve()));
  window.webContents.reload();
  await reloaded;
  await waitFor<GeometryProbe>(window, geometrySource, (value) => value.found && value.visible, 30_000);
  const persistence = await waitFor<{ domCount: number; persistedCount: number; attachmentCount: number }>(window, `(async () => {
    const messageText = ${JSON.stringify(messageText)};
    const domCount = [...document.querySelectorAll('[data-slot="bubble-content"]')]
      .filter((candidate) => candidate.textContent?.includes(messageText)).length;
    const thread = await globalThis.maxx.invoke('thread_snapshot', {
      projectId: ${JSON.stringify(options.projectID)},
      threadId: ${JSON.stringify(options.parentThreadID)}
    });
    const messages = thread?.messages.filter((message) => message.content === messageText) ?? [];
    return { domCount, persistedCount: messages.length, attachmentCount: messages[0]?.attachments?.length ?? 0 };
  })()`, (value) => value.domCount === 1 && value.persistedCount === 1, 15_000);
  functional.sentMessagePersistsWithoutDuplicate = persistence.domCount === 1
    && persistence.persistedCount === 1
    && persistence.attachmentCount === options.attachmentCount;

  if (options.soakMs > 0) {
    const soakStartedAt = Date.now();
    let eventSequence = 0;
    const emitStreamingBurst = () => {
      for (let index = 0; index < 20 && childThreadIDs.length > 0; index += 1) {
        eventSequence += 1;
        const childThreadID = childThreadIDs[eventSequence % childThreadIDs.length];
        options.emitRenderer("runtime://event", {
          projectID: options.projectID,
          threadID: childThreadID,
          event: {
            schemaVersion: 1,
            id: `88888888-8888-4888-8888-${String(eventSequence).padStart(12, "0")}`,
            providerInstanceID: "00000000-0000-4000-8000-000000000003",
            threadID: childThreadID,
            turnID: `88888888-8888-4888-8888-${childThreadID.slice(0, 12)}`,
            sequence: eventSequence,
            occurredAt: Date.now() / 1_000 + index / 10_000,
            kind: "assistant.text.delta",
            payload: { text: "x" },
          },
        });
      }
    };
    options.onSoakStarted();
    emitStreamingBurst();
    const streamingTimer = setInterval(emitStreamingBurst, 10_000);
    let soakResult: { stable: boolean; cycles: number };
    try {
      // Install one long-lived program instead of compiling several injected
      // scripts per cycle. Repeated executeJavaScript calls themselves retain
      // Chromium script metadata and would contaminate renderer memory results.
      soakResult = await evaluate(window, `(async () => {
        const shortLabel = ${JSON.stringify(options.shortThreadLabel)};
        const parentLabel = document.querySelector('button[aria-current="page"]')?.getAttribute('aria-label');
        const deadline = Date.now() + ${String(options.soakMs)};
        let stable = typeof parentLabel === 'string';
        let cycles = 0;
        const sleep = (duration) => new Promise((resolve) => setTimeout(resolve, duration));
        const select = async (label) => {
          const button = [...document.querySelectorAll('button')]
            .find((candidate) => candidate.getAttribute('aria-label') === label);
          if (!(button instanceof HTMLElement)) return null;
          button.click();
          for (let frame = 0; frame < 60; frame += 1) {
            await new Promise((resolve) => requestAnimationFrame(resolve));
            const selected = document.querySelector('button[aria-current="page"]')?.getAttribute('aria-label') === label;
            const log = document.querySelector('[role="log"]');
            const viewport = log?.firstElementChild;
            if (selected && log instanceof HTMLElement && viewport instanceof HTMLElement
              && getComputedStyle(log).visibility !== 'hidden' && viewport.clientHeight > 0) {
              return viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
            }
          }
          return null;
        };
        while (Date.now() < deadline) {
          const shortBottom = await select(shortLabel);
          const parentBottom = await select(parentLabel);
          stable = stable && shortBottom !== null && Math.abs(shortBottom) <= 2
            && parentBottom !== null && Math.abs(parentBottom) <= 2;
          cycles += 1;
          await sleep(Math.min(5_000, Math.max(0, deadline - Date.now())));
        }
        return { stable, cycles };
      })()`);
    } finally {
      clearInterval(streamingTimer);
    }
    repeatedThreadSwitchesStable &&= soakResult.stable;
    performance.soakDurationMs = Date.now() - soakStartedAt;
    performance.soakNavigationCycles = soakResult.cycles;
    performance.threadSwitchStressCycles = options.stressCycles + soakResult.cycles;
    functional.repeatedThreadSwitchesStable = repeatedThreadSwitchesStable;
  }

  const rendererHealth = options.rendererHealthSnapshot();
  performance.rendererFailureEvents = rendererHealth.failures;
  performance.rendererUnresponsiveEvents = rendererHealth.unresponsive;
  performance.rendererPerformanceEntries = rendererHealth.performanceEntries;
  functional.rendererStayedResponsive = rendererHealth.failures === 0 && rendererHealth.unresponsive === 0;
  functional.rendererPerformanceTelemetryRecorded = rendererHealth.performanceEntries > 0;
  functional.rendererDidNotEnterSafeMode = !rendererHealth.safeMode;
  const runtimeRequests = options.rendererRuntimeSnapshot();
  const catalogRequests = runtimeRequests.workspace_catalog ?? { calls: 0, totalBytes: 0, maxBytes: 0 };
  const threadRequests = runtimeRequests.thread_snapshot ?? { calls: 0, totalBytes: 0, maxBytes: 0 };
  const legacyWorkspaceRequests = runtimeRequests.workspace_snapshot?.calls ?? 0;
  performance.workspaceCatalogCalls = catalogRequests.calls;
  performance.workspaceCatalogMaxBytes = catalogRequests.maxBytes;
  performance.threadSnapshotCalls = threadRequests.calls;
  performance.fullWorkspaceSnapshotCalls = legacyWorkspaceRequests;
  functional.startupUsesLightweightCatalog = catalogRequests.calls >= 2
    && catalogRequests.maxBytes > 0
    && catalogRequests.maxBytes < 1_000_000
    && legacyWorkspaceRequests === 0;
  functional.threadsHydrateOnDemand = threadRequests.calls >= 3;

  const functionalFailures = Object.entries(functional)
    .filter(([, passed]) => !passed)
    .map(([name]) => name);
  if (functionalFailures.length > 0) {
    throw new Error(
      `Chat compatibility failures: ${functionalFailures.join(", ")} `
      + `(functional=${JSON.stringify(functional)}, initial=${JSON.stringify(initial)}, parent=${JSON.stringify(parentGeometry)}, `
      + `scrollButton=${JSON.stringify({ shown: scrollButtonShown, clicked: scrollButtonClicked, after: afterScrollButton })}, `
      + `performance=${JSON.stringify(performance)})`,
    );
  }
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
