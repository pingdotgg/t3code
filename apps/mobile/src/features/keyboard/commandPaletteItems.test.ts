import { describe, expect, it } from "vite-plus/test";

import { filterCommandPaletteItems, type CommandPaletteItem } from "./commandPaletteItems";

const NOW = Date.UTC(2026, 9, 23);

function item(
  key: string,
  title: string,
  kind: CommandPaletteItem["kind"],
  searchTerms: string[] = [],
): CommandPaletteItem {
  return {
    key,
    title,
    kind,
    searchTerms,
    ...(kind === "thread" ? { threadSearch: { title, activityAt: NOW } } : {}),
    run: () => {},
  };
}

const items = [
  item("new", "New thread in…", "action", ["project", "create"]),
  item("settings", "Open settings", "action", ["preferences"]),
  item("project", "Mobile app", "project", ["/workspaces/mobile", "new thread"]),
  item("siva:one", "Keyboard shortcuts", "thread"),
  item("mac:one", "Mobile app layout", "thread"),
];
const keys = (results: ReadonlyArray<{ readonly key: string }>) =>
  results.map((entry) => entry.key);

describe("filterCommandPaletteItems", () => {
  it("ranks like the web palette, whole words first, with every token required", () => {
    // A thread active today outranks a project that matches as well, but not
    // one whose whole name was typed.
    expect(keys(filterCommandPaletteItems(items, "mobile", [], NOW))).toEqual([
      "mac:one",
      "project",
    ]);
    expect(keys(filterCommandPaletteItems(items, " MOBILE app ", [], NOW))).toEqual([
      "project",
      "mac:one",
    ]);
    expect(keys(filterCommandPaletteItems(items, "keyboard short", [], NOW))).toEqual(["siva:one"]);
  });

  it("finds a dictated name by dropping its period only when nothing holds it", () => {
    const project = (name: string) => item(name, name, "project", [`/work/${name}`]);
    const thread = item("upgrade", "Node upgrade", "thread");
    const found = (query: string, names: ReadonlyArray<string>) =>
      keys(filterCommandPaletteItems([...names.map(project), thread], query, [], NOW));

    expect(found("Acme OS.", ["acme-os"])).toEqual(["acme-os"]);
    // The thread matches only without the period, so it takes no project's place.
    const dotted = ["node.js", "node.dev", "node.app", "node.io"];
    expect(found("node.", [...dotted, "node-api"])).toEqual(dotted);
    expect(found("node", dotted)).toContain("upgrade");

    // A message holds the period: the thread stays a message row and the project still shows.
    const titled = item("acme-thread", "Acme OS", "thread");
    const withMessage = filterCommandPaletteItems(
      [project("acme-os"), titled],
      "Acme OS.",
      ["acme-thread"],
      NOW,
      new Map([["acme-thread", { quality: 1.25 }]]),
    );
    expect(withMessage.map((entry) => [entry.key, entry.fromMessages ?? false])).toEqual([
      ["acme-thread", true],
      ["acme-os", false],
    ]);
  });
});
