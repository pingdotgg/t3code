import { describe, expect, it } from "@effect/vitest";

import { buildCatalog } from "./DesignCatalogIndex.ts";
import { fixtureCatalog, rawIndex } from "./DesignCatalogFixtures.testkit.ts";

describe("DesignCatalog index", () => {
  const catalog = fixtureCatalog();

  it("keeps every section and skips records without a reference code", () => {
    expect(catalog.entries.map((entry) => [entry.kind, entry.code])).toEqual([
      ["shot", "1000000001"],
      ["shot", "1000000002"],
      ["shot", "1000000003"],
      ["shot", "1000000004"],
      ["appsite", "2000000001"],
      ["motion", "3000000001"],
    ]);
  });

  it("keeps source ids as strings with their leading zeros", () => {
    expect(catalog.entries[0]?.source).toBe("0393");
    expect(catalog.entries.find((entry) => entry.kind === "appsite")?.source).toBe("097");
  });

  it("reads tags, pattern groups and media", () => {
    const first = catalog.entries[0]!;
    expect(first.tags).toEqual([
      "Drag",
      "Tap",
      "Bottom Sheet",
      "Paywall",
      "Spring Physics",
      "Card",
    ]);
    expect(first.groups?.patterns).toEqual(["Bottom Sheet", "Paywall"]);
    expect(first.poster).toBe("by-app/Orbit/shots/0393-orbit-plan-sheet-expand/image-0.png");
    expect(first.video).toBe("by-app/Orbit/shots/0393-orbit-plan-sheet-expand/video.mp4");
    expect(first.sourceVideo).toBe("https://cdn.example.test/main.mp4");
    expect([first.width, first.height, first.seconds]).toEqual([1080, 1920, 6.5]);
    const motion = catalog.entries.find((entry) => entry.kind === "motion")!;
    expect(motion.tags).toEqual(["3D", "Identity"]);
    expect(motion.video).toBeUndefined();
  });

  it("resolves each entry's guide from the guide index, else the standard path", () => {
    expect(catalog.entries[0]?.guide).toBe("guides/references/1000000001/DESIGN.md");
    expect(catalog.entries[1]?.guide).toBe("guides/references/1000000002/DESIGN.md");
  });

  it("lists apps from the guide index, with record data where there is some", () => {
    const names = catalog.apps.map((app) => app.name).toSorted();
    expect(names).toEqual(["Air India", "Orbit", "Pebble"]);
    expect(catalog.apps.find((app) => app.name === "Orbit")).toMatchObject({
      category: "Finance",
      code: "4000000001",
      guide: "guides/apps/orbit-aaaa1111/DESIGN.md",
    });
    expect(catalog.apps.find((app) => app.name === "Air India")).toEqual({
      name: "Air India",
      guide: "guides/apps/air-india-cccc3333/DESIGN.md",
    });
  });

  it("builds an empty catalog from index files that are not the expected shape", () => {
    const empty = buildCatalog(
      { shots: "x", appsites: null, motion: {}, apps: 3, guides: [] },
      { revision: "main", fetchedAt: 1 },
    );
    expect(empty.entries).toEqual([]);
    expect(empty.apps).toEqual([]);
    expect(rawIndex.shots).toBeDefined();
  });
});
