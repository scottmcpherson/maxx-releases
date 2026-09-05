import { describe, expect, it } from "vitest";
import {
  MAXX_PROTOCOL_VERSION,
  isProtectedHost,
  parseEndpoint,
  parsePairingPayload,
} from "./pairingPayload";

const invitation = {
  kind: "maxx-mobile-pairing",
  version: 1,
  protocolVersion: MAXX_PROTOCOL_VERSION,
  host: { id: "host-1", name: "Studio Mac", address: "studio.tailnet.ts.net:7422" },
  pairing: {
    code: "ABCD-EFGH",
    expiresAt: 2_000,
    capabilities: ["workspace-read", "workspace-write", "agent-run", "voice-control"],
  },
};

describe("mobile pairing payload", () => {
  it("accepts a current invitation for a Tailscale endpoint", () => {
    expect(parsePairingPayload(JSON.stringify(invitation), 1_000)).toEqual({ ok: true, payload: invitation });
  });

  it("rejects expired and public-network invitations", () => {
    expect(parsePairingPayload(JSON.stringify(invitation), 2_000)).toMatchObject({ ok: false });
    expect(parsePairingPayload(JSON.stringify({
      ...invitation,
      host: { ...invitation.host, address: "example.com:7422" },
    }), 1_000)).toMatchObject({ ok: false });
  });

  it("rejects codes that do not grant the mobile capability set", () => {
    expect(parsePairingPayload(JSON.stringify({
      ...invitation,
      pairing: { ...invitation.pairing, capabilities: ["workspace-read"] },
    }), 1_000)).toEqual({ ok: false, error: "This pairing code does not grant Maxx Mobile access." });
  });

  it("parses Tailscale IPv4 and IPv6 without widening network scope", () => {
    expect(parseEndpoint("100.90.1.2")).toEqual({ host: "100.90.1.2", port: 7422, address: "100.90.1.2:7422" });
    expect(parseEndpoint("[fd7a:115c:a1e0::1]:9000")).toEqual({ host: "fd7a:115c:a1e0::1", port: 9000, address: "[fd7a:115c:a1e0::1]:9000" });
    expect(isProtectedHost("192.168.1.2")).toBe(false);
    expect(() => parseEndpoint("8.8.8.8:7422")).toThrow(/Tailscale/u);
  });
});

it("rejects control characters and malformed protected-looking addresses", () => {
  for (const address of ["203.0.113.10\0.ts.net:7422", "host\n.ts.net", "a..ts.net", "-a.ts.net", "127.999.1.1", "fd7a:115c:a1e0:garbage", "host.ts.net:0x1234"]) {
    expect(() => parseEndpoint(address)).toThrow();
  }
});
