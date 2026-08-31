import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { loadThemeID, THEME_CHANGE_EVENT, themeByID } from "./themes";
import type { ThemeID } from "./themes";

export function encodeTerminalInput(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (let index = 0; index < bytes.length; index += 8_192) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 8_192));
  }
  return btoa(binary);
}

export function terminalArchive(terminal: Terminal | null): string {
  if (!terminal) return "";
  const buffer = terminal.buffer.active;
  const lines: string[] = [];
  for (let index = 0; index < buffer.length; index += 1) {
    lines.push(buffer.getLine(index)?.translateToString(true) ?? "");
  }
  while (lines.at(-1) === "") lines.pop();
  return lines.join("\n").trim().slice(0, 512 * 1_024);
}

export function createTerminalEmulator(container: HTMLElement): {
  terminal: Terminal;
  fit: FitAddon;
  disposeTheme: () => void;
} {
  const terminal = new Terminal({
    allowProposedApi: false,
    convertEol: false,
    cursorBlink: true,
    cursorStyle: "block",
    fontFamily: '"SF Mono", ui-monospace, Menlo, monospace',
    fontSize: 12.5,
    lineHeight: 1.22,
    scrollback: 25_000,
    theme: themeByID(loadThemeID()).terminal,
  });
  const fit = new FitAddon();
  terminal.loadAddon(fit);
  terminal.open(container);
  const applyTerminalTheme = (event: Event) => {
    terminal.options.theme = themeByID((event as CustomEvent<ThemeID>).detail).terminal;
  };
  window.addEventListener(THEME_CHANGE_EVENT, applyTerminalTheme);
  try {
    const webgl = new WebglAddon();
    webgl.onContextLoss(() => webgl.dispose());
    terminal.loadAddon(webgl);
  } catch {
    // Electron can deny WebGL after GPU resets; xterm's DOM renderer remains active.
  }
  return {
    terminal,
    fit,
    disposeTheme: () => window.removeEventListener(THEME_CHANGE_EVENT, applyTerminalTheme),
  };
}
