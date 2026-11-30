import { describe, expect, it } from "vite-plus/test";

import {
  joinSidebarRowLines,
  type SidebarRowItemId,
  type SidebarRowToken,
} from "./sidebarRowLayout";

let spacers = 0;
const line = (...ids: SidebarRowItemId[]): SidebarRowToken[] =>
  ids.map((id) => ({ id, form: null, key: id === "spacer" ? `spacer-${spacers++}` : id }));
const folderKeep = (token: SidebarRowToken) =>
  !["projectIcon", "projectName", "title", "time"].includes(token.id);
const ids = (tokens: ReadonlyArray<SidebarRowToken>) => tokens.map((token) => token.id);

describe("joinSidebarRowLines", () => {
  it("keeps a leading spacer that right-aligns the bottom line", () => {
    const joined = joinSidebarRowLines(
      [
        line("projectIcon", "projectName", "spacer", "time"),
        line("spacer", "terminals", "pullRequest", "issues", "agents"),
      ],
      folderKeep,
    );
    expect(ids(joined)).toEqual(["spacer", "terminals", "pullRequest", "issues", "agents"]);
  });

  it("drops a spacer whose neighbour the folder row draws itself", () => {
    const joined = joinSidebarRowLines(
      [line("projectIcon", "spacer", "terminals", "time"), line("environment", "pullRequest")],
      folderKeep,
    );
    expect(ids(joined)).toEqual(["terminals", "environment", "pullRequest"]);
  });
});
