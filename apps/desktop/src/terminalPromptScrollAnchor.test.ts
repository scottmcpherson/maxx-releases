import { Terminal } from "@xterm/headless";
import { describe, expect, it } from "vitest";
import { writeTerminalBatch } from "./terminalStream";
import { TerminalPromptScrollAnchor, terminalViewportOffsetPx } from "./terminalPromptScrollAnchor";

async function write(terminal: Terminal, value: string): Promise<void> {
  await writeTerminalBatch(terminal, new TextEncoder().encode(value));
}

describe("TerminalPromptScrollAnchor", () => {
  it("computes visual overscroll for rows xterm cannot place above its hard bottom", () => {
    expect(terminalViewportOffsetPx(30, 18, 600, 40)).toBe(180);
    expect(terminalViewportOffsetPx(18, 30, 600, 40)).toBe(0);
  });

  it("keeps a submitted prompt at the top as response output grows", async () => {
    const terminal = new Terminal({ allowProposedApi: true, cols: 80, rows: 5, scrollback: 100 });
    await write(terminal, "history 1\r\nhistory 2\r\nhello");
    const anchor = new TerminalPromptScrollAnchor(terminal);

    anchor.handleInput("hello");
    anchor.handleInput("\r");
    anchor.beginOutput();
    await write(terminal, "\r\nresponse 1\r\nresponse 2\r\nresponse 3\r\nresponse 4\r\nresponse 5");
    anchor.endOutput();

    expect(terminal.buffer.active.getLine(terminal.buffer.active.viewportY)?.translateToString(true))
      .toBe("hello");
    anchor.handleInput("\x1b[?1;2c");
    anchor.beginOutput();
    await write(terminal, "\r\nresponse 6");
    anchor.endOutput();
    expect(terminal.buffer.active.getLine(terminal.buffer.active.viewportY)?.translateToString(true))
      .toBe("hello");
    anchor.dispose();
    terminal.dispose();
  });

  it("finds the committed row when the provider reformats the end of a long prompt", async () => {
    const terminal = new Terminal({ allowProposedApi: true, cols: 100, rows: 5, scrollback: 100 });
    await write(terminal, "old viewport top\r\ncomposer");
    const anchor = new TerminalPromptScrollAnchor(terminal);
    const draft = "SCROLL_ANCHOR_VERIFY: Write 25 short numbered lines and do not use tools.";
    anchor.handleInput(`${draft}\r`);
    anchor.beginOutput();
    await write(terminal, `\r\nold content\r\nSCROLL_ANCHOR_VERIFY: Write 25. short numbered lines\r\nanswer 1\r\nanswer 2\r\nanswer 3\r\nanswer 4`);
    anchor.endOutput();

    expect(terminal.buffer.active.getLine(terminal.buffer.active.viewportY)?.translateToString(true))
      .toContain("SCROLL_ANCHOR_VERIFY");
    anchor.dispose();
    terminal.dispose();
  });

  it("does not anchor empty Enter presses, navigation, or pasted line breaks", async () => {
    const terminal = new Terminal({ allowProposedApi: true, cols: 80, rows: 4, scrollback: 100 });
    await write(terminal, "one\r\ntwo\r\nthree");
    const anchor = new TerminalPromptScrollAnchor(terminal);

    anchor.handleInput("\x1b[A");
    anchor.handleInput("\r");
    anchor.handleInput("\x1b[200~pasted\ntext\x1b[201~");
    anchor.beginOutput();
    await write(terminal, "\r\nfour\r\nfive\r\nsix");
    anchor.endOutput();

    expect(terminal.buffer.active.viewportY).toBe(terminal.buffer.active.baseY);
    anchor.dispose();
    terminal.dispose();
  });

  it("releases the prompt anchor when the user scrolls", async () => {
    const terminal = new Terminal({ allowProposedApi: true, cols: 80, rows: 4, scrollback: 100 });
    await write(terminal, "one\r\ntwo\r\nprompt");
    const anchor = new TerminalPromptScrollAnchor(terminal);
    anchor.handleInput("message\r");
    anchor.beginOutput();
    await write(terminal, "\r\nanswer 1\r\nanswer 2\r\nanswer 3\r\nanswer 4");
    anchor.endOutput();
    anchor.handleUserInteraction();
    terminal.scrollToBottom();

    anchor.beginOutput();
    await write(terminal, "\r\nanswer 5");
    anchor.endOutput();

    expect(terminal.buffer.active.viewportY).toBe(terminal.buffer.active.baseY);
    anchor.dispose();
    terminal.dispose();
  });
});
