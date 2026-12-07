import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const { enqueueNewChat } = vi.hoisted(() => ({
  enqueueNewChat: vi.fn(async (_chat: { readonly pullRequestReference?: string }) => ({
    _tag: "Queued" as const,
  })),
}));

vi.mock("../platform/native.ts", () => ({ randomUUID: () => "thread" }));
vi.mock("../features/modelPicker/modelOptions.ts", () => ({}));
vi.mock("../features/notifications/pushRegistration.ts", () => ({
  armLiveActivityForLocalWork: () => {},
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: <A, B = A>(atom: Atom.Atom<A>, select?: (value: A) => B) => {
    const value = appAtomRegistry.get(atom);
    return select === undefined ? value : select(value);
  },
}));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useMemo: <A>(make: () => A) => make(),
}));
vi.mock("../i18n/messages.ts", () => ({ m: String, useMessages: () => String }));
vi.mock("./preferences.ts", () => ({
  preferencesAtom: Atom.make({
    useLastProjectForNewThreads: false,
    projectGroupingMode: "project",
  }),
  readPreferences: () => ({ useLastProjectForNewThreads: false, lastThreadProject: null }),
  savePreferences: async () => {},
}));
vi.mock("./environments.ts", () => ({
  environmentCatalog: { catalogValueAtom: Atom.make(() => ({ entries: new Map([[env, {}]]) })) },
}));
vi.mock("./filesystem.ts", () => ({ filesystemEnvironment: {} }));
vi.mock("./server.ts", () => ({
  serverEnvironment: { configValueAtom: () => Atom.make(null) },
  useEnvironmentScope: () => false,
}));
vi.mock("./reviewComments.ts", () => ({
  takeReviewComments: (_key: unknown, text: string) => ({ text, restore: () => {} }),
}));
vi.mock("./threadOutbox.ts", () => ({ enqueueNewChat }));
vi.mock("./threadList.ts", () => ({
  workspaceConnections: {
    environmentsAtom: Atom.make(() => [
      { environmentId: env, isEnabled: true, connectionState: "offline", environmentLabel: "Host" },
    ]),
  },
}));
vi.mock("./threads.ts", () => ({
  composerSettingsAtom: () =>
    Atom.make({ modelSelection: { instanceId: "codex", model: "gpt-5" } }),
  environmentThreadShells: { navigationThreadShellsAtom: Atom.make([]) },
  environmentProjects: {
    projectsAtom: Atom.make(() => [project]),
    projectAtom: () => Atom.make(project),
  },
}));
vi.mock("./vcs.ts", () => ({
  vcsEnvironment: { listRefs: () => Atom.make(AsyncResult.initial()) },
}));

import { useNewChatContext } from "../features/newChat/newChatContext.ts";
import {
  beginNewChatFromPullRequest,
  newChatDraftAtom,
  startNewChat,
  updateNewChat,
} from "./newChat.ts";
import { appAtomRegistry } from "./registry.ts";

const pullRequestReference = "https://github.com/acme/repo/pull/123";
const env = EnvironmentId.make("env");
const project = {
  id: ProjectId.make("project"),
  environmentId: env,
  title: "Project",
  workspaceRoot: "/repo",
  scripts: [],
};

beforeEach(() => {
  enqueueNewChat.mockClear();
  beginNewChatFromPullRequest({
    environmentId: env,
    projectId: project.id,
    pullRequestReference,
  });
});

const send = (overrides: { readonly isGitRepo?: boolean } = {}) => {
  const draft = appAtomRegistry.get(newChatDraftAtom);
  if (draft === null) throw new Error("no draft");
  return startNewChat({
    draft: { ...draft, threadId: ThreadId.make("thread") },
    text: "hello",
    attachments: [],
    currentBranch: "main",
    isGitRepo: overrides.isGitRepo ?? true,
    tracksGitRepositories: false,
  });
};

it("starts a pull request chat switched to the current checkout without the pull request", async () => {
  updateNewChat({ workspaceMode: "local" });
  await send();
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({ workspaceMode: "local" });
  expect(enqueueNewChat.mock.calls[0]?.[0].pullRequestReference).toBeUndefined();
});

it("keeps the pull request when the draft switches back to a new worktree", async () => {
  updateNewChat({ workspaceMode: "local" });
  updateNewChat({ workspaceMode: "worktree" });
  await send();
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({
    workspaceMode: "worktree",
    pullRequestReference,
  });
});

it("drops the pull request when the project cannot take a worktree", async () => {
  await send({ isGitRepo: false });
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({ workspaceMode: "local" });
  expect(enqueueNewChat.mock.calls[0]?.[0].pullRequestReference).toBeUndefined();
});

it("keeps a new PR chat in its worktree while the host is offline and refs are unread", () => {
  const draft = appAtomRegistry.get(newChatDraftAtom);
  if (draft === null) throw new Error("no draft");
  expect(useNewChatContext(draft).workspaceMode).toBe("worktree");
});
