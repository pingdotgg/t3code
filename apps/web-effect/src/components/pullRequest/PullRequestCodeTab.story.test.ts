import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { it } from "@effect/vitest";
import { Story } from "effect/ui/testing";

import {
  LoadPullRequestDiff,
  PullRequestCodeTab,
  PullRequestCodeTabEvents,
  PullRequestCodeTabMessage,
} from "./PullRequestCodeTab.ts";
import { PullRequestDetailPanelMessage } from "./pullRequestDetailSchema.ts";
import { ReviewThreadId } from "./pullRequestWrites.ts";

it("what a conversation card under a line sends goes to the panel that holds its state", () => {
  const s = Story.start(PullRequestCodeTab, {
    reference: {
      environmentId: EnvironmentId.make("memory"),
      projectId: ProjectId.make("proj-1"),
      host: "github.com",
      repository: "pingdotgg/t3code",
      number: 142,
    },
    theme: "dark",
    headSha: null,
    commits: [],
    reviewThreads: [],
    pendingComments: [],
    canInlineComment: true,
    canRangeComment: false,
    canMarkViewed: false,
  });
  s.keepPending(LoadPullRequestDiff);
  const reply = PullRequestDetailPanelMessage.PressedReply({
    threadId: ReviewThreadId.make("rt-1"),
  });
  s.send(PullRequestCodeTabMessage.ForwardedToPanel({ message: reply })).emitted(
    PullRequestCodeTabEvents.ForwardedToPanel({ message: reply }),
  );
});
