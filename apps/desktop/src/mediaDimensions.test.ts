import { beforeEach, describe, expect, it } from "vitest";
import {
  mediaDimensionKey,
  mediaFrameStyle,
  pngDimensionsFromBase64,
  readMediaDimensions,
  rememberMediaDimensions,
  resetMediaDimensionsForTests,
} from "./mediaDimensions";

describe("media dimensions", () => {
  beforeEach(() => {
    resetMediaDimensionsForTests();
  });

  it("remembers intrinsic dimensions for a stable media identity", () => {
    const key = mediaDimensionKey("host", "project", "thread", "image.png");
    rememberMediaDimensions(key, { width: 1200, height: 800 });
    expect(readMediaDimensions(key)).toEqual({ width: 1200, height: 800 });
  });

  it("reserves a bounded aspect-ratio frame before and after decoding", () => {
    expect(mediaFrameStyle(null, 520)).toEqual({ width: "min(100%, 832px)", aspectRatio: "1.6" });
    expect(mediaFrameStyle({ width: 800, height: 1200 }, 520)).toEqual({
      width: "min(100%, 347px)",
      aspectRatio: `${2 / 3}`,
    });
  });

  it("ignores invalid dimensions", () => {
    rememberMediaDimensions("broken", { width: 0, height: 100 });
    expect(readMediaDimensions("broken")).toBeNull();
  });

  it("reads portrait PNG dimensions before the image is painted", () => {
    const header = new Uint8Array([
      137, 80, 78, 71, 13, 10, 26, 10,
      0, 0, 0, 13, 73, 72, 68, 82,
      0, 0, 1, 64, 0, 0, 3, 32,
    ]);
    expect(pngDimensionsFromBase64(Buffer.from(header).toString("base64"))).toEqual({
      width: 320,
      height: 800,
    });
    expect(pngDimensionsFromBase64("not-an-image")).toBeNull();
  });
});
