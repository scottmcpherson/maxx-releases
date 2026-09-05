import { beforeEach, expect, it, vi } from "vitest";
const fixture = vi.hoisted(() => ({ size: 0, read: vi.fn(), close: vi.fn(), open: vi.fn() }));
vi.mock("expo-clipboard", () => ({}));
vi.mock("expo-document-picker", () => ({}));
vi.mock("expo-image-picker", () => ({}));
vi.mock("expo-file-system", () => ({ File: class {
  get size() { return fixture.size; }
  open() { fixture.open(); return { readBytes: fixture.read, close: fixture.close }; }
} }));
import { uploadAttachment } from "./attachments";
const client = { request: vi.fn(async () => ({ id: "attachment" })) };
beforeEach(() => { vi.clearAllMocks(); fixture.size = 3; fixture.read.mockReturnValue(new Uint8Array([1, 2, 3])); });
it("rejects large files before opening or reading them", async () => {
  fixture.size = 1024 * 1024 * 1024;
  await expect(uploadAttachment(client as never, { uri: "file:///large.mp4", name: "large.mp4", mimeType: "video/mp4" })).rejects.toThrow("20 MB");
  expect(fixture.open).not.toHaveBeenCalled(); expect(fixture.read).not.toHaveBeenCalled(); expect(client.request).not.toHaveBeenCalled();
});
it("bounds a growing file and always closes its handle", async () => {
  fixture.read.mockReturnValue(new Uint8Array(20 * 1024 * 1024 + 1));
  await expect(uploadAttachment(client as never, { uri: "file:///growing.mp4", name: "growing.mp4", mimeType: "video/mp4" })).rejects.toThrow("20 MB");
  expect(fixture.read).toHaveBeenCalledWith(20 * 1024 * 1024 + 1); expect(fixture.close).toHaveBeenCalledOnce(); expect(client.request).not.toHaveBeenCalled();
});
it("uploads ordinary attachments", async () => {
  await uploadAttachment(client as never, { uri: "file:///small.png", name: "small.png", mimeType: "image/png" });
  expect(client.request).toHaveBeenCalledWith("upload_media", { dataBase64: "AQID", mimeType: "image/png", displayName: "small.png" });
});
