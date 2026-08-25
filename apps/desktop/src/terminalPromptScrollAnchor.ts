import type { IMarker, Terminal } from "@xterm/xterm";

type ScrollAnchorTerminal = Pick<Terminal, "buffer" | "rows" | "scrollToLine"> & {
  readonly element?: HTMLElement;
  registerMarker: (cursorYOffset?: number) => IMarker | undefined;
};

export class TerminalPromptScrollAnchor {
  private draftTouched = false;
  private draftText = "";
  private submittedText: string | null = null;
  private inBracketedPaste = false;
  private marker: IMarker | null = null;
  private outputWrites = 0;
  private readonly handleUserScroll = () => this.clearAnchor();

  constructor(private readonly terminal: ScrollAnchorTerminal) {
    terminal.element?.addEventListener("wheel", this.handleUserScroll, { passive: true });
    terminal.element?.addEventListener("pointerdown", this.handleUserScroll);
  }

  handleUserInteraction(): void {
    this.clearAnchor();
  }

  handleInput(data: string): void {
    let submittedDraft = false;
    for (let index = 0; index < data.length;) {
      if (data.startsWith("\x1b[200~", index)) {
        this.inBracketedPaste = true;
        index += 6;
        continue;
      }
      if (data.startsWith("\x1b[201~", index)) {
        this.inBracketedPaste = false;
        index += 6;
        continue;
      }

      const code = data.charCodeAt(index);
      if (code === 0x1b) {
        index = skipEscapeSequence(data, index);
        continue;
      }
      if ((code === 0x0d || code === 0x0a) && !this.inBracketedPaste) {
        if (this.draftTouched) {
          submittedDraft = true;
          this.submittedText = normalizeDraft(this.draftText);
        }
        this.draftTouched = false;
        this.draftText = "";
        index += 1;
        continue;
      }
      if (code === 0x08 || code === 0x7f) {
        this.draftText = this.draftText.slice(0, -1);
        this.draftTouched = this.draftText.length > 0;
      } else if (code === 0x15) {
        this.draftText = "";
        this.draftTouched = false;
      } else if (code === 0x0d || code === 0x0a) {
        this.draftText += "\n";
      } else if (code >= 0x20) {
        this.draftText += data[index];
        this.draftTouched = true;
      }
      index += 1;
    }

    if (submittedDraft) this.armAtDraftLine();
  }

  beginOutput(): void {
    this.outputWrites += 1;
  }

  endOutput(): void {
    this.outputWrites = Math.max(0, this.outputWrites - 1);
    if (this.outputWrites === 0) this.applyAnchor();
  }

  dispose(): void {
    this.terminal.element?.removeEventListener("wheel", this.handleUserScroll);
    this.terminal.element?.removeEventListener("pointerdown", this.handleUserScroll);
    this.clearAnchor();
  }

  private armAtDraftLine(): void {
    this.disposeMarker();
    const buffer = this.terminal.buffer.active;
    if (buffer.type !== "normal") return;
    const cursorLine = buffer.baseY + buffer.cursorY;
    let firstDraftLine = cursorLine;
    while (firstDraftLine > 0 && buffer.getLine(firstDraftLine)?.isWrapped) {
      firstDraftLine -= 1;
    }
    this.marker = this.terminal.registerMarker(firstDraftLine - cursorLine) ?? null;
  }

  private applyAnchor(): void {
    const committedPromptLine = this.findCommittedPromptLine();
    if (committedPromptLine !== null) {
      this.terminal.scrollToLine(committedPromptLine);
      this.applyViewportOffset(committedPromptLine);
      return;
    }
    const marker = this.marker;
    if (!marker || marker.isDisposed) {
      this.marker = null;
      return;
    }
    this.terminal.scrollToLine(marker.line);
    this.applyViewportOffset(marker.line);
  }

  private findCommittedPromptLine(): number | null {
    const submittedText = this.submittedText;
    if (!submittedText) return null;
    const buffer = this.terminal.buffer.active;
    if (buffer.type !== "normal") return null;
    return findCommittedPromptLine(buffer, submittedText);
  }

  private clearAnchor(): void {
    this.disposeMarker();
    this.submittedText = null;
    this.clearViewportOffset();
  }

  private disposeMarker(): void {
    this.marker?.dispose();
    this.marker = null;
  }

  private applyViewportOffset(anchorLine: number): void {
    const element = this.terminal.element;
    if (!element || this.terminal.rows <= 0) return;
    const offset = terminalViewportOffsetPx(
      anchorLine,
      this.terminal.buffer.active.viewportY,
      element.getBoundingClientRect().height,
      this.terminal.rows,
    );
    element.style.transform = offset > 0.5 ? `translateY(-${offset}px)` : "";
  }

  private clearViewportOffset(): void {
    if (this.terminal.element) this.terminal.element.style.transform = "";
  }
}

export function terminalViewportOffsetPx(
  anchorLine: number,
  viewportLine: number,
  screenHeight: number,
  rows: number,
): number {
  if (rows <= 0 || !Number.isFinite(screenHeight)) return 0;
  return Math.max(0, anchorLine - viewportLine) * (screenHeight / rows);
}

function normalizeDraft(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function findCommittedPromptLine(
  buffer: Terminal["buffer"]["active"],
  submittedText: string,
): number | null {
  const searchKey = submittedText.length > 24 ? submittedText.slice(0, 24) : submittedText;
  for (let index = buffer.length - 1; index >= 0; index -= 1) {
    let value = buffer.getLine(index)?.translateToString(true) ?? "";
    let next = index + 1;
    while (next < buffer.length && buffer.getLine(next)?.isWrapped) {
      value += buffer.getLine(next)?.translateToString(true) ?? "";
      next += 1;
    }
    if (normalizeDraft(value).includes(searchKey)) return index;
  }
  return null;
}

function skipEscapeSequence(data: string, start: number): number {
  const next = data.charCodeAt(start + 1);
  if (next === 0x5b) {
    let index = start + 2;
    while (index < data.length) {
      const code = data.charCodeAt(index);
      index += 1;
      if (code >= 0x40 && code <= 0x7e) break;
    }
    return index;
  }
  if (next === 0x5d) {
    let index = start + 2;
    while (index < data.length) {
      const code = data.charCodeAt(index);
      if (code === 0x07) return index + 1;
      if (code === 0x1b && data.charCodeAt(index + 1) === 0x5c) return index + 2;
      index += 1;
    }
    return index;
  }
  return Math.min(data.length, start + 2);
}
