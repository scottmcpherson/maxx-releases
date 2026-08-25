import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { createDiagnosticOutput } from "./diagnostic-output";

function fakeStream(write: NodeJS.WritableStream["write"]): NodeJS.WritableStream {
  const stream = new EventEmitter() as NodeJS.WritableStream;
  stream.write = write;
  return stream;
}

describe("createDiagnosticOutput", () => {
  it("writes ordinary diagnostic output", () => {
    const write = vi.fn(() => true) as unknown as NodeJS.WritableStream["write"];
    const output = createDiagnosticOutput(fakeStream(write));

    expect(output.write("hello\n")).toBe(true);
    expect(write).toHaveBeenCalledWith("hello\n", expect.any(Function));
    expect(output.writable).toBe(true);
  });

  it("turns a synchronous disconnected-stream failure into a disabled logger", () => {
    const error = Object.assign(new Error("write EIO"), { code: "EIO" });
    const output = createDiagnosticOutput(fakeStream((() => { throw error; }) as NodeJS.WritableStream["write"]));

    expect(() => output.write("telemetry\n")).not.toThrow();
    expect(output.writable).toBe(false);
    expect(output.lastError).toBe(error);
    expect(output.write("ignored\n")).toBe(false);
  });

  it("handles asynchronous write and stream errors without throwing", () => {
    const stream = fakeStream(((value: unknown, callback?: (error?: Error | null) => void) => {
      void value;
      callback?.(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      return false;
    }) as NodeJS.WritableStream["write"]);
    const output = createDiagnosticOutput(stream);

    expect(() => output.write("telemetry\n")).not.toThrow();
    expect(output.writable).toBe(false);

    const streamError = fakeStream((() => true) as NodeJS.WritableStream["write"]);
    const second = createDiagnosticOutput(streamError);
    expect(() => streamError.emit("error", Object.assign(new Error("stream EIO"), { code: "EIO" }))).not.toThrow();
    expect(second.writable).toBe(false);
  });
});
