import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ComputerUseStatus } from "../contract/types";
import {
  ComputerUsePermissionSetup,
  nextComputerUsePermission,
} from "./ComputerUsePermissionSetup";

function status(accessibility: boolean, screenRecording: boolean): ComputerUseStatus {
  return {
    supported: true,
    enabled: true,
    running: accessibility && screenRecording,
    permissions: { accessibility, screenRecording },
  };
}

const handlers = {
  onRequestPermission: () => undefined,
  onRelaunch: () => undefined,
  onTest: () => undefined,
};

describe("ComputerUsePermissionSetup", () => {
  it("guides permissions in macOS dependency order", () => {
    expect(nextComputerUsePermission(status(false, false))).toBe("accessibility");
    expect(nextComputerUsePermission(status(true, false))).toBe("screenRecording");
    expect(nextComputerUsePermission(status(true, true))).toBeNull();

    const markup = renderToStaticMarkup(
      <ComputerUsePermissionSetup
        status={status(false, false)}
        busyPermission={null}
        checking={false}
        testResult={null}
        {...handlers}
      />,
    );

    expect(markup).toContain("Finish Computer Use setup");
    expect(markup).toContain("0 of 2");
    expect(markup).toContain("Set Up Accessibility");
    expect(markup).toContain("Complete Accessibility first");
    expect(markup).not.toContain("draggable");
    expect(markup).not.toContain("Show in Finder");
  });

  it("shows a live readiness check after both permissions are granted", () => {
    const markup = renderToStaticMarkup(
      <ComputerUsePermissionSetup
        status={status(true, true)}
        busyPermission={null}
        checking={false}
        testResult={{ ok: true, message: "Maxx can see and control your Mac." }}
        {...handlers}
      />,
    );

    expect(markup).toContain("Computer Use is ready");
    expect(markup).toContain("2 of 2");
    expect(markup).toContain("Check Computer Use");
    expect(markup).toContain("Maxx can see and control your Mac.");
  });
});
