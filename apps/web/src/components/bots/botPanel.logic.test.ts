import { describe, expect, it } from "vite-plus/test";
import type { RightPanelSurface } from "../../rightPanelStore";
import { botPanelSurfaces } from "./botPanel.logic";

const preview: RightPanelSurface = { id: "browser:new", kind: "preview", resourceId: null };
const pullRequest = {
  id: "pull-request:p1:github.com:acme/app#12",
  kind: "pull-request",
  projectId: "p1",
  repository: "acme/app",
  number: 12,
} as RightPanelSurface;
const issue = {
  id: "issue:p1:github:acme/app#7",
  kind: "issue",
  projectId: "p1",
  tracker: "github",
  scope: "acme/app",
  key: "7",
} as RightPanelSurface;
const subagents = { id: "subagents", kind: "subagents" } as RightPanelSurface;
const terminal = { id: "terminal", kind: "terminal" } as unknown as RightPanelSurface;

describe("botPanelSurfaces", () => {
  it("keeps a GitHub pull request or issue opened from a bot conversation's link", () => {
    expect(botPanelSurfaces([pullRequest, issue], false).map((s) => s.kind)).toEqual([
      "pull-request",
      "issue",
    ]);
  });

  it("keeps the browser, and conversation tabs only while a conversation is open", () => {
    expect(botPanelSurfaces([preview, subagents], false).map((s) => s.kind)).toEqual(["preview"]);
    expect(botPanelSurfaces([preview, subagents], true).map((s) => s.kind)).toEqual([
      "preview",
      "subagents",
    ]);
  });

  it("drops surfaces that need a code workspace", () => {
    expect(botPanelSurfaces([terminal], true)).toEqual([]);
  });
});
