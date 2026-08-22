import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AgentDefinition } from "../contract/types";
import {
  keepMentionOptionVisible,
  MentionMenu,
  type MentionMenuState,
} from "./MentionMenu";

const candidates: AgentDefinition[] = ["Harvey", "Marvin", "Wendy"].map((name, index) => ({
  id: `agent-${index}`,
  name,
  instructions: "",
  provider: "codex",
  model: "gpt-5.6-luna",
  colorHex: "#aabbcc",
  createdAt: index,
  updatedAt: index,
}));

function menu(overrides: Partial<MentionMenuState> = {}): MentionMenuState {
  return {
    open: true,
    candidates,
    activeIndex: 0,
    refresh: vi.fn(),
    complete: vi.fn(),
    onKeyDown: vi.fn(() => false),
    dismiss: vi.fn(),
    ...overrides,
  };
}

describe("MentionMenu", () => {
  it("renders every agent in an independently scrolling command list", () => {
    const markup = renderToStaticMarkup(<MentionMenu menu={menu()} />);

    expect(markup).toContain("h-auto!");
    expect(markup).toContain("max-h-96");
    expect(markup).toContain("max-h-80");
    expect(markup).toContain("overscroll-contain");
    expect(markup.match(/data-slot="command-item"/g)).toHaveLength(3);
    expect(markup.match(/data-mention-index=/g)).toHaveLength(3);
    expect(markup).toContain("Harvey");
    expect(markup).toContain("Marvin");
    expect(markup).toContain("Wendy");
  });

  it("scrolls the list viewport to reveal an option below it", () => {
    const list = {
      scrollTop: 20,
      getBoundingClientRect: () => ({ top: 100, bottom: 220 }),
    } as HTMLElement;
    const selected = {
      getBoundingClientRect: () => ({ top: 225, bottom: 260 }),
    } as HTMLElement;

    keepMentionOptionVisible(list, selected);

    expect(list.scrollTop).toBe(60);
  });
});
