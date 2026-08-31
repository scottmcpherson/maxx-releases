import { describe, expect, it } from "vitest";
import {
  applyTheme,
  DEFAULT_THEME_ID,
  loadThemeID,
  persistThemeID,
  THEMES,
  themeByID,
} from "./themes";

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
}

describe("themes", () => {
  it("keeps the complete theme catalog in one definition file", () => {
    expect(THEMES.map((theme) => [theme.id, theme.name])).toEqual([
      ["falcon9", "Falcon9"],
      ["miami-vibes", "MiamiVibes"],
    ]);
    expect(Object.keys(themeByID("miami-vibes").cssVariables).sort()).toEqual(
      Object.keys(themeByID("falcon9").cssVariables).sort(),
    );
  });

  it("persists and restores a valid selection", () => {
    const storage = memoryStorage();
    expect(loadThemeID(storage)).toBe(DEFAULT_THEME_ID);
    persistThemeID("miami-vibes", storage);
    expect(loadThemeID(storage)).toBe("miami-vibes");
  });

  it("falls back safely when storage is corrupt or names a removed theme", () => {
    const storage = memoryStorage();
    storage.setItem("maxx.appearance-theme.v1", "not-json");
    expect(loadThemeID(storage)).toBe(DEFAULT_THEME_ID);
    storage.setItem("maxx.appearance-theme.v1", JSON.stringify({ version: 1, id: "unknown" }));
    expect(loadThemeID(storage)).toBe(DEFAULT_THEME_ID);
  });

  it("applies every palette variable immediately to the document root", () => {
    const values = new Map<string, string>();
    const root = {
      dataset: {} as DOMStringMap,
      style: { setProperty: (property: string, value: string) => values.set(property, value) },
    } as unknown as HTMLElement;

    expect(applyTheme("miami-vibes", root)).toBe("miami-vibes");
    expect(root.dataset.theme).toBe("miami-vibes");
    expect(values.get("--background")).toBe("#1B2535");
    expect(values.get("--primary")).toBe("#FF5C8A");
    expect(values.get("--success")).toBe("#00ACC1");
    expect(values.get("--warning")).toBe("#FFF066");
  });
});
