import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import { Story } from "effect/ui/testing";

import { PullRequestDetailPanel, ReadPullRequestCommentDraft } from "./PullRequestDetailPanel.ts";
import {
  PullRequestDetailPanelEvents,
  PullRequestDetailPanelMessage,
} from "./pullRequestDetailSchema.ts";

const reference = {
  environmentId: EnvironmentId.make("memory"),
  projectId: ProjectId.make("proj-1"),
  host: "github.com",
  repository: "pingdotgg/t3code",
  number: 142,
};

it("a panel opened on Guide reads the activity only once another tab opens, as apps/web", () => {
  const s = Story.start(PullRequestDetailPanel, { reference, theme: "dark", initialTab: "guide" });
  const readsActivity = () =>
    s.queryInfo.find((query) => query.name === "activity")?.args !== undefined;
  s.keepPending(ReadPullRequestCommentDraft)
    .keepPending("detail")
    .keepPending("stack")
    .keepPending("linked")
    .keepPending("guides")
    .keepPending("config");
  assert.strictEqual(s.model.tab, "guide");
  assert.isFalse(readsActivity());
  s.send(PullRequestDetailPanelMessage.SelectedTab({ tab: "summary" })).emitted(
    PullRequestDetailPanelEvents.ChangedTab({ tab: "summary" }),
  );
  assert.isTrue(readsActivity());
  s.keepPending("activity");
  // Back on Guide, the read stays, as apps/web's mounted Summary keeps it.
  s.send(PullRequestDetailPanelMessage.SelectedTab({ tab: "guide" }));
  assert.isTrue(readsActivity());
});

it("resting on a tab that shows the activity reads it ahead of the press, as apps/web", () => {
  const s = Story.start(PullRequestDetailPanel, { reference, theme: "dark", initialTab: "guide" })
    .keepPending(ReadPullRequestCommentDraft)
    .keepPending("detail")
    .keepPending("stack")
    .keepPending("linked")
    .keepPending("guides")
    .keepPending("config");
  const prefetched = () =>
    s.pending
      .filter(({ command }) => command.name === "pullRequests/PrefetchPullRequestActivity")
      .map(({ command }) => command.args);
  s.send(PullRequestDetailPanelMessage.PointedAtTab({ tab: "guide" }));
  assert.deepStrictEqual(prefetched(), []);
  s.send(PullRequestDetailPanelMessage.PointedAtTab({ tab: "timeline" }));
  assert.deepStrictEqual(prefetched(), [{ reference }]);
});
