import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  net,
  Notification,
  protocol,
  session,
  shell,
  systemPreferences,
  Tray,
  webContents,
} from "electron";
import { BrowserManager } from "./browser-manager.js";
import { buildInstanceSettings } from "./build-instance.js";
import { runChatRegressionSmoke } from "./chat-regression-smoke.js";
import { ChromeImporter } from "./chrome-importer.js";
import {
  ComputerUseHost,
  computerUseBinaryPath,
  type ComputerUsePermission,
} from "./computer-use-host.js";
import { createDiagnosticOutput } from "./diagnostic-output.js";
import type {
  BrowserAnnotationSelection,
  BrowserEngineContext,
  BrowserOperation,
  BrowserOperationResult,
  BrowserViewBounds,
  JsonValue,
  NativeContextMenuAction,
  NativeContextMenuRequest,
} from "./contracts.js";
import { RendererRecoveryMonitor } from "./renderer-health.js";
import { SidecarClient } from "./sidecar-client.js";
import { BackgroundQuitCoordinator } from "./background-quit.js";
import { MaxxUpdater } from "./updater.js";
import { OpenProjectFolderQueue } from "./open-project-folders.js";
import {
  isStartupMilestoneName,
  recordStartupLongTask,
  recordStartupMilestone,
  startupLongTasks,
  startupMilestones,
  writeStartupReport,
} from "./startup-performance.js";

const diagnosticStdout = createDiagnosticOutput(process.stdout);
const diagnosticStderr = createDiagnosticOutput(process.stderr);

const sourceDirectory = path.dirname(fileURLToPath(import.meta.url));
const desktopDirectory = path.resolve(sourceDirectory, "..");
const projectDirectory = app.isPackaged ? desktopDirectory : path.resolve(desktopDirectory, "../..");
const development = process.argv.includes("--dev");
const checkoutBuild = process.argv.includes("--checkout-build");
const bundleID = process.argv.find((argument) => argument.startsWith("--bundle-id="))?.slice("--bundle-id=".length)
  || (checkoutBuild ? "com.maxx.preview" : "com.maxx.app");
const developmentLabel = process.env.MAXX_DEV_LABEL?.trim() || "main";
const packagedAppName = app.getName();
const applicationDisplayName = development
  ? `Maxx - ${developmentLabel}`
  : checkoutBuild ? path.basename(process.execPath) : "Maxx";
const developmentRendererURL = configuredDevelopmentRendererURL();
const appSmoke = process.argv.includes("--app-smoke");
const browserSmoke = process.argv.includes("--browser-smoke");
const hermesBrowserSmoke = process.argv.includes("--hermes-browser-smoke");
const rendererRecoverySmoke = process.argv.includes("--renderer-recovery-smoke");
const chatRegressionSmoke = process.argv.includes("--chat-regression-smoke");
const chatRegressionEnforcePerformance = process.argv.includes("--chat-regression-enforce-performance");
const chatRegressionEnforceCompatibility = process.argv.includes("--chat-regression-enforce-compatibility");
const chatRegressionStressCycles = Math.max(1, Math.min(10, Number(
  process.argv.find((argument) => argument.startsWith("--chat-regression-stress-cycles="))
    ?.slice("--chat-regression-stress-cycles=".length) ?? "1",
) || 1));
const chatRegressionSoakMs = Math.max(0, Math.min(30 * 60_000, Number(
  process.argv.find((argument) => argument.startsWith("--chat-regression-soak-ms="))
    ?.slice("--chat-regression-soak-ms=".length) ?? "0",
) || 0));
const chatRegressionProjectID = process.argv.find((argument) => argument.startsWith("--chat-regression-project-id="))
  ?.slice("--chat-regression-project-id=".length) ?? "";
const chatRegressionParentThreadID = process.argv.find((argument) => argument.startsWith("--chat-regression-parent-thread-id="))
  ?.slice("--chat-regression-parent-thread-id=".length) ?? "";
const chatRegressionShortThreadLabel = process.argv.find((argument) => argument.startsWith("--chat-regression-short-thread-label="))
  ?.slice("--chat-regression-short-thread-label=".length) ?? "";
const chatRegressionAttachmentPaths = (() => {
  const encoded = process.argv.find((argument) => argument.startsWith("--chat-regression-attachments="))
    ?.slice("--chat-regression-attachments=".length);
  if (!encoded) return [];
  const value: unknown = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : [];
})();
// Manual, isolated app session used by Computer Use to exercise the real
// terminal UI without touching the user's normal Maxx workspace.
const terminalUiSmoke = process.argv.includes("--terminal-ui-smoke");
const terminalUiProject = process.argv.find((argument) => argument.startsWith("--terminal-ui-project="))
  ?.slice("--terminal-ui-project=".length) || process.cwd();
const performanceBenchmark = process.argv.includes("--performance-benchmark");
const performanceOutput = process.argv.find((argument) => argument.startsWith("--performance-output="))
  ?.slice("--performance-output=".length);
const performanceUserData = process.argv.find((argument) => argument.startsWith("--performance-user-data="))
  ?.slice("--performance-user-data=".length);
const performanceIdleMs = Math.max(0, Math.min(120_000, Number(
  process.argv.find((argument) => argument.startsWith("--performance-idle-ms="))
    ?.slice("--performance-idle-ms=".length) ?? "0",
) || 0));
const smokeMode = appSmoke || browserSmoke || hermesBrowserSmoke || rendererRecoverySmoke || chatRegressionSmoke || terminalUiSmoke || performanceBenchmark;
const smokeUserData = process.argv.find((argument) => argument.startsWith("--browser-smoke-user-data="))?.slice("--browser-smoke-user-data=".length);
const BEST_BUY_BENCHMARK = "https://www.bestbuy.com/site/searchpage.jsp?browsedCategory=pcmcat335400050008&id=pcat17071&qp=brand_facet%3DBrand%7EBambu+Lab%5Estorepickupstores_facet%3DStore+Availability+-+In+Store+Pickup%7E885&st=categoryid%24pcmcat335400050008";
const HERMES_SMOKE_MODEL = "custom:vllm-spark:unsloth/Qwen3.6-35B-A3B-NVFP4";
const SMOKE_ANNOTATION_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function configuredDevelopmentRendererURL(): string {
  const value = process.env.MAXX_RENDERER_URL || "http://localhost:1420";
  const url = new URL(value);
  if (url.protocol !== "http:" || url.hostname !== "localhost" || url.username || url.password) {
    throw new Error(`Invalid Maxx development renderer URL: ${value}`);
  }
  return url.origin;
}

function isDevelopmentRendererURL(value: string): boolean {
  try {
    return new URL(value).origin === developmentRendererURL;
  } catch {
    return false;
  }
}
const buildInstance = buildInstanceSettings(
  app.getPath("appData"),
  packagedAppName,
  projectDirectory,
  development,
  checkoutBuild,
);

if (performanceBenchmark) {
  app.setPath("userData", performanceUserData || path.join(app.getPath("temp"), `maxx-performance-${process.pid}`));
} else if (smokeMode) {
  app.setPath("userData", smokeUserData || path.join(app.getPath("temp"), `maxx-browser-smoke-${process.pid}`));
}
else if (buildInstance.userDataPath) app.setPath("userData", buildInstance.userDataPath);
if (development || checkoutBuild) app.setName(applicationDisplayName);

protocol.registerSchemesAsPrivileged([
  { scheme: "maxx-media", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: false } },
]);

let mainWindow: BrowserWindow | null = null;
let browser: BrowserManager | null = null;
let runtime: SidecarClient | null = null;
let chromeImporter: ChromeImporter | null = null;
let tray: Tray | null = null;
let updater: MaxxUpdater | null = null;
let computerUseHost: ComputerUseHost | null = null;
let quitting = false;
let quitCleanupStarted = false;
let staleDevelopmentRendererRecoveryRequested = false;
const STALE_DEVELOPMENT_RENDERER_EXIT_CODE = 75;
const RENDERER_STABLE_RESET_MS = 60_000;
const rendererRecovery = new RendererRecoveryMonitor();
let rendererSafeMode = false;
let rendererStableTimer: NodeJS.Timeout | null = null;
let rendererLoadStartedAt = 0;
let rendererUnresponsiveAt: number | null = null;
let rendererFailureEvents = 0;
let rendererUnresponsiveEvents = 0;
let rendererPerformanceEntries = 0;
let benchmarkShellResolve: (() => void) | null = null;
const benchmarkShellReady = new Promise<void>((resolve) => { benchmarkShellResolve = resolve; });
const rendererRuntimeRequests = new Map<string, { calls: number; totalBytes: number; maxBytes: number }>();
let rendererContext: { threadID?: string; presentationRevision?: number } = {};
const authorizedMedia = new Set<string>();
const reportedChatRegressionWarnings = new Set<string>();
const openProjectFolders = new OpenProjectFolderQueue();

const backgroundQuit = new BackgroundQuitCoordinator({
  queryHasActiveWork: async () => {
    if (!runtime) return false;
    // A prompt may be admitted while the renderer request is still resolving.
    // Keep the host alive until every in-flight command has settled, then use
    // the backend inventory as the authoritative turn count.
    if (runtime.pendingRequestCount() > 0) return true;
    const active = await runtime.request("active_turns", {}, 5_000);
    return Array.isArray(active) && active.length > 0 || runtime.pendingRequestCount() > 0;
  },
  enterBackground: () => {
    browser?.setVisible(false);
    mainWindow?.hide();
    app.dock?.hide();
  },
  leaveBackground: () => {
    void app.dock?.show();
  },
  quitNow: () => {
    quitting = true;
    app.quit();
  },
});

function showMainWindow(): void {
  backgroundQuit.resume();
  void app.dock?.show();
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

// Keep this list aligned with the renderer and Rust validators.
const supportedAttachmentExtensions = [
  "pdf", "docx", "xlsx", "txt", "md", "markdown", "csv", "json", "zip",
  "png", "jpg", "jpeg", "gif", "webp", "svg", "heic", "heif", "avif",
  "aac", "flac", "m4a", "mp3", "oga", "ogg", "opus", "wav",
  "avi", "m4v", "mkv", "mov", "mp4", "mpeg", "mpg", "webm",
] as const;
const maxAttachmentBytes = 20 * 1024 * 1024;

function isSupportedAttachmentPath(filePath: string): boolean {
  const resolved = path.resolve(filePath);
  const extension = path.extname(resolved).slice(1).toLowerCase();
  if (!supportedAttachmentExtensions.includes(extension as (typeof supportedAttachmentExtensions)[number])) return false;
  try {
    const stats = statSync(resolved);
    return stats.isFile() && stats.size > 0 && stats.size <= maxAttachmentBytes;
  } catch {
    return false;
  }
}

function rendererRuntimeSnapshot(): Record<string, { calls: number; totalBytes: number; maxBytes: number }> {
  return Object.fromEntries(rendererRuntimeRequests);
}
const RUNTIME_METHODS = new Set([
  "save_workspace", "workspace_persistence_status", "workspace_snapshot", "workspace_catalog", "runtime_favorites", "set_runtime_favorite", "thread_snapshot", "thread_reconciliation", "active_turns", "git_status", "git_branches", "git_checkout", "git_create_branch", "git_commit", "git_push",
  "list_automations", "create_automation", "update_automation", "delete_automation", "run_automation",
  "add_project", "remove_project", "add_thread", "add_chat",
  "add_thread_with_runtime", "remove_thread", "update_thread", "update_profiles",
  "mark_thread_read",
  "update_title_generation_runtime", "update_agents", "import_agent_image", "send_prompt",
  "create_side_chat", "start_side_thread", "send_agent_prompt", "steer_prompt", "cancel_turn", "resolve_request", "provider_health", "provider_update_status", "update_provider",
  "terminal_support", "terminal_start", "terminal_status", "terminal_input", "terminal_resize",
  "terminal_read", "terminal_stop", "shell_terminal_start", "shell_terminal_status",
  "shell_terminal_input", "shell_terminal_resize", "shell_terminal_read", "shell_terminal_stop",
  "list_provider_models", "list_provider_commands", "resolve_media_source", "voice_status", "voice_test_stt", "voice_list_models", "voice_list_voices", "update_voice_settings",
  "computer_use_status", "update_computer_use_settings", "update_browser_settings",
  "computer_use_request_permission", "computer_use_test",
  "voice_start", "voice_send_audio", "voice_stop", "voice_interrupt_turn", "voice_tts_start", "voice_tts_read", "voice_tts_cancel", "browser_ui_tabs", "browser_ui_open_tab",
  "browser_ui_select_tab", "browser_ui_close_tab", "browser_ui_reorder_tabs", "browser_ui_navigate", "browser_ui_back",
  "browser_ui_forward", "browser_ui_reload", "browser_ui_artifact",
  "host_status", "host_discovery", "host_listen", "host_unlisten", "host_create_pairing",
  "host_cancel_pairing", "host_connect", "host_disconnect", "host_revoke_peer",
  "list_folder", "create_folder", "home_folder", "upload_media", "read_media", "load_media",
]);

function isInside(candidate: string, root: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function emitRenderer(event: string, payload: JsonValue): void {
  const window = mainWindow;
  if (!window || window.isDestroyed()) return;
  const contents = window.webContents;
  if (contents.isDestroyed() || contents.mainFrame.isDestroyed()) return;
  try {
    contents.send(`maxx:event:${event}`, payload);
  } catch (error) {
    if (!contents.isDestroyed() && !contents.mainFrame.isDestroyed()) throw error;
  }
}

function receiveOpenProjectFolder(folderPath: string): void {
  if (!openProjectFolders.add(folderPath)) return;
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
  emitRenderer("app://open-project-folders", null);
}

if (process.platform === "darwin") {
  app.on("open-file", (event, folderPath) => {
    event.preventDefault();
    receiveOpenProjectFolder(folderPath);
  });
}

function rendererContextKey(): string {
  return rendererContext.threadID || "renderer";
}

function rendererHealthSnapshot(): {
  failures: number;
  unresponsive: number;
  performanceEntries: number;
  safeMode: boolean;
} {
  return {
    failures: rendererFailureEvents,
    unresponsive: rendererUnresponsiveEvents,
    performanceEntries: rendererPerformanceEntries,
    safeMode: rendererSafeMode,
  };
}

function recordRendererPerformance(rawEntries: unknown): void {
  if (!Array.isArray(rawEntries)) return;
  const entries = rawEntries.slice(0, 20).flatMap((rawEntry) => {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) return [];
    const entry = rawEntry as Record<string, unknown>;
    const name = typeof entry.name === "string" && /^maxx\.[a-z0-9.-]{1,80}$/.test(entry.name)
      ? entry.name
      : null;
    const durationMs = typeof entry.durationMs === "number" && Number.isFinite(entry.durationMs)
      ? Math.max(0, Math.min(120_000, entry.durationMs))
      : null;
    if (!name || durationMs === null) return [];
    const threadID = typeof entry.threadID === "string" && entry.threadID.length <= 128
      ? entry.threadID
      : undefined;
    const presentationRevision = typeof entry.presentationRevision === "number"
      && Number.isSafeInteger(entry.presentationRevision)
      && entry.presentationRevision >= 0
      ? entry.presentationRevision
      : undefined;
    if (threadID) rendererContext.threadID = threadID;
    if (presentationRevision !== undefined) rendererContext.presentationRevision = presentationRevision;
    return [{
      name,
      durationMs: Math.round(durationMs * 10) / 10,
      threadID,
      presentationRevision,
      totalRows: typeof entry.totalRows === "number" ? Math.max(0, Math.floor(entry.totalRows)) : undefined,
      mountedRows: typeof entry.mountedRows === "number" ? Math.max(0, Math.floor(entry.mountedRows)) : undefined,
      decodedMedia: typeof entry.decodedMedia === "number" ? Math.max(0, Math.floor(entry.decodedMedia)) : undefined,
    }];
  });
  if (entries.length === 0) return;
  rendererPerformanceEntries += entries.length;
  diagnosticStderr.write(`MAXX_RENDERER_PERFORMANCE ${JSON.stringify({ entries })}\n`);
}

async function loadApplicationRenderer(safeMode: boolean): Promise<void> {
  const window = mainWindow;
  if (!window || window.isDestroyed()) return;
  rendererSafeMode = safeMode;
  rendererLoadStartedAt = Date.now();
  recordStartupMilestone("rendererNavigationStart");
  const query = safeMode ? { "maxx-renderer-safe-mode": "1" } : undefined;
  if (development) {
    const url = new URL(developmentRendererURL);
    if (safeMode) url.searchParams.set("maxx-renderer-safe-mode", "1");
    await window.loadURL(url.toString());
  } else {
    await window.loadFile(path.join(desktopDirectory, "dist", "index.html"), { query });
  }
}

async function initializeUpdater(): Promise<void> {
  updater = new MaxxUpdater(
    (status) => emitRenderer("updater://status", status),
    () => { quitting = true; },
    app.isPackaged && !buildInstance.userDataPath,
    app.getVersion(),
  );
  await updater.initialize();
}

function runtimeExecutable(): string {
  if (app.isPackaged) return path.join(process.resourcesPath, "bin", "maxx-runtime");
  return path.join(desktopDirectory, "src-tauri", "target", "debug", "maxx");
}

function runtimeWorkingDirectory(): string {
  return app.isPackaged ? process.resourcesPath : projectDirectory;
}

function registerMediaProtocol(): void {
  protocol.handle("maxx-media", (request) => {
    const encoded = new URL(request.url).pathname.replace(/^\//, "");
    let filePath = "";
    try { filePath = Buffer.from(encoded, "base64url").toString("utf8"); } catch { return new Response("Bad path", { status: 400 }); }
    const resolved = path.resolve(filePath);
    const localMediaRoots = [path.join(app.getPath("userData"), "agent-images"), path.join(app.getPath("userData"), "chat-attachments")];
    if (!authorizedMedia.has(resolved) && !localMediaRoots.some((root) => isInside(resolved, root))) {
      return new Response("Not authorized", { status: 403 });
    }
    return net.fetch(pathToFileURL(resolved).toString());
  });
}

function installMenu(toggleSidebar?: string | null, toggleBrowser?: string | null): void {
  const send = (id: string): void => emitRenderer("menu://action", { id });
  const template: Electron.MenuItemConstructorOptions[] = [
    { role: "appMenu", submenu: [
      { label: "About Maxx", role: "about" }, { type: "separator" },
      { label: "Check for Updates…", click: () => void updater?.checkForUpdates(true) },
      { type: "separator" },
      { label: "Settings…", accelerator: "CommandOrControl+,", click: () => send("settings") },
      { type: "separator" }, { role: "hide" }, { role: "hideOthers" }, { role: "unhide" },
      { type: "separator" }, { role: "quit" },
    ] },
    { label: "File", submenu: [
      { label: "New Chat", accelerator: "CommandOrControl+N", click: () => send("new_thread") },
      { label: "Search", accelerator: "CommandOrControl+K", click: () => send("search") },
      { type: "separator" }, { role: "close" },
    ] },
    { role: "editMenu" },
    { label: "View", submenu: [
      { label: "Toggle Sidebar", accelerator: toggleSidebar || undefined, click: () => send("toggle_sidebar") },
      { label: "Toggle Browser", accelerator: toggleBrowser || undefined, click: () => send("toggle_browser") },
      { type: "separator" },
      { label: "Zoom In", accelerator: "CommandOrControl+Plus", click: () => send("zoom_in") },
      { label: "Zoom Out", accelerator: "CommandOrControl+-", click: () => send("zoom_out") },
      { label: "Actual Size", accelerator: "CommandOrControl+0", click: () => send("zoom_reset") },
      ...(development ? [
        { type: "separator" as const },
        {
          label: "Toggle Developer Tools",
          accelerator: process.platform === "darwin" ? "Alt+Command+I" : "Ctrl+Shift+I",
          click: () => mainWindow?.webContents.toggleDevTools(),
        },
      ] : []),
      { type: "separator" }, { role: "togglefullscreen" },
    ] },
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function popupNativeContextMenu(request: NativeContextMenuRequest): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const send = (action: NativeContextMenuAction): void => {
    const payload: Record<string, JsonValue> = {
      kind: request.kind,
      action,
    };
    if (request.kind === "agent") {
      payload.agentID = request.agentID;
    } else {
      payload.hostID = request.hostID;
      payload.projectID = request.projectID;
      if (request.kind === "thread") {
        payload.threadID = request.threadID;
        payload.pinned = request.pinned;
      }
    }
    emitRenderer("context-menu://action", payload);
  };
  const template: Electron.MenuItemConstructorOptions[] = request.kind === "thread"
    ? [
        { label: request.pinned ? "Unpin chat" : "Pin chat", icon: nativeMenuIcon("pin"), click: () => send("pin") },
        { label: "Rename chat", icon: nativeMenuIcon("pencil"), click: () => send("rename") },
        { type: "separator" },
        { label: "Delete chat", icon: nativeMenuIcon("trash"), click: () => send("delete") },
      ]
    : request.kind === "project"
      ? [{ label: "Remove project", click: () => send("remove_project") }]
      : [
          { label: "Edit", icon: nativeMenuIcon("pencil"), click: () => send("edit") },
          { label: "Duplicate", icon: nativeMenuIcon("duplicate"), click: () => send("duplicate") },
          { type: "separator" },
          { label: "Delete", icon: nativeMenuIcon("trash"), click: () => send("delete") },
        ];
  const menu = Menu.buildFromTemplate(template);
  const bounds = mainWindow.getContentBounds();
  const x = Number.isFinite(request.x) ? Math.max(0, Math.min(Math.round(request.x), bounds.width)) : 0;
  const y = Number.isFinite(request.y) ? Math.max(0, Math.min(Math.round(request.y), bounds.height)) : 0;
  menu.popup({ window: mainWindow, x, y });
}

/** Small monochrome template images so native menus can follow the system theme. */
function nativeMenuIcon(kind: "pin" | "pencil" | "duplicate" | "trash") {
  const data = {
    pin: "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAQ0lEQVR4nGNgGCrgPzUMoMiQ/2g02QaQZQg2DUQbgkshwTDBpwCv5v9EaCYIKNKMTTHZaeA/JfH/Hwsmy2aSbSfZNgBDDiXbvagTkwAAAABJRU5ErkJggg==",
    pencil: "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAoElEQVR4AdXBsVHCYAAG0AfY0DECG+gKbEH5ZQMcwQlydnYJpVMwgjKBjGBJ9+vdz11sTNLynrsSfGDjj5V5gg5X7PGOq19L04IOF+ywwcnN0rigwzO+ccIWr25W/hd0aPCGNfZo0JsQFEQVFMQMQUFUQUHMEBREFRTETF9oVUFBjHgweMIWZ7Q4oEFvxMKgxUF1wQt6ExYGwSOO+HQ3fgA/6CUhiWN1OAAAAABJRU5ErkJggg==",
    duplicate: "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAjElEQVR4Ac3BQQ2CUAAA0Cf+EB6JgAmgiRWIQAMrSAOvnqhABCLYQN1w++r/bGwe9D0/txEdUVnW4+RDIWpRyqtwkBG869FJDRYEeUe0UjezEXsPQV6FCb1UjcZTsGxCJ9Wh8VT4UuFdjQ6llYJoRIPGbLJCEO1Fg5WCZRUGqdKLrbwNdvKuOOPiL9wB9xkT9Z7uZO0AAAAASUVORK5CYII=",
    trash: "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAvElEQVR4Ac3BsVHCUAAA0JdAYflLyoyQ0k5HcANCZwkTMAIyARnB1g0o09r9bBA6S3MX7wL54c5O3/PnMvMO2Lr1hp2JhVHAIwq84gFnRAQEfKJAhy+9zOiEyu/U2OhlRgEvOGGHxq0SB2zwjk4vN+pQGzRosEbEGtGgRufH0rzSoEKLCsGMXCoiSAVEE7lUdF80kZv3JPVsxkKqxApHrHBEMDjjw5Vc6oICW7So0CLgYmIp1WCPvVTj3/kGGFUmMI7SktIAAAAASUVORK5CYII=",
  } as const;
  const icon = nativeImage.createFromDataURL(`data:image/png;base64,${data[kind]}`);
  if (process.platform === "darwin") icon.setTemplateImage(true);
  return icon;
}

function trayIconPath(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, "assets", "tray.png")
    : path.join(desktopDirectory, "src-tauri", "icons", "tray.png");
}

function installTray(): void {
  const icon = nativeImage.createFromPath(trayIconPath());
  icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip(applicationDisplayName);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Show Maxx", click: showMainWindow },
    { label: "New Chat", click: () => { showMainWindow(); emitRenderer("menu://action", { id: "new_thread" }); } },
    { label: "Settings…", click: () => { showMainWindow(); emitRenderer("menu://action", { id: "settings" }); } },
    { type: "separator" },
    { label: "Quit Maxx", click: () => app.quit() },
  ]));
  tray.on("click", showMainWindow);
}

async function createWindow(): Promise<void> {
  recordStartupMilestone("browserWindowCreation");
  const preload = path.join(sourceDirectory, "preload.cjs");
  mainWindow = new BrowserWindow({
    show: !chatRegressionSmoke,
    width: 1280,
    height: 840,
    minWidth: 900,
    minHeight: 600,
    title: applicationDisplayName,
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 14, y: 15 },
    backgroundColor: "#1c1c1e",
    webPreferences: { preload, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true },
  });
  mainWindow.webContents.on("page-title-updated", (event) => {
    event.preventDefault();
    mainWindow?.setTitle(applicationDisplayName);
  });
  mainWindow.webContents.on("did-start-loading", () => {
    rendererLoadStartedAt = Date.now();
  });
  mainWindow.webContents.on("dom-ready", () => {
    recordStartupMilestone("domReady");
  });
  mainWindow.webContents.on("did-finish-load", () => {
    const contextKey = rendererContextKey();
    diagnosticStderr.write(`MAXX_RENDERER_HEALTH ${JSON.stringify({
      event: "loaded",
      safeMode: rendererSafeMode,
      loadMs: rendererLoadStartedAt > 0 ? Date.now() - rendererLoadStartedAt : undefined,
      ...rendererContext,
    })}\n`);
    if (rendererStableTimer) clearTimeout(rendererStableTimer);
    rendererStableTimer = rendererSafeMode
      ? null
      : setTimeout(() => {
          rendererRecovery.markStable(contextKey);
          rendererStableTimer = null;
        }, RENDERER_STABLE_RESET_MS);
  });
  mainWindow.on("unresponsive", () => {
    rendererUnresponsiveEvents += 1;
    rendererUnresponsiveAt = Date.now();
    diagnosticStderr.write(`MAXX_RENDERER_HEALTH ${JSON.stringify({
      event: "unresponsive",
      safeMode: rendererSafeMode,
      ...rendererContext,
    })}\n`);
  });
  mainWindow.on("responsive", () => {
    diagnosticStderr.write(`MAXX_RENDERER_HEALTH ${JSON.stringify({
      event: "responsive",
      unresponsiveMs: rendererUnresponsiveAt === null ? undefined : Date.now() - rendererUnresponsiveAt,
      safeMode: rendererSafeMode,
      ...rendererContext,
    })}\n`);
    rendererUnresponsiveAt = null;
  });
  const cancelBackgroundQuit = () => {
    backgroundQuit.resume();
    void app.dock?.show();
  };
  mainWindow.on("show", cancelBackgroundQuit);
  mainWindow.on("focus", cancelBackgroundQuit);
  if (appSmoke || chatRegressionSmoke) {
    mainWindow.webContents.on("console-message", (details) => {
      if (details.level === "warning" || details.level === "error") {
        const message = chatRegressionSmoke && details.message.includes("Content Security Policy directive")
          ? "media-src blocked a sent attachment data URL"
          : chatRegressionSmoke && details.message.length > 600
            ? `${details.message.slice(0, 600)}…`
            : details.message;
        if (chatRegressionSmoke && reportedChatRegressionWarnings.has(message)) return;
        if (chatRegressionSmoke) reportedChatRegressionWarnings.add(message);
        diagnosticStderr.write(`${chatRegressionSmoke ? "MAXX_CHAT_REGRESSION_RENDERER" : "MAXX_APP_SMOKE_RENDERER"} ${message}\n`);
      }
    });
  }
  if (development) {
    mainWindow.webContents.on("console-message", (details) => {
      if (
        (details.level !== "warning" && details.level !== "error") ||
        staleDevelopmentRendererRecoveryRequested ||
        !(
          details.message.includes("Failed to fetch dynamically imported module") ||
          details.message.includes("Importing a module script failed") ||
          details.message.includes("Outdated Optimize Dep")
        )
      ) return;
      staleDevelopmentRendererRecoveryRequested = true;
      diagnosticStderr.write(`MAXX_STALE_DEVELOPMENT_RENDERER ${JSON.stringify({ message: details.message })}\n`);
      quitting = true;
      browser?.shutdown();
      runtime?.shutdown();
      const runtimeExit = runtime?.waitForExit() ?? Promise.resolve(true);
      const computerUseExit = computerUseHost?.stop() ?? Promise.resolve();
      void Promise.allSettled([runtimeExit, computerUseExit]).finally(() => {
        runtime?.terminate();
        app.exit(STALE_DEVELOPMENT_RENDERER_EXIT_CODE);
      });
    });
  }
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://") || url.startsWith("http://")) void shell.openExternal(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    const allowed = development ? isDevelopmentRendererURL(url) : url.startsWith("file:");
    if (!allowed) event.preventDefault();
  });
  mainWindow.webContents.on("render-process-gone", (_event, details) => {
    if (quitting || details.reason === "clean-exit") return;
    rendererFailureEvents += 1;
    if (rendererStableTimer) {
      clearTimeout(rendererStableTimer);
      rendererStableTimer = null;
    }
    const decision = rendererRecovery.recordFailure(rendererContextKey());
    diagnosticStderr.write(`MAXX_RENDERER_FAILURE ${JSON.stringify({
      reason: details.reason,
      exitCode: details.exitCode,
      safeMode: rendererSafeMode,
      ...rendererContext,
      ...decision,
    })}\n`);
    browser?.setVisible(false);
    const window = mainWindow;
    if (decision.action === "halt") {
      if (!smokeMode && window && !window.isDestroyed()) {
        void dialog.showMessageBox(window, {
          type: "error",
          message: "Maxx paused renderer recovery",
          detail: "The recovery view also stopped unexpectedly, so Maxx will not reload it in a loop. Your chat data was not changed.",
          buttons: ["Try safe mode again", "Quit Maxx"],
          defaultId: 0,
          cancelId: 1,
        }).then(({ response }) => {
          if (response === 0) void loadApplicationRenderer(true);
          else app.quit();
        });
      }
      return;
    }
    setTimeout(() => {
      if (!window || window !== mainWindow || window.isDestroyed() || window.webContents.isDestroyed()) return;
      void loadApplicationRenderer(decision.action === "safe-mode");
    }, 250);
  });
  mainWindow.on("close", (event) => {
    if (quitting) return;
    event.preventDefault();
    browser?.setVisible(false);
    mainWindow?.hide();
  });
  const persistentBrowserSession = session.fromPartition("persist:maxx-browser", { cache: true });
  chromeImporter = new ChromeImporter(persistentBrowserSession, app.getPath("userData"));
  browser = new BrowserManager({
    window: mainWindow,
    userDataPath: app.getPath("userData"),
    emitRenderer,
    emitHostEvent: (event, payload) => runtime?.event(event, payload),
    chromeImporter,
  });
  const executable = runtimeExecutable();
  if (!existsSync(executable)) throw new Error(`Maxx runtime is missing at ${executable}; build it with cargo build --manifest-path apps/desktop/src-tauri/Cargo.toml`);
  computerUseHost ??= new ComputerUseHost(
    computerUseBinaryPath(desktopDirectory, app.isPackaged),
    bundleID,
    development,
  );
  runtime = new SidecarClient({
    executable,
    cwd: runtimeWorkingDirectory(),
    dataDirectory: app.getPath("userData"),
    environment: buildInstance.listenPort ? { MAXX_LISTEN_PORT: buildInstance.listenPort } : undefined,
    onEvent: (event, payload) => {
      if (event === "notification://automation") {
        const value = payload as { title?: unknown; body?: unknown };
        if (Notification.isSupported()) {
          const notification = new Notification({
            title: typeof value.title === "string" && value.title ? value.title : "Maxx Automation",
            body: typeof value.body === "string" ? value.body : "An automation finished",
          });
          notification.on("click", () => { mainWindow?.show(); mainWindow?.focus(); });
          notification.show();
        }
        emitRenderer(event, payload);
        return;
      }
      if (event === "notification://turn-finished") {
        const value = payload as { title?: unknown; terminalState?: unknown };
        if (!mainWindow?.isFocused() && Notification.isSupported()) {
          new Notification({ title: "Maxx", body: typeof value.title === "string" ? `${value.title} finished` : "Agent turn finished" }).show();
        }
        backgroundQuit.activityChanged();
        return;
      }
      if (event === "turn://finished") backgroundQuit.activityChanged();
      emitRenderer(event, payload);
    },
    onHostRequest: async (method, params) => {
      if (method === "browser.execute") {
        const value = params as unknown as { context: BrowserEngineContext; operation: BrowserOperation };
        return browser!.execute(value.context, value.operation) as unknown as JsonValue;
      }
      if (method === "browser.interrupt") {
        await browser!.interrupt(String((params as { tabId?: unknown }).tabId));
        return null;
      }
      if (method === "computer.status") {
        return computerUseHost!.status(Boolean((params as { enabled?: unknown }).enabled)) as unknown as JsonValue;
      }
      if (method === "computer.start") {
        const value = params as {
          settings?: { enabled?: unknown; existingBrowserProfiles?: unknown };
        };
        return await computerUseHost!.start(
          Boolean(value.settings?.enabled),
          Boolean(value.settings?.existingBrowserProfiles),
        ) as unknown as JsonValue;
      }
      if (method === "computer.request-permission") {
        const value = params as { enabled?: unknown; permission?: unknown };
        if (value.permission !== "accessibility" && value.permission !== "screenRecording") {
          throw new Error("Unknown Computer Use permission");
        }
        return await computerUseHost!.requestPermission(
          value.permission as ComputerUsePermission,
          Boolean(value.enabled),
        ) as unknown as JsonValue;
      }
      if (method === "computer.test") {
        return await computerUseHost!.test(Boolean((params as { enabled?: unknown }).enabled)) as unknown as JsonValue;
      }
      if (method === "computer.stop") {
        await computerUseHost!.stop();
        return null;
      }
      throw Object.assign(new Error(`Unknown host method ${method}`), { code: "host.unknown-method" });
    },
    onLog: (line) => diagnosticStderr.write(`[maxx-runtime] ${line}\n`),
    onReady: () => recordStartupMilestone("rustRuntimeReady"),
  });
  await loadApplicationRenderer(false);
}

async function runRendererRecoverySmoke(): Promise<void> {
  registerMediaProtocol();
  registerIPC();
  await createWindow();
  const project = await runtime!.request("add_project", { folderPath: process.cwd() }, 5_000) as Record<string, JsonValue>;
  await runtime!.request("add_thread", {
    projectId: String(project.id),
    provider: "codex",
    model: "default",
    title: "Renderer recovery fixture",
  }, 5_000);
  const selected = new Promise<void>((resolve) => mainWindow!.webContents.once("did-finish-load", () => resolve()));
  mainWindow!.webContents.reload();
  await selected;
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  const observedSafeModes: boolean[] = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const loaded = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`renderer recovery ${attempt + 1} did not finish loading`)), 10_000);
      mainWindow!.webContents.once("did-finish-load", () => {
        clearTimeout(timeout);
        resolve();
      });
    });
    mainWindow!.webContents.forcefullyCrashRenderer();
    await loaded;
    observedSafeModes.push(await mainWindow!.webContents.executeJavaScript(
      `new URLSearchParams(location.search).get("maxx-renderer-safe-mode") === "1"`,
    ) as boolean);
  }
  let safeModeBanner = false;
  for (let attempt = 0; attempt < 50 && !safeModeBanner; attempt += 1) {
    safeModeBanner = await mainWindow!.webContents.executeJavaScript(
      `Boolean(document.querySelector('[data-renderer-safe-mode="true"]'))`,
    ) as boolean;
    if (!safeModeBanner) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  let unexpectedReload = false;
  mainWindow!.webContents.once("did-finish-load", () => { unexpectedReload = true; });
  mainWindow!.webContents.forcefullyCrashRenderer();
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  if (observedSafeModes.join(",") !== "false,false,true") {
    throw new Error(`unexpected recovery sequence ${observedSafeModes.join(",")}`);
  }
  if (!safeModeBanner) throw new Error("safe-mode renderer did not expose its recoverable transcript banner");
  if (unexpectedReload) throw new Error("safe-mode renderer failure restarted an automatic reload loop");
  diagnosticStdout.write(`MAXX_RENDERER_RECOVERY_SMOKE ${JSON.stringify({
    ok: true,
    observedSafeModes,
    safeModeBanner,
    finalAction: "halt",
    failures: rendererHealthSnapshot().failures,
  })}\n`);
}

async function runAppSmoke(): Promise<void> {
  const smokeStage = (stage: string): void => {
    diagnosticStderr.write(`MAXX_APP_SMOKE_STAGE ${stage}\n`);
  };
  smokeStage("start");
  registerMediaProtocol();
  registerIPC();
  installMenu();
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback) => {
    callback(permission === "clipboard-sanitized-write" && contents === mainWindow?.webContents);
  });
  await createWindow();
  const deadline = Date.now() + 15_000;
  let state: { bridge: boolean; newChat: boolean; projects: boolean } = { bridge: false, newChat: false, projects: false };
  while (Date.now() < deadline) {
    state = await mainWindow!.webContents.executeJavaScript(`({
      bridge: typeof globalThis.maxx?.invoke === "function" && typeof globalThis.maxx?.listen === "function",
      newChat: document.body.innerText.includes("New chat"),
      projects: document.body.innerText.includes("Projects")
    })`) as typeof state;
    if (state.bridge && state.newChat && state.projects) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!state.bridge || !state.newChat || !state.projects) throw new Error(`packaged renderer did not become ready: ${JSON.stringify(state)}`);
  const clipboardProbe = `maxx-app-smoke-${Date.now()}`;
  await mainWindow!.webContents.executeJavaScript(
    `globalThis.maxx.invoke("clipboard_write_text", ${JSON.stringify({ text: clipboardProbe })})`,
  );
  if (clipboard.readText() !== clipboardProbe) throw new Error("packaged clipboard bridge did not write the expected text");
  const emptyChatDeadline = Date.now() + 10_000;
  let emptyChatUI = { heading: "", chooseProject: false, environment: false, branch: false };
  while (Date.now() < emptyChatDeadline) {
    emptyChatUI = await mainWindow!.webContents.executeJavaScript(`(() => ({
      heading: document.querySelector('[data-slot="new-thread-heading"]')?.textContent?.trim() ?? '',
      chooseProject: Boolean(document.querySelector('[aria-label="Choose project"]')),
      environment: Boolean(document.querySelector('[aria-label="Choose where to work"]')),
      branch: Boolean(document.querySelector('[aria-label="Choose branch"]'))
    }))()`) as typeof emptyChatUI;
    if (emptyChatUI.heading && emptyChatUI.chooseProject) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (emptyChatUI.heading !== "What should we work on?" || !emptyChatUI.chooseProject
    || emptyChatUI.environment || emptyChatUI.branch) {
    throw new Error(`empty projectless composer did not render correctly: ${JSON.stringify(emptyChatUI)}`);
  }
  const voicePlayback = await mainWindow!.webContents.executeJavaScript(`(async () => {
    const context = new AudioContext();
    try {
      const buffer = context.createBuffer(1, 160, 16000);
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      source.start();
      source.stop();
      return Boolean(buffer && source);
    } finally {
      await context.close();
    }
  })()`);
  if (voicePlayback !== true) throw new Error("packaged voice playback primitives were unavailable");
  const voiceSettingsUI = await mainWindow!.webContents.executeJavaScript(`(async () => {
    const waitFor = async (probe, timeout = 5000) => {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        const value = probe();
        if (value) return value;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return null;
    };
    const settingsButton = [...document.querySelectorAll('.sidebar-footer button')]
      .find((button) => button.textContent?.includes('Settings'));
    settingsButton?.click();
    const voiceButton = await waitFor(() => [...document.querySelectorAll('[aria-label="Settings sections"] button')]
      .find((button) => button.textContent?.includes('Voice')));
    voiceButton?.click();
    const panel = await waitFor(() => document.querySelector('[aria-label="Voice settings"]'));
    const enableVoice = document.querySelector('[aria-label="Enable voice input"]');
    const settingsRendered = Boolean(
      panel
      && enableVoice
      && !document.querySelector('[aria-label="Voice mode"]')
      && document.querySelector('[aria-label="Text-to-speech voice"]')
      && document.querySelector('[aria-label="Voice turn detection"]')
    );
    if (enableVoice instanceof HTMLElement && enableVoice.getAttribute('aria-checked') !== 'true') enableVoice.click();
    const backButton = [...document.querySelectorAll('button')]
      .find((button) => button.textContent?.trim() === 'Back');
    backButton?.click();
    const composerActions = await waitFor(() => {
      const dictation = document.querySelector('[aria-label="Dictate a message"]');
      const conversation = document.querySelector('[aria-label="Start conversation"]');
      return dictation && conversation ? { dictation: true, conversation: true } : null;
    });
    return settingsRendered && Boolean(composerActions?.dictation && composerActions?.conversation);
  })()`);
  if (voiceSettingsUI !== true) throw new Error("packaged Voice settings controls did not render");
  smokeStage("voice-settings-complete");
  const computerUseStatus = await runtime!.request("computer_use_status", {}, 5_000) as Record<string, JsonValue>;
  smokeStage("computer-status-complete");
  if (computerUseStatus.supported !== true || computerUseStatus.enabled !== false
    || !existsSync(path.join(process.resourcesPath, "bin", "cua-driver"))) {
    throw new Error(`packaged Computer Use runtime was not staged correctly: ${JSON.stringify(computerUseStatus)}`);
  }
  const computerUseSettingsUI = await mainWindow!.webContents.executeJavaScript(`(async () => {
    const waitFor = async (probe, timeout = 5000) => {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        const value = probe();
        if (value) return value;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return null;
    };
    const settingsButton = [...document.querySelectorAll('.sidebar-footer button')]
      .find((button) => button.textContent?.includes('Settings'));
    settingsButton?.click();
    const computerButton = await waitFor(() => [...document.querySelectorAll('[aria-label="Settings sections"] button')]
      .find((button) => button.textContent?.includes('Computer Use')));
    computerButton?.click();
    const master = await waitFor(() => document.querySelector('[aria-label="Enable Computer Use"]'));
    return {
      master: Boolean(master),
      computerButton: Boolean(computerButton),
      tabs: [...document.querySelectorAll('[aria-label="Settings sections"] button')].map((button) => button.textContent?.trim()),
      heading: document.querySelector('main h1')?.textContent?.trim(),
      masterChecked: master?.getAttribute('aria-checked'),
      permissionSetupHidden: !document.querySelector('[aria-label="Computer Use permission setup"]'),
      harnessesHidden: !document.querySelector('[aria-label="Computer Use harness settings"]'),
      capabilitiesHidden: !document.querySelector('[aria-label="Computer Use capabilities"]'),
    };
  })()`) as { master: boolean; computerButton: boolean; tabs: string[]; heading?: string; masterChecked: string | null; permissionSetupHidden: boolean; harnessesHidden: boolean; capabilitiesHidden: boolean };
  if (!computerUseSettingsUI.master || computerUseSettingsUI.masterChecked !== "false"
    || !computerUseSettingsUI.permissionSetupHidden || !computerUseSettingsUI.harnessesHidden
    || !computerUseSettingsUI.capabilitiesHidden) {
    throw new Error(`packaged Computer Use settings controls did not render with smart defaults: ${JSON.stringify(computerUseSettingsUI)}`);
  }
  smokeStage("computer-settings-complete");
  const initial = await runtime!.request("workspace_snapshot", {}, 5_000) as Record<string, JsonValue>;
  if (!Array.isArray(initial.projects) || initial.projects.length !== 0) throw new Error("smoke runtime was not isolated from the user's workspace");
  const automation = await runtime!.request("create_automation", {
    title: "Packaged automation acceptance",
    kind: "notification",
    prompt: "Automation delivery verified",
    schedule: {
      type: "once",
      at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      timezone: "UTC",
    },
    runtime: null,
  }, 5_000) as Record<string, JsonValue>;
  const automationId = String(automation.id ?? "");
  if (!automationId || automation.status !== "active") throw new Error(`automation creation failed: ${JSON.stringify(automation)}`);
  await runtime!.request("run_automation", { id: automationId }, 5_000);
  let automationSmoke: Record<string, JsonValue> | undefined;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const schedules = await runtime!.request("list_automations", {}, 5_000) as Array<Record<string, JsonValue>>;
    automationSmoke = schedules.find((candidate) => candidate.id === automationId);
    const lastRun = automationSmoke?.lastRun as Record<string, JsonValue> | undefined;
    if (lastRun?.status === "completed") break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const automationLastRun = automationSmoke?.lastRun as Record<string, JsonValue> | undefined;
  if (automationLastRun?.status !== "completed" || automationSmoke?.status !== "active") {
    throw new Error(`automation run-now failed: ${JSON.stringify(automationSmoke)}`);
  }
  await runtime!.request("delete_automation", { id: automationId }, 5_000);
  // Exercise Git-backed UI against the caller's checkout. A packaged app's
  // resources directory happens to sit under this repository in local builds,
  // but it lives on a read-only, non-Git volume after mounting a downloaded DMG.
  const project = await runtime!.request("add_project", { folderPath: process.cwd() }, 5_000) as Record<string, JsonValue>;
  const projectId = String(project.id ?? "");
  const thread = await runtime!.request("add_thread", {
    projectId,
    provider: "hermes",
    model: HERMES_SMOKE_MODEL,
    title: "Packaged runtime acceptance",
  }, 5_000) as Record<string, JsonValue>;
  const threadId = String(thread.id ?? "");
  const gitStatus = await runtime!.request("git_status", { projectId }, 15_000) as Record<string, JsonValue> | null;
  if (!gitStatus || typeof gitStatus.repositoryRoot !== "string" || !Array.isArray(gitStatus.files)) {
    throw new Error("packaged runtime did not expose Git status for its repository project");
  }
  const reloaded = new Promise<void>((resolve) => mainWindow!.webContents.once("did-finish-load", () => resolve()));
  mainWindow!.webContents.reload();
  await reloaded;
  const gitDeadline = Date.now() + 15_000;
  let gitUI = {
    rail: false,
    environment: false,
    changes: false,
    action: false,
    trigger: false,
    popup: false,
    dialog: false,
    generatedMessageHint: false,
    includeUnstagedChanges: false,
    dialogActions: false,
    manualRefresh: false,
    counts: "",
  };
  while (Date.now() < gitDeadline) {
    gitUI = await mainWindow!.webContents.executeJavaScript(`(() => {
      const rail = document.querySelector('[data-slot="context-rail"]');
      const environment = rail?.querySelector('[data-slot="git-environment"]');
      const text = environment?.textContent ?? '';
      const action = Array.from(environment?.querySelectorAll('button') ?? [])
        .find((button) => button.textContent?.includes('Commit or push'));
      if (action && !document.querySelector('[data-smoke="git-commit-dialog"]')) action.click();
      const dialog = document.querySelector('[data-smoke="git-commit-dialog"]');
      const dialogText = dialog?.textContent ?? '';
      return {
        rail: Boolean(rail),
        environment: Boolean(environment),
        changes: text.includes('Changes'),
        action: text.includes('Commit or push'),
        trigger: Boolean(document.querySelector('[aria-label="Environment and Git changes"]')),
        popup: Boolean(document.querySelector('.git-environment-popover')),
        dialog: dialog?.getAttribute('role') === 'dialog',
        generatedMessageHint: dialog?.querySelector('textarea')?.getAttribute('placeholder')?.includes('leave blank to generate') === true,
        includeUnstagedChanges: dialogText.includes('Include unstaged changes'),
        dialogActions: dialogText.includes('Commit and push') && dialogText.includes('Push'),
        manualRefresh: Boolean(environment?.querySelector('[aria-label="Refresh Git status"]')),
        counts: environment?.querySelector('[data-slot="git-change-counts"]')?.textContent ?? ''
      };
    })()`) as typeof gitUI;
    if (gitUI.rail && gitUI.environment && gitUI.changes && gitUI.action && !gitUI.trigger && !gitUI.popup
      && gitUI.dialog && gitUI.generatedMessageHint && gitUI.includeUnstagedChanges && gitUI.dialogActions
      && !gitUI.manualRefresh) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!gitUI.rail || !gitUI.environment || !gitUI.changes || !gitUI.action || gitUI.trigger || gitUI.popup
    || !gitUI.dialog || !gitUI.generatedMessageHint || !gitUI.includeUnstagedChanges || !gitUI.dialogActions
    || gitUI.manualRefresh) {
    throw new Error(`packaged Git environment and commit dialog did not render correctly: ${JSON.stringify(gitUI)}`);
  }
  const expectedCounts = `+${String(gitStatus.additions)}-${String(gitStatus.deletions)}`;
  if (gitUI.counts.replaceAll(/\s/g, "") !== expectedCounts) {
    throw new Error(`packaged Git counts diverged from the runtime: ${JSON.stringify({ gitUI, expectedCounts })}`);
  }
  await mainWindow!.webContents.executeJavaScript(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  const browserTabId = await runtime!.request("browser_ui_open_tab", { threadId, url: null }, 5_000) as string;
  // Human input interrupts the native engine through a sidecar host request.
  // A subsequent command proves that the sidecar input reader remains free to
  // receive that host response instead of deadlocking behind the event.
  runtime!.event("browser.human_input", { tabId: browserTabId });
  await runtime!.request("workspace_snapshot", {}, 5_000);
  const smokeAnnotationPreview = nativeImage.createFromDataURL(`data:image/png;base64,${SMOKE_ANNOTATION_PNG}`);
  if (smokeAnnotationPreview.isEmpty()) throw new Error("packaged annotation fixture PNG did not decode");
  const smokeAnnotationPreviewDataUrl = smokeAnnotationPreview.resize({ width: 96, height: 64, quality: "good" }).toDataURL();
  const promptAdmission = await runtime!.request("send_prompt", {
    projectId,
    threadId,
    // Exercise the runtime's ownership guard through the packaged bridge: a
    // stale host selection must not forward a project that exists locally.
    hostId: "stale-remote-host",
    prompt: "Packaged runtime acceptance",
    attachmentPaths: [],
    attachmentIds: [],
    annotations: [{
      id: randomUUID(),
      tabId: randomUUID(),
      url: "https://example.com/",
      selector: "html > body > h1",
      tagName: "h1",
      role: "heading",
      name: "Example Domain",
      text: "Example Domain",
      instruction: "Make this heading orange",
      // Keep the packaged acceptance fixture visually decodable. Malformed
      // bytes labeled as PNG mask real preview regressions behind a broken icon.
      previewDataUrl: smokeAnnotationPreviewDataUrl,
      rect: { x: 10, y: 20, width: 100, height: 30 },
      createdAt: Date.now(),
    }],
  }, 5_000) as Record<string, JsonValue>;
  const turnId = String(promptAdmission.turnID ?? "");
  const persisted = await runtime!.request("workspace_snapshot", {}, 5_000) as Record<string, JsonValue>;
  const persistedProject = (persisted.projects as Array<Record<string, JsonValue>>).find((value) => value.id === projectId);
  const persistedThread = (persistedProject?.threads as Array<Record<string, JsonValue>> | undefined)?.find((value) => value.id === threadId);
  if (persistedThread?.provider !== "hermes" || persistedThread.model !== HERMES_SMOKE_MODEL) {
    throw new Error(`packaged runtime acceptance did not use local Qwen: ${JSON.stringify({ provider: persistedThread?.provider, model: persistedThread?.model })}`);
  }
  const messages = persistedThread?.messages as Array<Record<string, JsonValue>> | undefined;
  const annotationPersisted = messages?.some((message) => Array.isArray(message.annotations) && message.annotations.length === 1) === true;
  if (!turnId || !annotationPersisted) throw new Error("packaged runtime did not acknowledge and persist the annotated prompt");
  await runtime!.request("cancel_turn", { turnId }, 5_000);
  // A terminal PTY can make Electron's macOS stdin pipe briefly report EAGAIN.
  // Keep the packaged runtime alive across an idle boundary so verification
  // catches regressions in the real sidecar transport, not only request bursts.
  await new Promise((resolve) => setTimeout(resolve, 500));
  await runtime!.request("workspace_snapshot", {}, 5_000);
  const projectless = await runtime!.request("add_chat", {
    provider: "codex",
    model: "default",
    title: "Projectless smoke chat",
    effort: null,
    speed: null,
  }, 5_000) as Record<string, JsonValue>;
  const projectlessThreadId = String(projectless.id ?? "");
  const projectlessReload = new Promise<void>((resolve) => mainWindow!.webContents.once("did-finish-load", () => resolve()));
  mainWindow!.webContents.reload();
  await projectlessReload;
  const projectlessDeadline = Date.now() + 10_000;
  let projectlessUI = { chats: false, row: false, collapsed: false, pinned: false, renamed: false, deleted: false };
  while (Date.now() < projectlessDeadline) {
    projectlessUI = await mainWindow!.webContents.executeJavaScript(`(() => ({
      chats: Array.from(document.querySelectorAll('.repositories-disclosure')).some((button) => button.textContent?.trim() === 'Chats'),
      row: Boolean(document.querySelector('[aria-label="Projectless smoke chat"]')),
      collapsed: false,
      pinned: false,
      renamed: false,
      deleted: false
    }))()`) as typeof projectlessUI;
    if (projectlessUI.chats && projectlessUI.row) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!projectlessUI.chats || !projectlessUI.row) {
    throw new Error(`projectless Chats section did not render: ${JSON.stringify(projectlessUI)}`);
  }
  await mainWindow!.webContents.executeJavaScript(`Array.from(document.querySelectorAll('.repositories-disclosure'))
    .find((button) => button.textContent?.trim() === 'Chats')?.click()`);
  const collapseDeadline = Date.now() + 5_000;
  while (Date.now() < collapseDeadline) {
    projectlessUI.collapsed = await mainWindow!.webContents.executeJavaScript(`(() => {
      const disclosure = Array.from(document.querySelectorAll('.repositories-disclosure'))
        .find((button) => button.textContent?.trim() === 'Chats');
      return disclosure?.getAttribute('aria-expanded') === 'false'
        && document.querySelector('#sidebar-chats')?.getAttribute('aria-hidden') === 'true';
    })()`);
    if (projectlessUI.collapsed) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await mainWindow!.webContents.executeJavaScript(`Array.from(document.querySelectorAll('.repositories-disclosure'))
    .find((button) => button.textContent?.trim() === 'Chats')?.click()`);
  const expandDeadline = Date.now() + 5_000;
  while (Date.now() < expandDeadline) {
    const expanded = await mainWindow!.webContents.executeJavaScript(`(() => {
      const disclosure = Array.from(document.querySelectorAll('.repositories-disclosure'))
        .find((button) => button.textContent?.trim() === 'Chats');
      return disclosure?.getAttribute('aria-expanded') === 'true'
        && document.querySelector('#sidebar-chats')?.getAttribute('aria-hidden') === 'false';
    })()`);
    if (expanded) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await mainWindow!.webContents.executeJavaScript(
    `document.querySelector('[aria-label="Pin Projectless smoke chat"]')?.click()`,
  );
  const pinDeadline = Date.now() + 5_000;
  while (Date.now() < pinDeadline) {
    projectlessUI.pinned = await mainWindow!.webContents.executeJavaScript(
      `Boolean(document.querySelector('[aria-label="Unpin Projectless smoke chat"]'))`,
    );
    if (projectlessUI.pinned) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await mainWindow!.webContents.executeJavaScript(`(() => {
    const row = document.querySelector('[aria-label="Projectless smoke chat"]');
    row?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  })()`);
  const renameSubmitted = await mainWindow!.webContents.executeJavaScript(`(async () => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const input = document.querySelector('[aria-label="Chat name"]');
      if (input instanceof HTMLInputElement) {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(input, 'Renamed projectless smoke chat');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.closest('form')?.requestSubmit();
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return false;
  })()`);
  if (!renameSubmitted) throw new Error("projectless rename dialog did not load");
  const renameDeadline = Date.now() + 5_000;
  while (Date.now() < renameDeadline) {
    projectlessUI.renamed = await mainWindow!.webContents.executeJavaScript(
      `Boolean(document.querySelector('[aria-label="Renamed projectless smoke chat"]'))`,
    );
    if (projectlessUI.renamed) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await mainWindow!.webContents.executeJavaScript(
    `document.querySelector('[aria-label="Delete Renamed projectless smoke chat"]')?.click()`,
  );
  const deleteDeadline = Date.now() + 5_000;
  while (Date.now() < deleteDeadline) {
    const afterDelete = await runtime!.request("workspace_snapshot", {}, 5_000) as Record<string, JsonValue>;
    const chats = (afterDelete.projects as Array<Record<string, JsonValue>>)
      .find((value) => value.id === "00000000-0000-0000-0000-000000000001");
    const threads = chats?.threads as Array<Record<string, JsonValue>> | undefined;
    projectlessUI.deleted = !threads?.some((value) => value.id === projectlessThreadId);
    if (projectlessUI.deleted) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!projectlessUI.collapsed || !projectlessUI.pinned || !projectlessUI.renamed || !projectlessUI.deleted) {
    throw new Error(`projectless chat behaviors failed: ${JSON.stringify(projectlessUI)}`);
  }
  smokeStage("complete");
  diagnosticStdout.write(`MAXX_APP_SMOKE ${JSON.stringify({ ok: true, ...state, voicePlayback, voiceSettingsUI, computerUseSettingsUI: true, computerUseRuntime: true, runtimeAck: true, runtimeProvider: "hermes", runtimeModel: HERMES_SMOKE_MODEL, annotationPersisted, isolatedWorkspace: true, automation: true, emptyChatUI, gitUI, projectlessUI })}\n`);
}

async function runBrowserSmoke(): Promise<void> {
  let stage = "fixture server";
  const markStage = (next: string): void => {
    stage = next;
    diagnosticStderr.write(`MAXX_BROWSER_SMOKE_STAGE ${stage}\n`);
  };
  const fixture = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    response.end(`<!doctype html><title>Maxx Browser Acceptance</title><main><h1>Maxx Browser Test</h1><form onsubmit="event.preventDefault();document.querySelector('#status').textContent='Selected: '+document.querySelector('#store').value"><label>Store <input id="store" aria-label="Store"></label><button id="select-store" type="submit">Select store</button></form><fieldset><legend>Theme</legend><label><input id="theme-light" type="radio" name="theme" value="light" checked>Light</label><label><input id="theme-dark" type="radio" name="theme" value="dark">Dark</label></fieldset><p id="status">Waiting for selection</p></main><script>console.debug('fixture debug');console.info('fixture info')</script>`);
  });
  await new Promise<void>((resolve, reject) => {
    fixture.once("error", reject);
    fixture.listen(0, "127.0.0.1", () => resolve());
  });
  const address = fixture.address();
  if (!address || typeof address === "string") throw new Error("Browser fixture did not bind to TCP");
  const fixtureURL = `http://127.0.0.1:${address.port}/`;
  const window = new BrowserWindow({ show: false, width: 1200, height: 800, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  window.showInactive();
  const errors: JsonValue[] = [];
  const annotationEvents: JsonValue[] = [];
  const importer = new ChromeImporter(session.fromPartition("persist:maxx-browser", { cache: true }), app.getPath("userData"));
  const manager = new BrowserManager({
    window,
    userDataPath: app.getPath("userData"),
    emitRenderer: (event, payload) => {
      if (event === "browser://error") errors.push(payload);
      if (event === "browser://annotation") annotationEvents.push(payload);
    },
    emitHostEvent: () => undefined,
    chromeImporter: importer,
  });
  const tabId = randomUUID();
  const context: BrowserEngineContext = { sessionId: randomUUID(), actionId: randomUUID(), tabId, controlEpoch: 0, fileRoots: [projectDirectory] };
  const run = (operation: BrowserOperation) => manager.execute({ ...context, actionId: randomUUID() }, operation);
  const inspectScreenshot = (result: BrowserOperationResult): { width: number; height: number; varied: boolean } => {
    const encoded = result.artifacts[0]?.dataBase64;
    if (!encoded) return { width: 0, height: 0, varied: false };
    const image = nativeImage.createFromBuffer(Buffer.from(encoded, "base64"));
    if (image.isEmpty()) return { width: 0, height: 0, varied: false };
    const { width, height } = image.getSize();
    const bitmap = image.toBitmap();
    let varied = false;
    for (let index = 4; index < bitmap.length; index += 4) {
      if (
        bitmap[index] !== bitmap[0] ||
        bitmap[index + 1] !== bitmap[1] ||
        bitmap[index + 2] !== bitmap[2] ||
        bitmap[index + 3] !== bitmap[3]
      ) {
        varied = true;
        break;
      }
    }
    return { width, height, varied };
  };
  const observed: Array<{ url: string; title: string; textLength: number }> = [];
  const observe = async (url: string): Promise<Record<string, JsonValue>> => {
    await run({ operation: "navigate", tabId, url });
    await run({ operation: "wait", tabId, condition: "document.readyState !== 'loading'", timeoutMs: 15_000 });
    const snapshot = await run({ operation: "snapshot", tabId, includeScreenshot: false });
    const value = snapshot.value as Record<string, JsonValue>;
    observed.push({ url: String(value.url ?? ""), title: String(value.title ?? ""), textLength: String(value.visibleText ?? "").length });
    return value;
  };
  try {
    markStage("open tab");
    await run({ operation: "open_tab", url: null });
    await run({ operation: "navigate", tabId, url: fixtureURL });
    markStage("first-open viewport readiness");
    manager.setBounds({ x: 0, y: 0, width: 1200, height: 800 });
    manager.setVisible(true);
    const firstObserved = await run({ operation: "snapshot", tabId, includeScreenshot: true });
    const firstValue = firstObserved.value as Record<string, JsonValue>;
    const firstViewport = firstValue.viewport as Record<string, JsonValue> | undefined;
    const firstOpenScreenshotBytes = firstObserved.artifacts[0]?.byteLength ?? 0;
    const firstConsoleErrors = Array.isArray(firstValue.consoleErrors) ? firstValue.consoleErrors : [];
    if (
      Number(firstViewport?.width ?? 0) <= 0 ||
      Number(firstViewport?.height ?? 0) <= 0 ||
      String(firstValue.visibleText ?? "").length === 0 ||
      firstOpenScreenshotBytes <= 0 ||
      firstConsoleErrors.length > 0
    ) throw new Error(`first snapshot was invalid: ${JSON.stringify({ firstViewport, firstOpenScreenshotBytes, firstConsoleErrors })}`);
    markStage("rapid tab close");
    const transientTabId = randomUUID();
    const transientOpen = manager.execute(
      { ...context, tabId: transientTabId, actionId: randomUUID() },
      { operation: "open_tab", url: null },
    );
    manager.closeTab(transientTabId);
    await transientOpen;
    await new Promise((resolve) => setTimeout(resolve, 25));
    const rapidCloseErrors = errors.filter((error) => (
      error && typeof error === "object" && !Array.isArray(error) && error.code === "browser.cdp-attach"
    ));
    if (rapidCloseErrors.length > 0) throw new Error(`closing a new tab surfaced a CDP setup error: ${JSON.stringify(rapidCloseErrors)}`);
    markStage("fixture snapshot");
    const interactive = firstValue;
    observed.push({ url: String(interactive.url ?? ""), title: String(interactive.title ?? ""), textLength: String(interactive.visibleText ?? "").length });
    const elements = Array.isArray(interactive.elements) ? interactive.elements as Array<Record<string, JsonValue>> : [];
    const input = elements.find((element) => element.role === "textbox");
    const button = elements.find((element) => element.role === "button" && element.name === "Select store");
    const lightRadio = elements.find((element) => element.role === "radio" && element.name === "Light");
    if (typeof input?.reference !== "string" || typeof button?.reference !== "string" || typeof lightRadio?.reference !== "string") throw new Error("Semantic snapshot omitted the fixture controls");
    markStage("fixture fill");
    await run({ operation: "fill", tabId, reference: input.reference, value: "Spring Hill" });
    markStage("fixture enter submission");
    await run({ operation: "press", tabId, key: "Enter" });
    let status = await run({ operation: "evaluate", tabId, expression: "document.querySelector('#status')?.textContent ?? ''" });
    if (status.value !== "Selected: Spring Hill") throw new Error("Enter did not submit the focused form");
    await run({ operation: "fill", tabId, reference: input.reference, value: "Trusted Click" });
    markStage("fixture trusted click");
    await run({ operation: "click", tabId, reference: button.reference });
    status = await run({ operation: "evaluate", tabId, expression: "({status:document.querySelector('#status')?.textContent ?? '',active:document.activeElement?.id ?? ''})" });
    const clickResult = status.value as Record<string, JsonValue>;
    if (clickResult.status !== "Selected: Trusted Click" || clickResult.active !== "select-store") throw new Error(`Trusted click did not focus and activate the button: ${JSON.stringify(status.value)}`);
    markStage("fixture radio keyboard navigation");
    await run({ operation: "click", tabId, reference: lightRadio.reference });
    await run({ operation: "press", tabId, key: "ArrowRight" });
    const radio = await run({ operation: "evaluate", tabId, expression: "({checked:document.querySelector('input[name=theme]:checked')?.value,active:document.activeElement?.id})" });
    const radioResult = radio.value as Record<string, JsonValue>;
    if (radioResult.checked !== "dark" || radioResult.active !== "theme-dark") throw new Error(`ArrowRight did not move native radio selection: ${JSON.stringify(radio.value)}`);
    markStage("annotation selection");
    await manager.setAnnotationMode(tabId, true);
    await run({ operation: "click", tabId, reference: button.reference });
    for (const key of "update") await run({ operation: "press", tabId, key });
    await run({ operation: "press", tabId, key: "Enter" });
    for (let attempt = 0; attempt < 40 && annotationEvents.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const picked = annotationEvents.at(-1) as Record<string, JsonValue> | undefined;
    if (
      picked?.selected !== true ||
      picked.instruction !== "update" ||
      typeof picked.selector !== "string" ||
      typeof picked.previewDataUrl !== "string" ||
      !picked.previewDataUrl.startsWith("data:image/png;base64,")
    ) {
      throw new Error("Annotation mode did not emit the described element");
    }
    const selectedReference = await run({
      operation: "evaluate",
      tabId,
      expression: `(() => { const selected=document.querySelector(${JSON.stringify(picked.selector)}); const clicked=globalThis.__maxxBrowser?.refToElement.get(${JSON.stringify(button.reference)}); return selected === clicked; })()`,
    });
    if (selectedReference.value !== true) throw new Error("Annotation mode selected the wrong element");
    await manager.setAnnotationSelections(tabId, [
      { selector: picked.selector, index: 1, instruction: "update" },
      { selector: "#status", index: 2, instruction: "verify status" },
    ]);
    // Test-only inspection follows the overlay into its isolated world.
    const annotationContents = webContents.getAllWebContents().find((contents) => contents.getURL() === fixtureURL);
    if (!annotationContents) throw new Error("Annotation fixture contents disappeared");
    const inspectAnnotation = async (expression: string): Promise<unknown> => {
      const tree = await annotationContents.debugger.sendCommand("Page.getFrameTree") as { frameTree: { frame: { id: string } } };
      const world = await annotationContents.debugger.sendCommand("Page.createIsolatedWorld", {
        frameId: tree.frameTree.frame.id, worldName: "maxx-annotation",
      }) as { executionContextId: number };
      const result = await annotationContents.debugger.sendCommand("Runtime.evaluate", {
        expression, contextId: world.executionContextId, returnByValue: true,
      }) as { result: { value?: unknown }; exceptionDetails?: unknown };
      if (result.exceptionDetails) throw new Error("Annotation fixture inspection failed");
      return result.result.value;
    };
    const hoveredInstruction = await inspectAnnotation(`(() => { const element=document.querySelector(${JSON.stringify(picked.selector)}); if(!element)return "missing"; const rect=element.getBoundingClientRect(); dispatchEvent(new MouseEvent("mousemove",{clientX:rect.left+rect.width/2,clientY:rect.top+rect.height/2,bubbles:true})); return globalThis.__maxxAnnotation?.hoveredInstruction ?? ""; })()`);
    if (hoveredInstruction !== "update") throw new Error("Annotation marker hover did not reveal its instruction");
    const selectedBeforeReload = await inspectAnnotation("globalThis.__maxxAnnotation?.selectionList?.length ?? 0");
    if (selectedBeforeReload !== 2) throw new Error("Annotation overlay did not receive the composer selections");
    markStage("annotation reload persistence");
    await run({ operation: "reload", tabId });
    const annotationDeadline = Date.now() + 15_000;
    while (await inspectAnnotation("globalThis.__maxxAnnotation?.selectionList?.length ?? 0") !== 2) {
      if (Date.now() >= annotationDeadline) throw new Error("Annotation overlay selections were lost on reload");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const selectedAfterReload = await inspectAnnotation("globalThis.__maxxAnnotation?.selectionList?.length ?? 0");
    await manager.setAnnotationMode(tabId, false);
    markStage("parallel hidden-tab browser work");
    const secondTabId = randomUUID();
    const secondContext: BrowserEngineContext = { ...context, sessionId: randomUUID(), tabId: secondTabId, actionId: randomUUID() };
    const runSecond = (operation: BrowserOperation) => manager.execute({ ...secondContext, actionId: randomUUID() }, operation);
    await runSecond({ operation: "open_tab", url: fixtureURL });
    await runSecond({ operation: "wait", tabId: secondTabId, condition: "document.readyState !== 'loading'", timeoutMs: 15_000 });
    const [hiddenFirst, visibleSecond] = await Promise.all([
      run({ operation: "snapshot", tabId, includeScreenshot: true }),
      runSecond({ operation: "snapshot", tabId: secondTabId, includeScreenshot: true }),
    ]);
    const hiddenFirstValue = hiddenFirst.value as Record<string, JsonValue>;
    const visibleSecondValue = visibleSecond.value as Record<string, JsonValue>;
    const hiddenElements = Array.isArray(hiddenFirstValue.elements) ? hiddenFirstValue.elements as Array<Record<string, JsonValue>> : [];
    const hiddenInput = hiddenElements.find((element) => element.role === "textbox");
    if (typeof hiddenInput?.reference !== "string") throw new Error("Hidden-tab snapshot omitted the textbox");
    await run({ operation: "fill", tabId, reference: hiddenInput.reference, value: "Hidden Bob" });
    await run({ operation: "press", tabId, key: "Enter" });
    const hiddenStatus = await run({ operation: "evaluate", tabId, expression: "document.querySelector('#status')?.textContent ?? ''" });
    const hiddenFirstScreenshotBytes = hiddenFirst.artifacts[0]?.byteLength ?? 0;
    const visibleSecondScreenshotBytes = visibleSecond.artifacts[0]?.byteLength ?? 0;
    if (
      !String(hiddenFirstValue.visibleText ?? "").includes("Maxx Browser Test") ||
      !String(visibleSecondValue.visibleText ?? "").includes("Maxx Browser Test") ||
      hiddenFirstScreenshotBytes <= 0 ||
      visibleSecondScreenshotBytes <= 0 ||
      hiddenStatus.value !== "Selected: Hidden Bob"
    ) {
      throw new Error(`Parallel hidden-tab work failed: ${JSON.stringify({ hiddenFirstScreenshotBytes, visibleSecondScreenshotBytes, hiddenStatus: hiddenStatus.value })}`);
    }
    manager.closeTab(secondTabId);
    const parallelHiddenTabs = { hiddenFirstScreenshotBytes, visibleSecondScreenshotBytes, hiddenInteraction: hiddenStatus.value };
    markStage("parallel screenshots with Browser UI hidden");
    manager.setVisible(false);
    manager.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    const hiddenSurfaceTabIds = [randomUUID(), randomUUID(), randomUUID()];
    const hiddenSurfaceRuns = hiddenSurfaceTabIds.map((hiddenTabId) => {
      const hiddenContext: BrowserEngineContext = {
        ...context,
        sessionId: randomUUID(),
        tabId: hiddenTabId,
        actionId: randomUUID(),
      };
      return (operation: BrowserOperation) => manager.execute(
        { ...hiddenContext, actionId: randomUUID() },
        operation,
      );
    });
    await Promise.all(hiddenSurfaceRuns.map((runHidden, index) => runHidden({
      operation: "open_tab",
      url: `${fixtureURL}?agent=${index + 1}`,
    })));
    await Promise.all(hiddenSurfaceRuns.map((runHidden, index) => runHidden({
      operation: "wait",
      tabId: hiddenSurfaceTabIds[index],
      condition: "document.readyState !== 'loading'",
      timeoutMs: 15_000,
    })));
    const hiddenSurfaceSnapshots = await Promise.all(hiddenSurfaceRuns.map((runHidden, index) => runHidden({
      operation: "snapshot",
      tabId: hiddenSurfaceTabIds[index],
      includeScreenshot: true,
    })));
    const hiddenSurfaceScreenshotBytes = hiddenSurfaceSnapshots.map((snapshot) => snapshot.artifacts[0]?.byteLength ?? 0);
    const hiddenSurfaceVisuals = hiddenSurfaceSnapshots.map(inspectScreenshot);
    if (
      hiddenSurfaceScreenshotBytes.some((byteLength) => byteLength <= 0) ||
      hiddenSurfaceVisuals.some((visual) => visual.width < 100 || visual.height < 100 || !visual.varied) ||
      hiddenSurfaceSnapshots.some((snapshot) => !String((snapshot.value as Record<string, JsonValue>).visibleText ?? "").includes("Maxx Browser Test"))
    ) {
      throw new Error(`Hidden Browser UI screenshots failed: ${JSON.stringify({ hiddenSurfaceScreenshotBytes, hiddenSurfaceVisuals })}`);
    }
    for (const hiddenTabId of hiddenSurfaceTabIds) manager.closeTab(hiddenTabId);
    manager.setBounds({ x: 0, y: 0, width: 1200, height: 800 });
    manager.setVisible(true);
    const hiddenBrowserSurface = { screenshotBytes: hiddenSurfaceScreenshotBytes, visuals: hiddenSurfaceVisuals };
    markStage("Google");
    await observe("https://www.google.com/");
    markStage("Facebook");
    await observe("https://www.facebook.com/");
    markStage("Best Buy");
    const bestBuy = await observe(BEST_BUY_BENCHMARK);
    if (String(bestBuy.url ?? "").length === 0 || String(bestBuy.title ?? "").length === 0) throw new Error("Best Buy did not commit a document");
    markStage("same-tab screenshot");
    const capture = await run({ operation: "screenshot", tabId, fullPage: true });
    const bytes = capture.artifacts[0]?.byteLength ?? 0;
    if (bytes <= 0 || bytes > 20 * 1024 * 1024) throw new Error("Same-tab screenshot was missing or unbounded");
    const persistenceCookie = await manager.browserSession.cookies.get({ url: "https://example.com/", name: "maxx-browser-smoke" });
    const persistedBefore = persistenceCookie.some((cookie) => cookie.value === "preserved");
    await manager.browserSession.cookies.set({ url: "https://example.com/", name: "maxx-browser-smoke", value: "preserved", secure: true, sameSite: "lax", expirationDate: Date.now() / 1000 + 3600 });
    await manager.browserSession.flushStorageData();
    markStage("close and reopen during annotation cleanup");
    const annotationCleanup = manager.setAnnotationMode(tabId, false);
    manager.closeTab(tabId);
    await annotationCleanup;
    const replacementTabId = randomUUID();
    const replacement = await manager.execute(
      { ...context, tabId: replacementTabId, actionId: randomUUID() },
      { operation: "open_tab", url: null },
    );
    const tabLifecycleRecovered = replacement.tabId === replacementTabId;
    if (!tabLifecycleRecovered) throw new Error("browser did not recover after the final tab closed during annotation cleanup");
    diagnosticStdout.write(`MAXX_BROWSER_SMOKE ${JSON.stringify({ ok: true, tabId, observed, firstOpenScreenshotBytes, keyboard: { enterSubmission: true, radioNavigation: true }, trustedClick: true, annotations: { emitted: annotationEvents.length, hoveredInstruction, selectedBeforeReload: selectedBeforeReload, selectedAfterReload: selectedAfterReload }, parallelHiddenTabs, hiddenBrowserSurface, screenshotBytes: bytes, persistedBefore, tabLifecycleRecovered, errors })}\n`);
  } catch (error) {
    const detail = error instanceof Error ? error.stack ?? error.message : String(error);
    throw new Error(`${stage}: ${detail}`);
  } finally {
    manager.shutdown();
    window.destroy();
    await new Promise<void>((resolve) => fixture.close(() => resolve()));
  }
}

async function runHermesBrowserSmoke(): Promise<void> {
  const escapedBenchmark = BEST_BUY_BENCHMARK.replaceAll("&", "&amp;").replaceAll("'", "&#39;");
  const fixture = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    response.end(`<!doctype html><title>Maxx Hermes Browser Acceptance</title><main><h1>Maxx Browser Test</h1><label>Store <input aria-label='Store'></label><button onclick="document.querySelector('#status').textContent='Selected: '+document.querySelector('input').value">Select store</button><p id='status'>Waiting for selection</p><a href='${escapedBenchmark}'>Open exact Best Buy benchmark</a></main>`);
  });
  await new Promise<void>((resolve, reject) => {
    fixture.once("error", reject);
    fixture.listen(0, "127.0.0.1", () => resolve());
  });
  const address = fixture.address();
  if (!address || typeof address === "string") throw new Error("Hermes fixture did not bind to TCP");
  const fixtureURL = `http://127.0.0.1:${address.port}/`;
  const window = new BrowserWindow({ show: false, width: 1200, height: 800, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  window.showInactive();
  const importer = new ChromeImporter(session.fromPartition("persist:maxx-browser", { cache: true }), app.getPath("userData"));
  let client: SidecarClient;
  let hostArtifactCount = 0;
  const hostOperations: string[] = [];
  const hostTabIds = new Set<string>();
  const hostURLs: string[] = [];
  const lifecycleURLs: string[] = [];
  const finishEvents: Array<Record<string, JsonValue>> = [];
  let finishTurnId: string | null = null;
  let finishResolve: (() => void) | null = null;
  const manager = new BrowserManager({
    window,
    userDataPath: app.getPath("userData"),
    emitRenderer: (event, payload) => {
      if (event === "browser://state" && payload && typeof payload === "object" && !Array.isArray(payload) && typeof payload.url === "string") {
        lifecycleURLs.push(payload.url);
      }
    },
    emitHostEvent: (event, payload) => client?.event(event, payload),
    chromeImporter: importer,
  });
  manager.setBounds({ x: 0, y: 0, width: 1200, height: 800 });
  manager.setVisible(true);
  client = new SidecarClient({
    executable: runtimeExecutable(),
    cwd: runtimeWorkingDirectory(),
    onEvent: (event, payload) => {
      if (event !== "turn://finished" || !payload || typeof payload !== "object" || Array.isArray(payload)) return;
      finishEvents.push(payload);
      if (finishTurnId && payload.turnID === finishTurnId) finishResolve?.();
    },
    onHostRequest: async (method, params) => {
      if (method === "browser.execute") {
        const value = params as unknown as { context: BrowserEngineContext; operation: BrowserOperation };
        const result = await manager.execute(value.context, value.operation);
        hostOperations.push(value.operation.operation);
        hostTabIds.add(value.context.tabId);
        if ((value.operation.operation === "open_tab" || value.operation.operation === "navigate") && value.operation.url) hostURLs.push(value.operation.url);
        hostArtifactCount += result.artifacts.length;
        return result as unknown as JsonValue;
      }
      if (method === "browser.interrupt") {
        await manager.interrupt(String((params as { tabId?: unknown }).tabId));
        return null;
      }
      throw Object.assign(new Error(`Unknown host method ${method}`), { code: "host.unknown-method" });
    },
    onLog: (line) => diagnosticStderr.write(`[maxx-runtime] ${line}\n`),
  });
  let projectId: string | null = null;
  let threadId: string | null = null;
  let turnId: string | null = null;
  try {
    const initial = await client.request("workspace_snapshot", {}, 30_000) as Record<string, JsonValue>;
    const projects = Array.isArray(initial.projects) ? initial.projects as Array<Record<string, JsonValue>> : [];
    const project = projects.find((value) => typeof value.folderPath === "string" && path.basename(value.folderPath) === "maxx-tauri");
    if (!project || typeof project.id !== "string") throw new Error("The maxx-tauri project is not present in the Maxx workspace");
    projectId = project.id;
    const thread = await client.request("add_thread_with_runtime", {
      projectId, provider: "hermes", model: HERMES_SMOKE_MODEL, title: "Hermes Qwen browser acceptance", effort: null, speed: null,
    }, 30_000) as Record<string, JsonValue>;
    if (typeof thread.id !== "string") throw new Error("Hermes smoke thread was not created");
    threadId = thread.id;
    const prompt = [
      "Run a browser acceptance test using only the Maxx browser tools and one tab.",
      `1. Open ${fixtureURL}`,
      "2. Snapshot it, fill the Store textbox with Spring Hill, click Select store, and verify the page says Selected: Spring Hill.",
      "3. In that same tab, click the link named Open exact Best Buy benchmark. Its DOM href already contains the exact required URL; do not retype or rewrite it.",
      "4. Snapshot the Best Buy page with includeScreenshot=true.",
      "5. Reply with the fixture status, Best Buy page title, final URL, and whether the screenshot succeeded. Do not skip any browser action.",
    ].join("\n");
    const promptAdmission = await client.request(
      "send_prompt",
      { projectId, threadId, prompt, attachmentPaths: [] },
      30_000,
    ) as Record<string, JsonValue>;
    turnId = String(promptAdmission.turnID ?? "");
    finishTurnId = turnId;
    const alreadyFinished = finishEvents.some((event) => event.turnID === turnId);
    if (!alreadyFinished) {
      await new Promise<void>((resolve, reject) => {
        finishResolve = resolve;
        const timer = setTimeout(() => reject(new Error("Hermes browser turn did not finish within 5 minutes")), 300_000);
        const settled = resolve;
        finishResolve = () => { clearTimeout(timer); settled(); };
      });
    }
    const completed = finishEvents.find((event) => event.turnID === turnId);
    if (completed?.terminalState !== "completed") throw new Error(`Hermes turn ended as ${String(completed?.terminalState ?? "unknown")}`);
    const finalWorkspace = await client.request("workspace_snapshot", {}, 30_000) as Record<string, JsonValue>;
    const finalProjects = finalWorkspace.projects as Array<Record<string, JsonValue>>;
    const finalProject = finalProjects.find((value) => value.id === projectId);
    const finalThread = (finalProject?.threads as Array<Record<string, JsonValue>> | undefined)?.find((value) => value.id === threadId);
    if (!finalThread || finalThread.model !== HERMES_SMOKE_MODEL) throw new Error("Hermes smoke did not run on the requested Unsloth/Qwen3.6 model");
    const runtimeEvents = Array.isArray(finalThread.runtimeEvents) ? finalThread.runtimeEvents as Array<Record<string, JsonValue>> : [];
    const toolEvents = runtimeEvents.filter((event) => event.kind === "tool");
    const toolNames = [...new Set(toolEvents.map((event) => {
      const payload = event.payload as Record<string, JsonValue> | undefined;
      const tool = payload?.tool as Record<string, JsonValue> | undefined;
      return typeof tool?.name === "string" ? tool.name : "";
    }).filter(Boolean))];
    // browser_open returns the first semantic observation and browser_act
    // returns a fresh one after its guarded action batch, so an extra explicit
    // browser_observe call is optional.
    for (const required of ["browser_open", "browser_act"]) {
      if (!toolNames.some((name) => name.endsWith(required))) throw new Error(`Hermes did not call ${required}; observed ${toolNames.join(", ")}`);
    }
    if (!toolNames.some((name) => name.endsWith("browser_screenshot") || name.endsWith("browser_observe"))) {
      throw new Error(`Hermes did not request screenshot evidence; observed ${toolNames.join(", ")}`);
    }
    const visitedURLs = [...new Set([...hostURLs, ...lifecycleURLs])];
    if (!visitedURLs.includes(BEST_BUY_BENCHMARK)) throw new Error(`Hermes did not commit the exact Best Buy benchmark URL; host saw ${visitedURLs.join(", ")}`);
    const timelineArtifactCount = runtimeEvents.reduce((count, event) => {
      const payload = event.payload as Record<string, JsonValue> | undefined;
      return count + (Array.isArray(payload?.artifacts) ? payload.artifacts.length : 0);
    }, 0);
    if (hostArtifactCount === 0) throw new Error("Hermes did not persist a browser screenshot artifact");
    if (hostTabIds.size !== 1) throw new Error(`Hermes used ${hostTabIds.size} Chromium tabs instead of one same-tab flow`);
    const messages = Array.isArray(finalThread.messages) ? finalThread.messages as Array<Record<string, JsonValue>> : [];
    const finalMessage = [...messages].reverse().find((message) => message.role === "assistant");
    diagnosticStdout.write(`MAXX_HERMES_BROWSER_SMOKE ${JSON.stringify({ ok: true, model: HERMES_SMOKE_MODEL, toolNames, hostOperations, visitedURLs, tabCount: hostTabIds.size, artifactCount: hostArtifactCount, timelineArtifactCount, response: String(finalMessage?.content ?? "").slice(0, 1_000) })}\n`);
  } finally {
    if (turnId) await client.request("cancel_turn", { turnId }, 10_000).catch(() => null);
    if (projectId && threadId) await client.request("remove_thread", { projectId, threadId }, 10_000).catch(() => null);
    client.shutdown();
    manager.shutdown();
    window.destroy();
    await new Promise<void>((resolve) => fixture.close(() => resolve()));
  }
}

function registerIPC(): void {
  ipcMain.handle("maxx:invoke", async (event, method: string, rawParams: unknown) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("IPC sender is not the Maxx application window");
    if (typeof method !== "string") throw new Error("IPC method must be a string");
    const params = (rawParams ?? {}) as Record<string, unknown>;
    switch (method) {
      case "renderer_performance":
        recordRendererPerformance(params.entries);
        return null;
      case "startup_milestone": {
        if (!isStartupMilestoneName(params.name)) throw new Error("Unknown startup milestone");
        recordStartupMilestone(params.name);
        if (params.name === "shellInteractive") {
          diagnosticStderr.write(`MAXX_STARTUP_MILESTONES ${JSON.stringify({ milestones: startupMilestones(), longTasks: startupLongTasks() })}\n`);
          if (performanceBenchmark && performanceOutput) {
            writeStartupReport(performanceOutput, {
              appName: applicationDisplayName,
              appVersion: app.getVersion(),
              bundleID,
              packaged: app.isPackaged,
              userData: app.getPath("userData"),
            });
          }
          benchmarkShellResolve?.();
          benchmarkShellResolve = null;
        }
        return null;
      }
      case "startup_long_task":
        recordStartupLongTask(Number(params.startTimeMs), Number(params.durationMs));
        return null;
      case "renderer_recovery_resume":
        rendererRecovery.reset();
        setTimeout(() => { void loadApplicationRenderer(false); }, 0);
        return null;
      case "take_open_project_folders":
        return openProjectFolders.take();
      case "browser_view_bounds":
        browser?.setBounds(params.bounds as BrowserViewBounds);
        return null;
      case "browser_view_visible":
        browser?.setVisible(Boolean(params.visible));
        return null;
      case "browser_annotation_mode":
        await browser?.setAnnotationMode(String(params.tabId), Boolean(params.enabled));
        return null;
      case "browser_annotation_selections":
        await browser?.setAnnotationSelections(String(params.tabId), params.selections as BrowserAnnotationSelection[]);
        return null;
      case "browser_chrome_import_status":
        return chromeImporter?.status();
      case "browser_import_chrome":
        return chromeImporter?.import(String(params.profileId));
      case "browser_fill_saved_password":
        return browser?.fillSavedPassword(String(params.tabId)) ?? false;
      case "context_menu_popup": {
        const kind = params.kind;
        if (kind !== "thread" && kind !== "project" && kind !== "agent") {
          throw new Error("Unknown context menu kind");
        }
        const position = {
          x: typeof params.x === "number" ? params.x : 0,
          y: typeof params.y === "number" ? params.y : 0,
        };
        if (kind === "agent") {
          const agentID = params.agentID;
          if (typeof agentID !== "string" || !agentID) {
            throw new Error("Context menu agent id is required");
          }
          popupNativeContextMenu({ kind, agentID, ...position });
          return null;
        }
        const hostID = params.hostID;
        if (typeof hostID !== "string" || !hostID) {
          throw new Error("Context menu host id is required");
        }
        const projectID = params.projectID;
        if (typeof projectID !== "string" || !projectID) {
          throw new Error("Context menu project id is required");
        }
        if (kind === "project") {
          popupNativeContextMenu({ kind, hostID, projectID, ...position });
          return null;
        }
        const threadID = params.threadID;
        if (typeof threadID !== "string" || !threadID) {
          throw new Error("Context menu thread id is required");
        }
        const pinned = params.pinned;
        if (typeof pinned !== "boolean") {
          throw new Error("Context menu pinned state must be boolean");
        }
        popupNativeContextMenu({ kind, hostID, projectID, threadID, pinned, ...position });
        return null;
      }
      case "dialog_open_project": {
        const result = await dialog.showOpenDialog(mainWindow!, { title: "Open project folder", properties: ["openDirectory"] });
        return result.canceled ? null : result.filePaths[0] ?? null;
      }
      case "dialog_open_attachments": {
        if (chatRegressionSmoke && chatRegressionAttachmentPaths.length > 0) {
          for (const filePath of chatRegressionAttachmentPaths) {
            if (!isSupportedAttachmentPath(filePath)) throw new Error(`Invalid chat regression attachment: ${filePath}`);
            authorizedMedia.add(path.resolve(filePath));
          }
          return chatRegressionAttachmentPaths;
        }
        const result = await dialog.showOpenDialog(mainWindow!, {
          title: "Choose attachments",
          properties: ["openFile", "multiSelections"],
          filters: [{ name: "Supported files", extensions: [...supportedAttachmentExtensions] }],
        });
        if (result.canceled) return [];
        for (const filePath of result.filePaths) {
          if (!isSupportedAttachmentPath(filePath)) {
            throw new Error("Attachments must use a supported format, contain data, and be 20 MB or smaller");
          }
          authorizedMedia.add(path.resolve(filePath));
        }
        return result.filePaths;
      }
      case "dialog_open_agent_image": {
        const result = await dialog.showOpenDialog(mainWindow!, { title: "Choose an image", properties: ["openFile"], filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "gif", "webp"] }] });
        for (const filePath of result.filePaths) authorizedMedia.add(path.resolve(filePath));
        return result.canceled ? null : result.filePaths[0] ?? null;
      }
      case "authorize_attachment_previews": {
        const paths = Array.isArray(params.attachmentPaths) ? params.attachmentPaths : [];
        for (const value of paths) {
          if (typeof value !== "string" || !isSupportedAttachmentPath(value)) {
            throw new Error("The attachment is unavailable, unsupported, empty, or larger than 20 MB");
          }
          authorizedMedia.add(path.resolve(value));
        }
        return null;
      }
      case "clipboard_write_text":
        if (typeof params.text !== "string") throw new Error("Clipboard text must be a string");
        clipboard.writeText(params.text);
        return null;
      case "voice_microphone_access": {
        if (process.platform !== "darwin") return { granted: true, status: "granted" };
        let status = systemPreferences.getMediaAccessStatus("microphone");
        if (status === "granted") return { granted: true, status };
        if (status === "denied" || status === "restricted") {
          return { granted: false, status };
        }
        const granted = await systemPreferences.askForMediaAccess("microphone");
        status = systemPreferences.getMediaAccessStatus("microphone");
        return { granted, status };
      }
      case "computer_use_relaunch":
        app.relaunch({ args: process.argv.slice(1) });
        setTimeout(() => app.quit(), 0);
        return null;
      case "window_toggle_maximize":
        if (mainWindow?.isMaximized()) mainWindow.unmaximize(); else mainWindow?.maximize();
        return null;
      case "set_shortcut_accelerators":
        installMenu(typeof params.toggleSidebar === "string" ? params.toggleSidebar : null, typeof params.toggleBrowser === "string" ? params.toggleBrowser : null);
        return null;
      case "check_for_updates":
        return await updater?.checkForUpdates(true) ?? {
          state: "unavailable",
          detail: "Updates are available in signed release builds.",
        };
      case "install_update":
        if (mainWindow) {
          const confirmation = await dialog.showMessageBox(mainWindow, {
            type: "info",
            title: "Install Maxx Update",
            message: "Install the available Maxx update?",
            detail: "Maxx will download the signed update and relaunch when it is ready.",
            buttons: ["Later", "Install and Relaunch"],
            defaultId: 1,
            cancelId: 0,
            noLink: true,
          });
          if (confirmation.response === 0) return null;
        }
        return await updater?.downloadAndInstall() ?? {
          state: "failed",
          message: "The updater is not ready.",
        };
      case "restart_to_install_update":
        return updater?.restartToInstall() ?? {
          state: "failed",
          message: "The updater is not ready.",
        };
      default: {
        if (!RUNTIME_METHODS.has(method)) throw new Error(`IPC method is not allowed: ${method}`);
        if (smokeMode && quitting) return null;
        if (!runtime) throw new Error("Maxx runtime is not ready");
        let value: JsonValue;
        try {
          value = await runtime.request(method, (params as unknown) as JsonValue);
        } catch (error) {
          if (smokeMode && quitting) return null;
          throw error;
        }
        if (method === "resolve_media_source" && value && typeof value === "object" && !Array.isArray(value) && typeof value.path === "string") {
          authorizedMedia.add(path.resolve(value.path));
        }
        if (method === "import_agent_image" && typeof value === "string") authorizedMedia.add(path.resolve(value));
        if (chatRegressionSmoke) {
          const bytes = Buffer.byteLength(JSON.stringify(value));
          const current = rendererRuntimeRequests.get(method) ?? { calls: 0, totalBytes: 0, maxBytes: 0 };
          rendererRuntimeRequests.set(method, {
            calls: current.calls + 1,
            totalBytes: current.totalBytes + bytes,
            maxBytes: Math.max(current.maxBytes, bytes),
          });
        }
        return value;
      }
    }
  });
}

if (!smokeMode && !app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => {
    showMainWindow();
  });
  app.whenReady().then(async () => {
    recordStartupMilestone("electronReady");
    if (rendererRecoverySmoke) {
      let exitCode = 0;
      try { await runRendererRecoverySmoke(); }
      catch (error) {
        diagnosticStderr.write(`MAXX_RENDERER_RECOVERY_SMOKE_FAILED ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
        exitCode = 1;
      }
      quitting = true;
      browser?.shutdown();
      browser = null;
      mainWindow?.destroy();
      mainWindow = null;
      await new Promise((resolve) => setTimeout(resolve, 750));
      const stoppingRuntime = runtime;
      stoppingRuntime?.shutdown();
      stoppingRuntime?.terminate();
      if (stoppingRuntime && !await stoppingRuntime.waitForExit()) exitCode = 1;
      runtime = null;
      app.exit(exitCode);
      return;
    }
    if (chatRegressionSmoke) {
      let exitCode = 0;
      try {
        if (!chatRegressionProjectID || !chatRegressionParentThreadID || !chatRegressionShortThreadLabel) {
          throw new Error("Chat regression smoke requires project, parent thread, and short-thread arguments");
        }
        registerMediaProtocol();
        registerIPC();
        installMenu();
        await createWindow();
        const report = await runChatRegressionSmoke({
          window: mainWindow!,
          projectID: chatRegressionProjectID,
          parentThreadID: chatRegressionParentThreadID,
          shortThreadLabel: chatRegressionShortThreadLabel,
          attachmentCount: chatRegressionAttachmentPaths.length,
          enforcePerformance: chatRegressionEnforcePerformance,
          enforceCompatibility: chatRegressionEnforceCompatibility,
          stressCycles: chatRegressionStressCycles,
          soakMs: chatRegressionSoakMs,
          onSoakStarted: () => diagnosticStdout.write("MAXX_CHAT_SOAK_STARTED\n"),
          rendererHealthSnapshot,
          rendererRuntimeSnapshot,
          emitRenderer,
        });
        diagnosticStdout.write(`MAXX_CHAT_REGRESSION ${JSON.stringify(report)}\n`);
      } catch (error) {
        diagnosticStderr.write(`MAXX_CHAT_REGRESSION_FAILED ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
        exitCode = 1;
      }
      quitting = true;
      browser?.shutdown();
      browser = null;
      mainWindow?.destroy();
      mainWindow = null;
      // Let renderer effect cleanup finish its final best-effort IPC calls
      // before the isolated sidecar rejects them during shutdown.
      await new Promise((resolve) => setTimeout(resolve, 750));
      const stoppingRuntime = runtime;
      stoppingRuntime?.shutdown();
      stoppingRuntime?.terminate();
      if (stoppingRuntime && !await stoppingRuntime.waitForExit()) {
        diagnosticStderr.write("MAXX_CHAT_REGRESSION_FAILED runtime did not exit after verification\n");
        exitCode = 1;
      }
      runtime = null;
      app.exit(exitCode);
      return;
    }
    if (appSmoke) {
      let exitCode = 0;
      try {
        await initializeUpdater();
        await runAppSmoke();
      }
      catch (error) { diagnosticStderr.write(`MAXX_APP_SMOKE_FAILED ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`); exitCode = 1; }
      quitting = true;
      browser?.shutdown();
      browser = null;
      mainWindow?.destroy();
      mainWindow = null;
      // Let the destroyed renderer's in-flight effect requests settle before
      // rejecting the sidecar queue; smoke output must stay failure-only.
      await new Promise((resolve) => setTimeout(resolve, 750));
      const stoppingRuntime = runtime;
      stoppingRuntime?.shutdown();
      stoppingRuntime?.terminate();
      if (stoppingRuntime && !await stoppingRuntime.waitForExit()) {
        diagnosticStderr.write("MAXX_APP_SMOKE_FAILED runtime did not exit after verification\n");
        exitCode = 1;
      }
      runtime = null;
      app.exit(exitCode);
      return;
    }
    if (performanceBenchmark) {
      let exitCode = 0;
      try {
        if (!performanceOutput) throw new Error("Performance benchmark requires --performance-output");
        registerMediaProtocol();
        registerIPC();
        installMenu();
        await createWindow();
        await initializeUpdater();
        await Promise.race([
          benchmarkShellReady,
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Shell did not become interactive within 30 seconds")), 30_000)),
        ]);
        if (performanceIdleMs > 0) await new Promise((resolve) => setTimeout(resolve, performanceIdleMs));
      } catch (error) {
        diagnosticStderr.write(`MAXX_PERFORMANCE_BENCHMARK_FAILED ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
        exitCode = 1;
      }
      quitting = true;
      browser?.shutdown();
      browser = null;
      mainWindow?.destroy();
      mainWindow = null;
      const stoppingRuntime = runtime;
      stoppingRuntime?.shutdown();
      if (stoppingRuntime && !await stoppingRuntime.waitForExit()) {
        stoppingRuntime.terminate();
        exitCode = 1;
      }
      runtime = null;
      app.exit(exitCode);
      return;
    }
    if (browserSmoke) {
      let exitCode = 0;
      try { await runBrowserSmoke(); }
      catch (error) { diagnosticStderr.write(`MAXX_BROWSER_SMOKE_FAILED ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`); exitCode = 1; }
      app.exit(exitCode);
      return;
    }
    if (hermesBrowserSmoke) {
      let exitCode = 0;
      try { await runHermesBrowserSmoke(); }
      catch (error) { diagnosticStderr.write(`MAXX_HERMES_BROWSER_SMOKE_FAILED ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`); exitCode = 1; }
      app.exit(exitCode);
      return;
    }
    registerMediaProtocol();
    registerIPC();
    installMenu();
    installTray();
    session.defaultSession.setPermissionCheckHandler((contents, permission, _origin, details) => {
      return permission === "media"
        && contents === mainWindow?.webContents
        && details.mediaType === "audio";
    });
    session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
      const mediaTypes = "mediaTypes" in details ? details.mediaTypes : undefined;
      callback(
        permission === "clipboard-sanitized-write"
          || (
            permission === "media"
              && contents === mainWindow?.webContents
              && mediaTypes?.length === 1
              && mediaTypes[0] === "audio"
          ),
      );
    });
    if (process.platform === "darwin" && !app.isPackaged) app.dock?.setIcon(nativeImage.createFromPath(path.join(desktopDirectory, "src-tauri", "icons", "128x128.png")));
    await createWindow();
    if (terminalUiSmoke) {
      const project = await runtime!.request("add_project", { folderPath: terminalUiProject }, 5_000) as Record<string, JsonValue>;
      await runtime!.request("add_thread", {
        projectId: String(project.id),
        provider: "codex",
        model: "default",
        title: "Right panel terminal acceptance",
      }, 5_000);
      const reloaded = new Promise<void>((resolve) => mainWindow!.webContents.once("did-finish-load", () => resolve()));
      mainWindow!.webContents.reload();
      await reloaded;
    }
    await initializeUpdater();
    app.on("activate", () => {
      backgroundQuit.resume();
      void app.dock?.show();
      if (!mainWindow || mainWindow.isDestroyed()) {
        mainWindow = null;
        void createWindow();
      } else {
        showMainWindow();
      }
    });
  }).catch((error) => {
    const detail = error instanceof Error ? error.stack ?? error.message : String(error);
    diagnosticStderr.write(`MAXX_STARTUP_FAILED ${detail}\n`);
    if (smokeMode) {
      app.exit(1);
      return;
    }
    dialog.showErrorBox("Maxx could not start", detail);
    app.quit();
  });
  app.on("before-quit", (event) => {
    if (!quitting) {
      event.preventDefault();
      backgroundQuit.request();
      return;
    }
    backgroundQuit.dispose();
    quitting = true;
    browser?.shutdown();
    runtime?.shutdown();
    if (quitCleanupStarted || !computerUseHost) return;
    event.preventDefault();
    quitCleanupStarted = true;
    void computerUseHost.stop().finally(() => app.quit());
  });
  app.on("quit", () => {
    backgroundQuit.dispose();
    runtime?.terminate();
  });
  app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
}
