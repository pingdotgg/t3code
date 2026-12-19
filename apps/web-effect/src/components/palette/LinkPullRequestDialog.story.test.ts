import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import { Story } from "effect/ui/testing";

import {
  LinkPullRequestDialogMessage,
  LinkPullRequestDialogNoDeps,
  LinkThreadPullRequest,
} from "./LinkPullRequestDialog.ts";

it("editing the reference after a failed link clears the link's error", () => {
  const s = Story.start(LinkPullRequestDialogNoDeps, {
    thread: { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") },
    repositoryIdentity: null,
  });
  s.loaded("shell", { projects: [], threads: [] })
    .send(
      LinkPullRequestDialogMessage.UpdatedReference({
        value: "https://github.com/acme/demo-app/pull/7",
      }),
    )
    .send(LinkPullRequestDialogMessage.PressedLink())
    .resolve(
      LinkThreadPullRequest,
      LinkPullRequestDialogMessage.FailedLink({ message: "link failed" }),
    );
  assert.strictEqual(s.model.submitError, "link failed");
  s.send(
    LinkPullRequestDialogMessage.UpdatedReference({
      value: "https://github.com/acme/demo-app/pull/42",
    }),
  );
  assert.strictEqual(s.model.submitError, null);
});

it("asks the host for a preview only once typing settles on a reference, as apps/web (#53567)", () => {
  const url = "https://github.com/pingdotgg/t3code/pull/142";
  const s = Story.start(LinkPullRequestDialogNoDeps, {
    thread: { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") },
    repositoryIdentity: null,
    projectId: ProjectId.make("proj-1"),
  });
  s.loaded("shell", { projects: [], threads: [] }).send(
    LinkPullRequestDialogMessage.UpdatedReference({ value: url }),
  );
  const settling = () => s.subscriptions.some((key) => key.startsWith("settle-reference"));
  assert.isTrue(settling());
  s.subscription(
    s.subscriptions.find((key) => key.startsWith("settle-reference")) ?? "",
    LinkPullRequestDialogMessage.SettledReference({ url }),
  );
  assert.strictEqual(s.model.settledUrl, url);
  assert.isFalse(settling());
});
