import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render, stubGlobal } from "../../test/render";

const state = vi.hoisted(() => ({
  preview: vi.fn(),
  openLink: vi.fn(),
  projects: undefined as ReadonlyArray<unknown> | undefined,
  threadShells: undefined as
    | Readonly<Record<string, { projectId: string; worktreePath: string | null }>>
    | undefined,
}));
vi.mock("../state/use-atom-query-runner", () => ({ useAtomQueryRunner: () => state.preview }));
vi.mock("../browser/useOpenLink", () => ({ useOpenLink: () => state.openLink }));
vi.mock(import("../state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: () => EnvironmentId.make("local"),
}));
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  readProjects: () => state.projects ?? [project],
  useProjects: () => [project],
  readProject: () => project,
  readThreadShell: (ref: ScopedThreadRef) =>
    state.threadShells?.[scopedThreadKey(ref)] ?? { projectId: "project", worktreePath: null },
}));
vi.mock("../state/server", async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original<typeof import("../state/server")>()),
    environmentServerConfigsAtom: Atom.make(new Map([["local", {}]])),
  };
});

import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { __setClientSettingsForTests } from "../hooks/useSettings";
import { ToastProvider } from "../components/ui/toast";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { hostRightPanel, ISSUES_PANEL_REF, useRightPanelStore } from "../rightPanelStore";
import { useDiffPanelStore } from "../diffPanelStore";
import {
  startDeferredChangeRequestLinkOpen,
  useOpenChangeRequestLink,
} from "./openPullRequestLink";

const environmentId = EnvironmentId.make("local");
const threadRef = scopeThreadRef(environmentId, ThreadId.make("thread"));
const project = {
  id: "project",
  environmentId,
  workspaceRoot: "/repo",
  repositoryIdentity: {
    provider: "github",
    canonicalKey: "github.com/effect-ts/effect",
    displayName: "Effect-TS/effect",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://github.com/Effect-TS/effect.git",
    },
  },
};
const commitUrl = `https://github.com/Effect-TS/effect/commit/${"a".repeat(40)}?plain=1#diff-original`;
const pullRequestUrl = "https://github.com/Effect-TS/effect/pull/86";
const pullRequestCommitUrl = `https://github.com/Effect-TS/effect/pull/1/commits/${"a".repeat(40)}`;

function CommitLink({
  url = commitUrl,
  targetRef = threadRef,
}: {
  url?: string;
  targetRef?: ScopedThreadRef;
}) {
  const open = useOpenChangeRequestLink(targetRef);
  return (
    <a href={url} onClick={(event) => open(event, url)}>
      Commit
    </a>
  );
}

function IssuesPagePullRequestLink() {
  const open = useOpenChangeRequestLink(undefined, ISSUES_PANEL_REF);
  return (
    <a
      href={pullRequestUrl}
      onClick={(event) => open(event, pullRequestUrl, undefined, environmentId)}
    >
      Pull request
    </a>
  );
}

function ThreadPullRequestLink() {
  const open = useOpenChangeRequestLink(threadRef);
  return (
    <a href={pullRequestUrl} onClick={(event) => open(event, pullRequestUrl)}>
      Pull request
    </a>
  );
}

function DeferredThreadLink({
  label,
  onStart,
}: {
  label: string;
  onStart: (isCurrent: () => boolean) => void;
}) {
  return (
    <button onClick={() => onStart(startDeferredChangeRequestLinkOpen(threadRef))}>{label}</button>
  );
}

function setup() {
  state.projects = undefined;
  state.threadShells = undefined;
  state.preview.mockReset().mockResolvedValue(AsyncResult.success({ sources: [] }));
  state.openLink.mockReset().mockResolvedValue(undefined);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    pullRequestLinksOpenInApp: true,
    browserLinkTarget: "system",
  });
  useDiffPanelStore.setState({
    byThreadKey: {},
    branchBaseRefByThreadKey: {},
  });
  useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
}

it.each([
  ["shiftKey", commitUrl],
  ["altKey", commitUrl],
  ["shiftKey", pullRequestCommitUrl],
  ["shiftKey", `${pullRequestCommitUrl}#diff-abcR5`],
  ["altKey", `${pullRequestCommitUrl}#diff-abcR5`],
  ["shiftKey", pullRequestUrl],
  ["altKey", pullRequestUrl],
] as const)("keeps %s clicks on %s native", async (modifier, url) => {
  setup();
  await using screen = await render(
    <AppAtomRegistryProvider>
      <CommitLink url={url} />
    </AppAtomRegistryProvider>,
  );
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, [modifier]: true });
  const defaults: boolean[] = [];
  screen.container.addEventListener(
    "click",
    (nativeEvent) => {
      defaults.push(nativeEvent.defaultPrevented);
      nativeEvent.preventDefault();
    },
    { once: true },
  );
  await act(() => screen.getByRole("link", { name: "Commit" }).element().dispatchEvent(event));
  expect(defaults).toEqual([false]);
  expect(state.preview).not.toHaveBeenCalled();
  expect(useRightPanelStore.getState().byThreadKey).toEqual({});
});

it.each(["system", "app"] as const)(
  "offers the original unavailable commit URL when web popups are blocked (%s)",
  async (browserLinkTarget) => {
    setup();
    // Without preview access, the "app" preference opens a popup too.
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      pullRequestLinksOpenInApp: true,
      browserLinkTarget,
    });
    using _desktop = stubGlobal("desktopBridge", undefined);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <ToastProvider>
          <CommitLink />
        </ToastProvider>
      </AppAtomRegistryProvider>,
    );
    using open = vi.spyOn(window, "open").mockReturnValue(null);
    await screen.getByRole("link", { name: "Commit" }).click();
    await expect
      .element(page.getByRole("button", { name: "Open link", exact: true }))
      .toBeVisible();
    expect(open).not.toHaveBeenCalled();
    await page.getByRole("button", { name: "Open link", exact: true }).click();
    expect(open).toHaveBeenCalledExactlyOnceWith(commitUrl, "_blank", "noopener,noreferrer");
    expect(state.openLink).not.toHaveBeenCalled();
  },
);

it("opens an available commit in the closed Diff pane without the pane resetting it", async () => {
  setup();
  const sha = "a".repeat(40);
  state.preview.mockResolvedValue(
    AsyncResult.success({ sources: [{ kind: "commit", headRef: sha }] }),
  );
  await using screen = await render(
    <AppAtomRegistryProvider>
      <CommitLink />
    </AppAtomRegistryProvider>,
  );
  await screen.getByRole("link", { name: "Commit" }).click();
  await vi.waitFor(() =>
    expect(useDiffPanelStore.getState().byThreadKey).toEqual({
      [scopedThreadKey(threadRef)]: { kind: "commit", sha, baseRef: null },
    }),
  );
});

it("opens a pull request linked on the Issues page beside its issues", async () => {
  setup();
  await using screen = await render(
    <AppAtomRegistryProvider>
      <IssuesPagePullRequestLink />
    </AppAtomRegistryProvider>,
    { router: "/issues" },
  );
  await screen.getByRole("link", { name: "Pull request" }).click();
  expect(
    useRightPanelStore.getState().byThreadKey[scopedThreadKey(ISSUES_PANEL_REF)],
  ).toMatchObject({ isOpen: true, surfaces: [{ kind: "pull-request", number: 86 }] });
  expect(screen.router?.state.location.pathname).toBe("/issues");
});

it("opens a thread's pull request beside it when its project is a folder with no remote", async () => {
  setup();
  state.projects = [{ ...project, repositoryIdentity: null }];
  await using screen = await render(
    <AppAtomRegistryProvider>
      <ThreadPullRequestLink />
    </AppAtomRegistryProvider>,
  );
  await screen.getByRole("link", { name: "Pull request" }).click();
  expect(useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)]).toMatchObject({
    isOpen: true,
    surfaces: [{ kind: "pull-request", projectId: "project", number: 86 }],
  });
  expect(state.openLink).not.toHaveBeenCalled();
});

it.each([
  ["nothing else happens", async () => {}, true],
  [
    "a newer slow link starts",
    () => page.getByRole("button", { name: "Newer slow reference" }).click(),
    false,
  ],
  ["a newer pull request link opens", () => page.getByRole("link").click(), false],
  ["the panel closes", () => act(() => useRightPanelStore.getState().close(threadRef)), false],
] as const)("lets a slow link open only when %s", async (_case, newer, expected) => {
  setup();
  let isCurrent = () => true;
  await using screen = await render(
    <AppAtomRegistryProvider>
      <DeferredThreadLink label="Slow reference" onStart={(check) => (isCurrent = check)} />
      <DeferredThreadLink label="Newer slow reference" onStart={() => {}} />
      <ThreadPullRequestLink />
    </AppAtomRegistryProvider>,
  );
  await screen.getByRole("button", { name: "Slow reference", exact: true }).click();
  await newer();
  expect(isCurrent()).toBe(expected);
});

it("lets a slow link clicked after a slow commit link open when the commit resolves first", async () => {
  setup();
  const commitLookup = Promise.withResolvers<unknown>();
  state.preview.mockReturnValue(commitLookup.promise);
  let isCurrent = () => false;
  await using screen = await render(
    <AppAtomRegistryProvider>
      <CommitLink />
      <DeferredThreadLink label="Slow reference" onStart={(check) => (isCurrent = check)} />
    </AppAtomRegistryProvider>,
  );
  await screen.getByRole("link", { name: "Commit" }).click();
  await screen.getByRole("button", { name: "Slow reference" }).click();
  await act(async () =>
    commitLookup.resolve(
      AsyncResult.success({ sources: [{ kind: "commit", headRef: "a".repeat(40) }] }),
    ),
  );
  expect(useDiffPanelStore.getState().byThreadKey).toEqual({});
  expect(isCurrent()).toBe(true);
});

it("drops a slow commit link once the user leaves its thread, even after returning", async () => {
  setup();
  const commitLookup = Promise.withResolvers<unknown>();
  state.preview.mockReturnValue(commitLookup.promise);
  await using screen = await render(
    <AppAtomRegistryProvider>
      <CommitLink />
    </AppAtomRegistryProvider>,
    { router: "/local/thread" },
  );
  await screen.getByRole("link", { name: "Commit" }).click();
  expect(state.preview).toHaveBeenCalledOnce();
  await act(() => screen.router?.history.push("/local/another-thread"));
  await act(() => screen.router?.history.push("/local/thread"));
  await act(async () =>
    commitLookup.resolve(
      AsyncResult.success({ sources: [{ kind: "commit", headRef: "a".repeat(40) }] }),
    ),
  );
  expect(useDiffPanelStore.getState().byThreadKey).toEqual({});
  expect(useRightPanelStore.getState().byThreadKey).toEqual({});
});

it("opens a hosted side chat's commit link in its host workspace and Diff pane", async () => {
  setup();
  const sha = "a".repeat(40);
  const hostRef = scopeThreadRef(environmentId, ThreadId.make("host-thread"));
  const sideChatRef = scopeThreadRef(environmentId, ThreadId.make("side-chat"));
  state.threadShells = {
    [scopedThreadKey(hostRef)]: { projectId: "project", worktreePath: "/host-worktree" },
    [scopedThreadKey(sideChatRef)]: { projectId: "project", worktreePath: "/side-worktree" },
  };
  state.preview.mockResolvedValue(
    AsyncResult.success({ sources: [{ kind: "commit", headRef: sha }] }),
  );
  using _hosted = { [Symbol.dispose]: hostRightPanel(sideChatRef, hostRef) };
  await using screen = await render(
    <AppAtomRegistryProvider>
      <CommitLink targetRef={sideChatRef} />
    </AppAtomRegistryProvider>,
  );
  await screen.getByRole("link", { name: "Commit" }).click();
  await vi.waitFor(() =>
    expect(useDiffPanelStore.getState().byThreadKey).toEqual({
      [scopedThreadKey(hostRef)]: { kind: "commit", sha, baseRef: null },
    }),
  );
  expect(state.preview).toHaveBeenCalledWith({
    environmentId,
    input: expect.objectContaining({ cwd: "/host-worktree", commitSha: sha }),
  });
  expect(useRightPanelStore.getState().byThreadKey[scopedThreadKey(hostRef)]).toMatchObject({
    isOpen: true,
    activeSurfaceId: "diff",
  });
  expect(useRightPanelStore.getState().byThreadKey[scopedThreadKey(sideChatRef)]).toBeUndefined();
});

it.each([
  [
    "the host panel switches tabs",
    ({ hostRef }: { hostRef: ScopedThreadRef }) =>
      act(() => useRightPanelStore.getState().open(hostRef, "files")),
    "files",
  ],
  ["the side chat is unhosted", ({ unhost }: { unhost: () => void }) => unhost(), null],
] as const)(
  "drops a slow side-chat commit link when %s",
  async (_case, interrupt, expectedActiveSurfaceId) => {
    setup();
    const sha = "a".repeat(40);
    const hostRef = scopeThreadRef(environmentId, ThreadId.make("host-thread"));
    const sideChatRef = scopeThreadRef(environmentId, ThreadId.make("side-chat"));
    const commitLookup = Promise.withResolvers<unknown>();
    state.preview.mockReturnValue(commitLookup.promise);
    const unhost = hostRightPanel(sideChatRef, hostRef);
    using _hosted = { [Symbol.dispose]: unhost };
    await using screen = await render(
      <AppAtomRegistryProvider>
        <CommitLink targetRef={sideChatRef} />
      </AppAtomRegistryProvider>,
    );
    await screen.getByRole("link", { name: "Commit" }).click();
    expect(state.preview).toHaveBeenCalledOnce();
    await interrupt({ hostRef, unhost });
    await act(async () =>
      commitLookup.resolve(AsyncResult.success({ sources: [{ kind: "commit", headRef: sha }] })),
    );
    expect(useDiffPanelStore.getState().byThreadKey).toEqual({});
    expect(
      useRightPanelStore.getState().byThreadKey[scopedThreadKey(hostRef)]?.activeSurfaceId ?? null,
    ).toBe(expectedActiveSurfaceId);
    expect(useRightPanelStore.getState().byThreadKey[scopedThreadKey(sideChatRef)]).toBeUndefined();
  },
);
