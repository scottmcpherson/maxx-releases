import { EventEmitter } from "node:events";
import { beforeEach, expect, it, vi } from "vitest";
const fixture = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("expo-crypto", () => ({}));
vi.mock("react-native-tcp-socket", () => ({ default: { createConnection: fixture.connect } }));
import { MaxxHostClient } from "./MaxxHostClient";
class Socket extends EventEmitter {
  remoteAddress = "203.0.113.10";
  write = vi.fn(); destroy = vi.fn();
}
beforeEach(() => vi.clearAllMocks());
it("rejects a Tailscale hostname resolving to public TCP before sending credentials", async () => {
  const socket = new Socket();
  fixture.connect.mockImplementation((_options, connected) => { queueMicrotask(connected); return socket; });
  await expect(MaxxHostClient.reconnect({ address: "evil.ts.net", credential: "synthetic-secret", clientId: "phone", clientName: "Phone" })).rejects.toThrow("outside Tailscale");
  expect(socket.write).not.toHaveBeenCalled(); expect(socket.destroy).toHaveBeenCalledOnce();
});
it("sends the handshake to a protected numeric peer", async () => {
  const socket = new Socket(); socket.remoteAddress = "100.64.1.1";
  fixture.connect.mockImplementation((_options, connected) => {
    queueMicrotask(() => { connected(); socket.emit("error", new Error("end fixture")); }); return socket;
  });
  await expect(MaxxHostClient.reconnect({ address: "mac.ts.net", credential: "synthetic-secret", clientId: "phone", clientName: "Phone" })).rejects.toThrow("end fixture");
  expect(socket.write).toHaveBeenCalledOnce();
});
