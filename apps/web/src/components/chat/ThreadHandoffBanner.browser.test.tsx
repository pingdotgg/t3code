import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { useComposerDraftStore } from "../../composerDraftStore";
import { ThreadHandoffFollower } from "./ThreadHandoffBanner";

it("carries the unsent message to the machine the thread moved to", async () => {
  const here = scopeThreadRef(EnvironmentId.make("machine-a"), ThreadId.make("thread-a"));
  const there = scopeThreadRef(EnvironmentId.make("machine-b"), ThreadId.make("thread-b"));
  useComposerDraftStore.getState().setPrompt(here, "unsent message");

  await using screen = await render(
    <ThreadHandoffFollower
      shell={{
        environmentId: here.environmentId,
        id: here.threadId,
        handoff: {
          state: "departed",
          handoffId: "handoff-1",
          environmentId: there.environmentId,
          label: "Machine B",
          threadId: there.threadId,
        },
      }}
    />,
  );

  await vi.waitFor(() => {
    expect(screen.router?.state.location.pathname).toContain("thread-b");
  });
  expect(useComposerDraftStore.getState().getComposerDraft(there)?.prompt).toBe("unsent message");
});
