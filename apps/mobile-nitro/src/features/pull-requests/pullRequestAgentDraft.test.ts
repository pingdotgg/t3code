import { pullRequestAgentPrompt } from "@t3tools/client-runtime/pull-request-agent-tasks";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

vi.mock("../../platform/native.ts", () => ({
  t3Platform: () => ({ readCacheFile: async () => undefined, writeCacheFile: async () => {} }),
}));
vi.mock("../../state/registry.ts", () => ({ appAtomRegistry: AtomRegistry.make() }));
vi.mock("../thread/Composer.tsx", async () => {
  const { setComposerDraftText } = await import("../../state/composerDrafts.ts");
  return {
    queueComposerDraft: (ref: { environmentId: string; threadId: string }, text: string) =>
      setComposerDraftText(`${ref.environmentId}:${ref.threadId}`, text),
  };
});

const { readComposerDraft, setComposerDraftText } = await import("../../state/composerDrafts.ts");
const { queuePullRequestAgentPrompt } = await import("./pullRequestAgentDraft.ts");

it("adds a helper's prompt after the thread's unsent draft, swapping it on the next helper", () => {
  const terms = sourceControlClients.get("github").changeRequest;
  const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
  setComposerDraftText("env:thread", "My notes");

  queuePullRequestAgentPrompt(ref, "explain", terms);
  expect(readComposerDraft("env:thread").text).toBe(
    `My notes\n\n${pullRequestAgentPrompt("explain", terms)}`,
  );

  queuePullRequestAgentPrompt(ref, "feedback", terms);
  expect(readComposerDraft("env:thread").text).toBe(
    `My notes\n\n${pullRequestAgentPrompt("feedback", terms)}`,
  );
});
