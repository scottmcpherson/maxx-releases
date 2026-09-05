import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ProviderProfile, ProviderUpdateStatus } from "../contract/types";
import { ProviderUpdateActionView } from "./ProviderUpdateAction";

const profile: ProviderProfile = {
  id: "codex-default",
  provider: "codex",
  displayName: "Codex",
  environment: {},
  colorHex: "#ffffff",
  isEnabled: true,
  hiddenModels: [],
};

function render(status: ProviderUpdateStatus) {
  return renderToStaticMarkup(
    <ProviderUpdateActionView
      profile={profile}
      status={status}
      checking={false}
      updating={false}
      onUpdate={vi.fn()}
    />,
  );
}

describe("ProviderUpdateActionView", () => {
  it("shows a compact update action with the version range", () => {
    const markup = render({
      profileID: profile.id,
      state: "available",
      currentVersion: "0.147.0",
      latestVersion: "0.153.2",
      message: "An update is available.",
    });

    expect(markup).toContain('aria-label="Update Codex from 0.147.0 to 0.153.2"');
  });

  it("leaves the action slot empty when current", () => {
    const markup = render({
      profileID: profile.id,
      state: "upToDate",
      currentVersion: "0.153.2",
      latestVersion: "0.153.2",
      message: "This harness is up to date.",
    });

    expect(markup).not.toContain("Update Codex");
    expect(markup).not.toContain("update check failed");
  });

  it("does not show an update action when safe detection is unavailable", () => {
    const markup = render({
      profileID: profile.id,
      state: "unavailable",
      currentVersion: "0.153.2",
      message: "This harness does not expose a read-only update check.",
    });

    expect(markup).not.toContain("Update Codex");
    expect(markup).not.toContain("update check failed");
  });
});
