import { describe, expect, it } from "@effect/vitest";

import { filterCommandPaletteItems, type CommandPaletteItem } from "./commandPaletteItems.ts";
import {
  dispatchHardwareKeyboardCommand,
  nextEnvironmentId,
  registerHardwareKeyboardCommand,
} from "./hardwareKeyboardCommands.logic.ts";
import { pickTriageEnvironment } from "@t3tools/client-runtime/state/triage-target";

describe("commandPaletteItems & hardwareKeyboardCommands & triageTarget", () => {
  const noop = () => {};
  const items: CommandPaletteItem[] = [
    { key: "settings", kind: "action", title: "Open settings", searchTerms: ["prefs"], run: noop },
    { key: "project:1", kind: "project", title: "t3code", searchTerms: ["/repo"], run: noop },
    { key: "thread:1", kind: "thread", title: "Fix voice input", searchTerms: [], run: noop },
  ];

  it("filters actions-only with > prefix and hides projects on empty query", () => {
    expect(filterCommandPaletteItems(items, "", []).map((item) => item.key)).toEqual([
      "settings",
      "thread:1",
    ]);
    expect(filterCommandPaletteItems(items, ">set", []).map((item) => item.key)).toEqual([
      "settings",
    ]);
    expect(filterCommandPaletteItems(items, "t3code", []).map((item) => item.key)).toEqual([
      "project:1",
    ]);
  });

  it("finds a dictated name by dropping its period only when nothing holds it", () => {
    const project = (name: string): CommandPaletteItem => ({
      key: name,
      kind: "project",
      title: name,
      searchTerms: [`/work/${name}`],
      run: noop,
    });
    const thread: CommandPaletteItem = {
      key: "upgrade",
      kind: "thread",
      title: "Node upgrade",
      searchTerms: [],
      threadSearch: { title: "Node upgrade", activityAt: 0 },
      run: noop,
    };
    const found = (query: string, names: ReadonlyArray<string>) =>
      filterCommandPaletteItems([...names.map(project), thread], query, [], 0).map(
        (item) => item.key,
      );

    expect(found("Acme OS.", ["acme-os"])).toEqual(["acme-os"]);
    // The thread matches only without the period, so it takes no project's place.
    const dotted = ["node.js", "node.dev", "node.app", "node.io"];
    expect(found("node.", [...dotted, "node-api"])).toEqual(dotted);
    expect(found("node", dotted)).toContain("upgrade");

    // A message holds the period: the thread stays a message row and the project still shows.
    const titled: CommandPaletteItem = {
      ...thread,
      key: "acme-thread",
      title: "Acme OS",
      threadSearch: { title: "Acme OS", activityAt: 0 },
    };
    const withMessage = filterCommandPaletteItems(
      [project("acme-os"), titled],
      "Acme OS.",
      ["acme-thread"],
      0,
      new Map([["acme-thread", { quality: 1.25 }]]),
    );
    expect(withMessage.map((entry) => [entry.key, entry.fromMessages ?? false])).toEqual([
      ["acme-thread", true],
      ["acme-os", false],
    ]);
  });

  it("cycles hosts and picks triage environments", () => {
    const envs = [{ environmentId: "a" }, { environmentId: "b" }];
    expect(nextEnvironmentId(envs, "a")).toBe("b");
    expect(nextEnvironmentId(envs, "b")).toBe("a");
    expect(nextEnvironmentId([{ environmentId: "a" }], "a")).toBeNull();

    expect(
      pickTriageEnvironment({
        onScreen: null,
        connected: ["env-1", "env-2"],
        supportsTriage: (id) => id === "env-2",
      }),
    ).toBe("env-2");
    expect(
      pickTriageEnvironment({
        onScreen: "env-1",
        connected: ["env-1", "env-2"],
        supportsTriage: () => true,
      }),
    ).toBe("env-1");

    const seen: string[] = [];
    const unregister = registerHardwareKeyboardCommand(["cycleHost"], (cmd) => {
      seen.push(cmd);
      return true;
    });
    expect(dispatchHardwareKeyboardCommand("cycleHost")).toBe(true);
    expect(seen).toEqual(["cycleHost"]);
    unregister();
    expect(dispatchHardwareKeyboardCommand("cycleHost")).toBe(false);
  });
});
