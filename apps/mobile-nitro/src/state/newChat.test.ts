import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

vi.mock("../platform/native.ts", () => ({ randomUUID: () => crypto.randomUUID() }));
vi.mock("../features/modelPicker/modelOptions.ts", () => ({}));
vi.mock("../features/notifications/pushRegistration.ts", () => ({}));
vi.mock("../i18n/messages.ts", () => ({ m: String }));
vi.mock("./preferences.ts", () => ({}));
vi.mock("./server.ts", () => ({}));
vi.mock("./reviewComments.ts", () => ({}));
vi.mock("./threadOutbox.ts", () => ({}));
vi.mock("./threads.ts", () => ({}));

import { beginNewChatFromPullRequest, newChatDraftAtom, updateNewChat } from "./newChat.ts";
import { appAtomRegistry } from "./registry.ts";

it("drops the pull request when the draft switches to the current checkout", () => {
  beginNewChatFromPullRequest({
    environmentId: EnvironmentId.make("env"),
    projectId: ProjectId.make("project"),
    pullRequestReference: "https://github.com/acme/repo/pull/123",
  });

  updateNewChat({ workspaceMode: "local" });

  const draft = appAtomRegistry.get(newChatDraftAtom);
  expect(draft?.workspaceMode).toBe("local");
  expect(draft?.pullRequestReference).toBeUndefined();
});
