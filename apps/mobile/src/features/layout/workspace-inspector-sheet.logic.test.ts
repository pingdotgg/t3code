import { expect, it } from "vite-plus/test";

import { workspaceInspectorSheetDetents } from "./workspace-inspector-sheet.logic";

const missionContent = {
  active: "mission",
  panes: [{ key: "mission", render: () => null }],
};
const filesContent = {
  active: "files",
  panes: [{ key: "files", render: () => null }],
};

it("uses one large detent for the Bot mission sheet on Android", () => {
  expect(workspaceInspectorSheetDetents(missionContent, "android")).toEqual([0.9]);
  expect(workspaceInspectorSheetDetents(missionContent, "ios")).toEqual([0.6, 1]);
  expect(workspaceInspectorSheetDetents(filesContent, "android")).toEqual([0.6, 0.95]);
  expect(workspaceInspectorSheetDetents(undefined, "android")).toEqual([0.6, 0.95]);
});

it("matches the mission pane by active key or mounted pane key", () => {
  expect(
    workspaceInspectorSheetDetents(
      { active: "files", panes: [{ key: "mission", render: () => null }] },
      "android",
    ),
  ).toEqual([0.9]);
});
