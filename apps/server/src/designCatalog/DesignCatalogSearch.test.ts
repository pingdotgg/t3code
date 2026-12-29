import { describe, expect, it } from "@effect/vitest";

import {
  findApp,
  findApps,
  listCategories,
  listTags,
  normalizeKey,
  pickPatterns,
  rankEntries,
} from "./DesignCatalogSearch.ts";
import { fixtureCatalog } from "./DesignCatalogFixtures.testkit.ts";

const catalog = fixtureCatalog();
const codes = (ranked: ReadonlyArray<{ readonly entry: { readonly code: string } }>) =>
  ranked.map(({ entry }) => entry.code);

describe("DesignCatalog search", () => {
  it("ranks by title, tag and description words", () => {
    expect(codes(rankEntries(catalog, { query: "bottom sheet expand" }))[0]).toBe("1000000001");
    expect(codes(rankEntries(catalog, { query: "swipe onboarding cards" }))[0]).toBe("1000000003");
  });

  it("matches a plural and a multi-word tag named whole", () => {
    expect(codes(rankEntries(catalog, { query: "I need a carousels" }))[0]).toBe("1000000003");
    expect(codes(rankEntries(catalog, { query: "pull to refresh on a feed" }))[0]).toBe(
      "1000000004",
    );
  });

  it("returns nothing for words the catalog does not have", () => {
    expect(rankEntries(catalog, { query: "zeppelin" })).toEqual([]);
  });

  it("filters by tag, pattern, app and category, ignoring case and spacing", () => {
    expect(codes(rankEntries(catalog, { tags: ["spring physics"] }))).toEqual([
      "1000000001",
      "1000000003",
    ]);
    expect(codes(rankEntries(catalog, { tags: ["Drag", "Fade"] }))).toEqual(["1000000002"]);
    expect(codes(rankEntries(catalog, { pattern: "bottomsheet" }))).toEqual([
      "1000000001",
      "1000000002",
    ]);
    expect(codes(rankEntries(catalog, { app: "peb" }))).toEqual(["1000000003", "2000000001"]);
    expect(codes(rankEntries(catalog, { category: "food & drink" }))).toEqual(["1000000004"]);
  });

  it("serves shots and app sites by default and motion only when asked", () => {
    expect(rankEntries(catalog, {}).map(({ entry }) => entry.kind)).not.toContain("motion");
    expect(codes(rankEntries(catalog, { kinds: ["motion"] }))).toEqual(["3000000001"]);
    expect(rankEntries(catalog, { kinds: ["shot", "appsite", "motion"] })).toHaveLength(6);
  });

  it("picks the closest match, then entries from other apps with different tags", () => {
    const picks = pickPatterns(catalog, "bottom sheet that drags and springs", 3);
    expect(picks[0]).toMatchObject({ role: "closest match" });
    expect(picks[0]?.entry.code).toBe("1000000001");
    const apps = picks.map((pick) => pick.entry.app);
    expect(new Set(apps).size).toBe(apps.length);
    expect(picks.slice(1).every((pick) => pick.role === "different angle")).toBe(true);
  });

  it("picks nothing for a task the catalog does not cover", () => {
    expect(pickPatterns(catalog, "zeppelin", 3)).toEqual([]);
  });

  it("counts tags with their groups, most used first", () => {
    const rows = listTags(catalog, {});
    expect(rows.find((row) => row.name === "Drag")).toEqual({
      group: "Gestures",
      name: "Drag",
      count: 2,
    });
    expect(rows.map((row) => row.count)).toEqual(
      rows.map((row) => row.count).toSorted((a, b) => b - a),
    );
    expect(listTags(catalog, { group: "patterns", query: "sheet" })).toEqual([
      { name: "Bottom Sheet", group: "Patterns", count: 2 },
    ]);
    expect(listTags(catalog, { group: "Motion" }).map((row) => row.name)).toEqual([
      "3D",
      "Identity",
    ]);
  });

  it("lists categories and apps", () => {
    expect(listCategories(catalog)[0]).toEqual({ name: "Finance", apps: 1, interactions: 2 });
    expect(findApps(catalog, { query: "orbit" })[0]?.app.name).toBe("Orbit");
    expect(findApps(catalog, { category: "Lifestyle" }).map((row) => row.interactions)).toEqual([
      2,
    ]);
    expect(findApp(catalog, "air india")?.name).toBe("Air India");
    expect(normalizeKey("Air-India!")).toBe("airindia");
  });
});
