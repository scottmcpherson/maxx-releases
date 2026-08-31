import type { ITheme } from "@xterm/xterm";

export interface AppTheme {
  id: string;
  name: string;
  description: string;
  preview: readonly [string, string, string, string, string];
  cssVariables: Readonly<Record<string, string>>;
  terminal: Readonly<ITheme>;
}

/**
 * The complete Maxx theme catalog. Add one object here to introduce a theme;
 * the Appearance settings screen and runtime switcher discover it automatically.
 */
export const THEMES = [
  {
    id: "falcon9",
    name: "Falcon9",
    description: "The original Maxx dark theme: focused, neutral, and low-glare.",
    preview: ["#191919", "#232323", "#e7e7e7", "#75a7e8", "#6fc58b"],
    cssVariables: {
      "--background": "#191919",
      "--foreground": "#e7e7e7",
      "--card": "#202020",
      "--card-foreground": "#e7e7e7",
      "--popover": "#242424",
      "--popover-foreground": "#e7e7e7",
      "--primary": "oklch(0.922 0 0)",
      "--primary-foreground": "oklch(0.205 0 0)",
      "--secondary": "#2b2b2b",
      "--secondary-foreground": "#e7e7e7",
      "--muted": "#292929",
      "--muted-foreground": "#b3b3b3",
      "--placeholder-foreground": "#7f7f7f",
      "--accent": "#303030",
      "--accent-foreground": "#e7e7e7",
      "--destructive": "#e47370",
      "--success": "#6fc58b",
      "--switch-checked": "#46a66d",
      "--switch-thumb": "oklch(0.985 0 0)",
      "--warning": "#d7ae5c",
      "--link-color": "#75a7e8",
      "--border": "rgba(255, 255, 255, 0.095)",
      "--border-strong": "rgba(255, 255, 255, 0.17)",
      "--input": "rgba(255, 255, 255, 0.15)",
      "--text-faint": "#9c9c9c",
      "--text-meta": "#8f8f8f",
      "--chart-1": "oklch(0.708 0 0)",
      "--chart-2": "#6fc58b",
      "--chart-3": "#75a7e8",
      "--chart-4": "#d7ae5c",
      "--chart-5": "#e47370",
      "--sidebar": "#232323",
      "--sidebar-foreground": "#e7e7e7",
      "--sidebar-primary": "var(--primary)",
      "--sidebar-primary-foreground": "var(--primary-foreground)",
      "--sidebar-accent": "#303030",
      "--sidebar-accent-foreground": "#e7e7e7",
      "--sidebar-border": "rgba(255, 255, 255, 0.095)",
    },
    terminal: {
      background: "#171717",
      foreground: "#e7e7e7",
      cursor: "#e7e7e7",
      selectionBackground: "#ffffff33",
      black: "#191919",
      brightBlack: "#777777",
      red: "#e47370",
      brightRed: "#ff8a86",
      green: "#6fc58b",
      brightGreen: "#8ddd9f",
      yellow: "#d7ae5c",
      brightYellow: "#edc76e",
      blue: "#75a7e8",
      brightBlue: "#91bdf3",
      magenta: "#b5b5b5",
      brightMagenta: "#d1d1d1",
      cyan: "#6fc8c8",
      brightCyan: "#8bdddd",
      white: "#d7d7d7",
      brightWhite: "#ffffff",
    },
  },
  {
    id: "miami-vibes",
    name: "MiamiVibes",
    description: "Twilight blue with flamingo pink, ocean turquoise, sandy white, and sunshine yellow.",
    preview: ["#1B2535", "#FF5C8A", "#00ACC1", "#FAF9F5", "#FFF066"],
    cssVariables: {
      "--background": "#1B2535",
      "--foreground": "#FAF9F5",
      "--card": "#222f43",
      "--card-foreground": "#FAF9F5",
      "--popover": "#28384f",
      "--popover-foreground": "#FAF9F5",
      "--primary": "#FF5C8A",
      "--primary-foreground": "#1B2535",
      "--secondary": "#26384c",
      "--secondary-foreground": "#FAF9F5",
      "--muted": "#243246",
      "--muted-foreground": "#c1ccd2",
      "--placeholder-foreground": "#91a2ad",
      "--accent": "#164b59",
      "--accent-foreground": "#FAF9F5",
      "--destructive": "#FF5C8A",
      "--success": "#00ACC1",
      "--switch-checked": "#00ACC1",
      "--switch-thumb": "#FAF9F5",
      "--warning": "#FFF066",
      "--link-color": "#36d4e6",
      "--border": "rgba(250, 249, 245, 0.13)",
      "--border-strong": "rgba(250, 249, 245, 0.23)",
      "--input": "rgba(250, 249, 245, 0.19)",
      "--text-faint": "#abb9c2",
      "--text-meta": "#91a2ad",
      "--chart-1": "#FF5C8A",
      "--chart-2": "#00ACC1",
      "--chart-3": "#FFF066",
      "--chart-4": "#FAF9F5",
      "--chart-5": "#8c72ff",
      "--sidebar": "#172130",
      "--sidebar-foreground": "#FAF9F5",
      "--sidebar-primary": "#FF5C8A",
      "--sidebar-primary-foreground": "#1B2535",
      "--sidebar-accent": "#21364a",
      "--sidebar-accent-foreground": "#FAF9F5",
      "--sidebar-border": "rgba(250, 249, 245, 0.13)",
    },
    terminal: {
      background: "#172130",
      foreground: "#FAF9F5",
      cursor: "#FF5C8A",
      selectionBackground: "#00ACC144",
      black: "#1B2535",
      brightBlack: "#718391",
      red: "#FF5C8A",
      brightRed: "#ff84a6",
      green: "#00ACC1",
      brightGreen: "#36d4e6",
      yellow: "#FFF066",
      brightYellow: "#fff6a3",
      blue: "#39aeea",
      brightBlue: "#70c9f5",
      magenta: "#FF5C8A",
      brightMagenta: "#ff9fba",
      cyan: "#00ACC1",
      brightCyan: "#6de3ef",
      white: "#e1e4e3",
      brightWhite: "#FAF9F5",
    },
  },
] as const satisfies readonly AppTheme[];

export type ThemeID = (typeof THEMES)[number]["id"];
export type ThemeDefinition = (typeof THEMES)[number];

export const DEFAULT_THEME_ID: ThemeID = "falcon9";
export const THEME_CHANGE_EVENT = "maxx:theme-change";
const THEME_STORAGE_KEY = "maxx.appearance-theme.v1";

interface ThemeStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

function browserStorage(): ThemeStorage | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

export function themeByID(id: ThemeID): ThemeDefinition {
  return THEMES.find((theme) => theme.id === id) ?? THEMES[0];
}

export function isThemeID(value: unknown): value is ThemeID {
  return typeof value === "string" && THEMES.some((theme) => theme.id === value);
}

export function loadThemeID(storage: ThemeStorage | undefined = browserStorage()): ThemeID {
  if (!storage) return DEFAULT_THEME_ID;
  try {
    const stored: unknown = JSON.parse(storage.getItem(THEME_STORAGE_KEY) ?? "null");
    const id = stored && typeof stored === "object" ? (stored as { id?: unknown }).id : undefined;
    return isThemeID(id) ? id : DEFAULT_THEME_ID;
  } catch {
    return DEFAULT_THEME_ID;
  }
}

export function persistThemeID(id: ThemeID, storage: ThemeStorage | undefined = browserStorage()): void {
  if (!storage) return;
  try {
    storage.setItem(THEME_STORAGE_KEY, JSON.stringify({ version: 1, id }));
  } catch {
    // A session-only theme remains useful when browser storage is unavailable.
  }
}

export function applyTheme(id: ThemeID, root: HTMLElement | undefined = typeof document === "undefined"
  ? undefined
  : document.documentElement): ThemeID {
  const theme = themeByID(id);
  if (!root) return theme.id;
  root.dataset.theme = theme.id;
  for (const [property, value] of Object.entries(theme.cssVariables)) {
    root.style.setProperty(property, value);
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<ThemeID>(THEME_CHANGE_EVENT, { detail: theme.id }));
  }
  return theme.id;
}

export function selectTheme(id: ThemeID): ThemeID {
  const applied = applyTheme(id);
  persistThemeID(applied);
  return applied;
}

export function initializeTheme(): ThemeID {
  return applyTheme(loadThemeID());
}
