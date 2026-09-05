import { beforeEach, expect, it, vi } from "vitest";
const fixture = vi.hoisted(() => ({ effects: [] as Array<() => unknown>, states: [] as unknown[], reconnect: vi.fn(), clear: vi.fn(async () => {}), saved: { profile: { hostId: "mac", address: "100.64.1.1:7422" }, credential: "fake" } }));
vi.mock("react", async (original) => ({ ...await original<object>(),
  useEffect: (effect: () => unknown) => { fixture.effects.push(effect); },
  useCallback: (fn: unknown) => fn,
  useMemo: (fn: () => unknown) => fn(),
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => [typeof initial === "function" ? initial() : initial, (next: unknown) => fixture.states.push(next)],
}));
vi.mock("expo-device", () => ({ deviceName: "fixture" }));
vi.mock("react-native", () => ({ AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) } }));
vi.mock("./MaxxHostClient", () => ({ MaxxHostClient: { reconnect: fixture.reconnect } }));
vi.mock("./secureStore", () => ({ deviceID: async () => "device", loadSavedConnection: async () => fixture.saved, clearSavedConnection: fixture.clear, saveConnection: vi.fn() }));
import { ConnectionProvider } from "./ConnectionProvider";
const drain = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
beforeEach(() => { fixture.effects.length = 0; fixture.states.length = 0; vi.clearAllMocks(); });
for (const result of ["success", "failure"]) it(`forget invalidates a pending reconnect ${result}`, async () => {
  let resolve!: (value: unknown) => void; let reject!: (error: Error) => void;
  fixture.reconnect.mockReturnValue(new Promise((yes, no) => { resolve = yes; reject = no; }));
  const element = ConnectionProvider({ children: null });
  const value = element.props.value;
  fixture.effects[0](); await drain();
  expect(fixture.reconnect).toHaveBeenCalledOnce();
  await value.forget();
  const client = { close: vi.fn(), request: vi.fn(), onEvent: vi.fn(), onClose: vi.fn() };
  if (result === "success") resolve({ client, hostId: "mac", hostName: "Mac", capabilities: ["workspace-read", "workspace-write", "agent-run", "voice-control"] });
  else reject(new Error("late failure"));
  await drain();
  expect(fixture.states.filter((state) => (state as { status?: string })?.status === "connected")).toHaveLength(0);
  expect(fixture.states.at(-1)).toEqual({ status: "unpaired" });
  if (result === "success") expect(client.close).toHaveBeenCalledOnce();
});
