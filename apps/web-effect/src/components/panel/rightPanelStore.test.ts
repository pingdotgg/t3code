import { assert, it } from "@effect/vitest";

import { applyPanelChange, savedPanelIn } from "./rightPanelStore.ts";

const KEY = "local:thread-1";
const OTHER = "local:thread-2";

// A thread's panel as apps/web's right-panel store saves it, with fields only apps/web writes.
const appsWebStore = {
  state: {
    byThreadKey: {
      [KEY]: {
        isOpen: true,
        maximized: true,
        proactiveDiffTurnId: "run-1",
        activeSurfaceId: "terminal:term-2",
        surfaces: [
          { id: "diff", kind: "diff" },
          {
            id: "terminal:term-1",
            kind: "terminal",
            resourceId: "term-1",
            terminalIds: ["term-1"],
            activeTerminalId: "term-1",
          },
          {
            id: "terminal:term-2",
            kind: "terminal",
            resourceId: "term-2",
            terminalIds: ["term-2", "term-3"],
            activeTerminalId: "term-3",
            splitDirection: "vertical",
          },
          { id: "thread:side-1", kind: "thread", threadId: "side-1" },
          {
            id: "workflow-run:run-9",
            kind: "workflow-run",
            environmentId: "local",
            runId: "run-9",
            title: "CI",
          },
        ],
      },
      [OTHER]: { isOpen: false, activeSurfaceId: null, surfaces: [] },
    },
    threadPanelVisibilityByThreadKey: {},
  },
  version: 17,
};

it("the panel's tabs round-trip through apps/web's store, keeping what only apps/web reads", () => {
  const saved = savedPanelIn(appsWebStore, KEY);
  assert.deepStrictEqual(
    saved?.surfaces.map((surface) => surface.id),
    ["diff", "terminal", "thread:side-1"],
  );
  assert.strictEqual(saved?.activeId, "terminal");
  assert.deepStrictEqual(saved?.terminals, {
    groups: [
      { terminalIds: ["term-1"], splitDirection: "horizontal" },
      { terminalIds: ["term-2", "term-3"], splitDirection: "vertical" },
    ],
    activeId: "term-3",
  });

  // A pop-out saves its tabs without the side chat it hides; the side chat stays saved.
  const next = applyPanelChange(appsWebStore, {
    _tag: "SetTabs",
    key: KEY,
    surfaces: [
      { id: "terminal", kind: "terminal", path: "", revealLine: 0 },
      { id: "file:README.md", kind: "file", path: "README.md", revealLine: 4 },
    ],
    activeId: "file:README.md",
    keepConversations: true,
  });
  const entry = (next.state as { byThreadKey: Record<string, Record<string, unknown>> })
    .byThreadKey[KEY]!;
  assert.include(entry, { isOpen: true, maximized: true, proactiveDiffTurnId: "run-1" });
  assert.deepStrictEqual(
    (entry.surfaces as ReadonlyArray<{ id: string }>).map((surface) => surface.id),
    ["terminal:term-1", "terminal:term-2", "file:README.md", "thread:side-1", "workflow-run:run-9"],
  );
  assert.deepInclude(entry.surfaces as ReadonlyArray<unknown>, {
    id: "file:README.md",
    kind: "file",
    relativePath: "README.md",
    revealLine: 4,
    revealRequestId: 0,
  });
  assert.strictEqual(entry.activeSurfaceId, "file:README.md");
});

it("the panel's terminals save as apps/web's terminal surfaces, in place, the front one following", () => {
  const next = applyPanelChange(appsWebStore, {
    _tag: "SetTerminals",
    key: KEY,
    groups: [
      { terminalIds: ["term-1", "term-4"], splitDirection: "horizontal" },
      { terminalIds: ["term-2"], splitDirection: "vertical" },
    ],
    activeId: "term-4",
  });
  const entry = (next.state as { byThreadKey: Record<string, Record<string, unknown>> })
    .byThreadKey[KEY]!;
  assert.deepStrictEqual(entry.surfaces, [
    { id: "diff", kind: "diff" },
    {
      id: "terminal:term-1",
      kind: "terminal",
      resourceId: "term-1",
      terminalIds: ["term-1", "term-4"],
      activeTerminalId: "term-4",
    },
    {
      id: "terminal:term-2",
      kind: "terminal",
      resourceId: "term-2",
      terminalIds: ["term-2"],
      activeTerminalId: "term-2",
      splitDirection: "vertical",
    },
    { id: "thread:side-1", kind: "thread", threadId: "side-1" },
    {
      id: "workflow-run:run-9",
      kind: "workflow-run",
      environmentId: "local",
      runId: "run-9",
      title: "CI",
    },
  ]);
  assert.strictEqual(entry.activeSurfaceId, "terminal:term-1");
  assert.deepStrictEqual(savedPanelIn(next, KEY)?.terminals?.activeId, "term-4");
});
