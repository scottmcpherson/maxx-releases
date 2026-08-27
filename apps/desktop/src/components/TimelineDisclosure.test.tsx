import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TimelineDisclosure } from "./TimelineDisclosure";

describe("TimelineDisclosure", () => {
  it("puts the reasoning icon on the left and the collapsed chevron on the right", () => {
    const markup = renderToStaticMarkup(
      <TimelineDisclosure
        summary="Thought briefly"
        leadingIcon={<span data-test-icon="reasoning" />}
      >
        <p>Private reasoning</p>
      </TimelineDisclosure>,
    );

    expect(markup).toContain("Thought briefly");
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).toContain('data-slot="collapsible-trigger"');
    expect(markup.indexOf('data-test-icon="reasoning"')).toBeLessThan(markup.indexOf("Thought briefly"));
    expect(markup.indexOf("Thought briefly")).toBeLessThan(markup.indexOf('data-disclosure-chevron="trailing"'));
    expect(markup).toContain("group-hover:opacity-100");
    expect(markup).toContain("group-data-panel-open:opacity-100");
    expect(markup).not.toContain("px-2");
    expect(markup).not.toContain("Private reasoning");
  });

  it("puts an activity icon on the left and reveals the trailing chevron on hover or expansion", () => {
    const markup = renderToStaticMarkup(
      <TimelineDisclosure
        summary="Ran commands"
        leadingIcon={<span data-test-icon="command" />}
      >
        <p>git status --short</p>
      </TimelineDisclosure>,
    );

    expect(markup.indexOf('data-test-icon="command"')).toBeLessThan(markup.indexOf("Ran commands"));
    expect(markup.indexOf("Ran commands")).toBeLessThan(markup.indexOf('data-disclosure-chevron="trailing"'));
    expect(markup).toContain("opacity-0");
    expect(markup).toContain("group-hover:opacity-100");
    expect(markup).toContain("group-focus-visible:opacity-100");
    expect(markup).toContain("group-data-panel-open:opacity-100");
  });

  it("can be controlled open without hiding streamed content", () => {
    const markup = renderToStaticMarkup(
      <TimelineDisclosure summary="Run tests" open onOpenChange={() => undefined}>
        <pre>streamed output</pre>
      </TimelineDisclosure>,
    );

    expect(markup).toContain('aria-expanded="true"');
    expect(markup).toContain("streamed output");
  });
});
