import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Story } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";

import { DiffPanelMessage, DiffPanelNoDeps } from "./DiffPanel.ts";

const props = {
  cwd: "/repo/codething-mvp",
  threadId: ThreadId.make("thread-diff"),
  turnCount: 1,
  environmentId: EnvironmentId.make("build-box"),
  timelineFiles: [],
  theme: "dark",
} as const;

const argsOf = (
  s: {
    readonly current: {
      readonly queryInfo: () => ReadonlyArray<{ readonly name: string; readonly args: unknown }>;
    };
  },
  name: string,
) => s.current.queryInfo().find((info) => info.name === name)?.args;

it("the commit list and base refs load for the panel's environment while their menus are open", () => {
  const s = Story.start(DiffPanelNoDeps, props);
  // The first diff read is not what this covers.
  for (const pending of s.current.pending) s.keepPending(pending.command);
  assert.isUndefined(argsOf(s, "commits"));
  assert.isUndefined(argsOf(s, "refs"));

  s.send(DiffPanelMessage.OpenedScopeMenu());
  assert.deepStrictEqual(argsOf(s, "commits"), {
    environmentId: props.environmentId,
    cwd: props.cwd,
    baseRef: "",
  });
  s.loaded("commits", [])
    .send(DiffPanelMessage.DismissedScopeMenu())
    .send(DiffPanelMessage.OpenedBasePicker());
  assert.isUndefined(argsOf(s, "commits"));
  assert.deepStrictEqual(argsOf(s, "refs"), {
    environmentId: props.environmentId,
    cwd: props.cwd,
  });
  s.loaded("refs", []);
});
