import { EnvironmentId, ThreadId } from "@t3tools/contracts";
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
  s.send(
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
