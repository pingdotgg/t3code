import {
  EnvironmentId,
  ExecutionResourceId,
  RunId,
  SourceControlProviderKind,
  ThreadId,
  WorkspaceRevisionId,
  WorkspaceRootId,
  type ScopedThreadRef,
  type ThreadWorkspaceRevision,
} from "@t3tools/contracts";
import { Atom, AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";
import { useDiffPanelStore } from "../diffPanelStore";
import { useRightPanelStore, REQUIREMENTS_PANEL_REF } from "../rightPanelStore";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { normalizeIssueDetailInput } from "@t3tools/client-runtime/state/issues";
import { issueEnvironment } from "../state/issues";
import { environmentPresentations } from "../state/presentation";
import { environmentProjects } from "../state/projects";
import { pullRequestEnvironment } from "../state/pullRequests";
import { environmentServerConfigsAtom } from "../state/server";
import { sourceControlEnvironment } from "../state/sourceControl";
import { environmentThreadShells } from "../state/threads";
import {
  readActiveCopyReferenceTarget,
  useActiveCopyReferenceTarget,
  usePanelCopyReferenceShortcut,
} from "./useActiveCopyReferenceTarget";
import {
  readOpenPanelPullRequestUrl,
  useOpenPanelPullRequestUrl,
} from "./useOpenPanelPullRequestUrl";

function patchProperty(target: object, key: string, value: unknown) {
  const record = target as Record<string, unknown>;
  const previous = record[key];
  record[key] = value;
  return {
    [Symbol.dispose]: () => {
      record[key] = previous;
    },
  };
}

function fakeRegistry(entries: ReadonlyArray<readonly [unknown, unknown]>) {
  return {
    get: (atom: unknown) => {
      const entry = entries.find(([key]) => key === atom);
      if (entry === undefined) throw new Error("Unexpected atom");
      return entry[1];
    },
  } as never;
}

function resetStores() {
  useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
  useDiffPanelStore.setState({
    selectedRepositoryByThreadKey: {},
    byThreadKey: {},
    defaultScope: "branch",
    branchBaseRefByThreadKey: {},
    gitRepositoryPathByThreadKey: {},
    keepSelectionOnOpenThreadKey: null,
  });
}

function CopyTargetOutput(props: Parameters<typeof useActiveCopyReferenceTarget>[0]) {
  const target = useActiveCopyReferenceTarget(props);
  return (
    <output aria-label="copy target">
      {target === null ? "none" : `${target.kind}:${target.value}`}
    </output>
  );
}

function PullRequestUrlOutput({ threadRef }: { threadRef: ScopedThreadRef }) {
  return (
    <output aria-label="pull request url">{useOpenPanelPullRequestUrl(threadRef) ?? "none"}</output>
  );
}

function multiRepositoryWorkspace() {
  const primary = ExecutionResourceId.make("frontend");
  const secondary = ExecutionResourceId.make("backend");
  const primaryRootId = WorkspaceRootId.make("frontend-root");
  const secondaryRootId = WorkspaceRootId.make("backend-root");
  const workspace = {
    id: WorkspaceRevisionId.make("revision-1"),
    primaryRootId,
    resources: [
      { id: primary, checkoutRoot: "/workspace/frontend" },
      { id: secondary, checkoutRoot: "C:/workspace/backend" },
    ],
    bindings: [
      { rootId: primaryRootId, resourceId: primary },
      { rootId: secondaryRootId, resourceId: secondary },
    ],
  } as unknown as ThreadWorkspaceRevision;
  return { primary, secondary, workspace };
}

it("resolves the requirements panel sentinel to its fallback environment for copy targets", async () => {
  resetStores();
  const fallbackEnvironmentId = EnvironmentId.make("real-environment");
  const serverConfigs = new Map([
    [fallbackEnvironmentId, { environment: { capabilities: { issues: true } } }],
  ]);
  const url = "https://github.com/acme/repo/issues/7";
  const issueDetailAtom = Atom.make(AsyncResult.success({ url } as never));
  using _configs = patchProperty(
    environmentPresentations,
    "serverConfigsAtom",
    Atom.make(serverConfigs as never),
  );
  using _detail = patchProperty(issueEnvironment, "detail", () => issueDetailAtom);
  useRightPanelStore.getState().openIssue(REQUIREMENTS_PANEL_REF, {
    projectId: "project-1",
    tracker: "github",
    scope: "acme/repo",
    key: "7",
  });
  const input = {
    panelRef: REQUIREMENTS_PANEL_REF,
    fallbackEnvironmentId,
    thread: null,
  };

  const read = readActiveCopyReferenceTarget(input, {
    registry: fakeRegistry([
      [environmentServerConfigsAtom, serverConfigs],
      [issueDetailAtom, AsyncResult.success({ url })],
    ]),
  });
  expect(read).toMatchObject({ kind: "issue", value: url });

  await using screen = await render(
    <AppAtomRegistryProvider>
      <CopyTargetOutput {...input} />
    </AppAtomRegistryProvider>,
  );
  await expect.element(screen.getByLabelText("copy target")).toHaveTextContent(`issue:${url}`);
});

it("reads the selected workspace repository's commit and turn file root", async () => {
  resetStores();
  const environmentId = EnvironmentId.make("env-1");
  const threadRef: ScopedThreadRef = {
    environmentId,
    threadId: ThreadId.make("thread-1"),
  };
  const { primary, secondary, workspace } = multiRepositoryWorkspace();
  const shell = { worktreePath: "/workspace/backend", workspace };
  const shellAtom = Atom.make(shell as never);
  using _quietShell = patchProperty(
    environmentThreadShells,
    "quietThreadShellAtom",
    () => shellAtom,
  );
  using _threadShell = patchProperty(environmentThreadShells, "threadShellAtom", () => shellAtom);
  useRightPanelStore.getState().open(threadRef, "diff");
  const store = useDiffPanelStore.getState();
  store.selectRepository(threadRef, primary);
  store.selectCommit(threadRef, "primary-sha");
  store.selectRepository(threadRef, secondary);
  store.selectCommit(threadRef, "secondary-sha");
  const input = {
    panelRef: threadRef,
    workspaceRoot: "/workspace/frontend",
    thread: { threadRef, title: "Main thread" },
  };

  expect(
    readActiveCopyReferenceTarget(input, {
      registry: fakeRegistry([[shellAtom, shell]]),
    }),
  ).toMatchObject({ kind: "commit", value: "secondary-sha" });

  await using screen = await render(
    <AppAtomRegistryProvider>
      <CopyTargetOutput {...input} />
    </AppAtomRegistryProvider>,
  );
  const output = screen.getByLabelText("copy target");
  await expect.element(output).toHaveTextContent("commit:secondary-sha");

  await act(async () => {
    store.selectRepository(threadRef, secondary);
    store.selectTurn(threadRef, RunId.make("turn-1"), "src/file.ts");
  });
  expect(
    readActiveCopyReferenceTarget(input, {
      registry: fakeRegistry([[shellAtom, shell]]),
    }),
  ).toMatchObject({ kind: "file", value: "src\\file.ts" });
  await expect.element(output).toHaveTextContent("file:src\\file.ts");
});

function CopyReferenceShortcutProbe(props: {
  readonly fallbackEnvironmentId: EnvironmentId;
  readonly enabled: boolean;
}) {
  usePanelCopyReferenceShortcut({
    panelRef: REQUIREMENTS_PANEL_REF,
    fallbackEnvironmentId: props.fallbackEnvironmentId,
    thread: null,
    enabled: props.enabled,
  });
  return null;
}

it("copies the open requirements panel link on Cmd/Ctrl+Shift+C only while enabled", async () => {
  resetStores();
  const environmentId = EnvironmentId.make("env-1");
  const url = "https://github.com/acme/repo/issues/7";
  useRightPanelStore.getState().openIssue(REQUIREMENTS_PANEL_REF, {
    environmentId,
    projectId: "project-1",
    tracker: "github",
    scope: "acme/repo",
    key: "7",
    url,
  });
  const writeText = vi.fn().mockResolvedValue(undefined);
  using _clipboard = vi.spyOn(navigator.clipboard, "writeText").mockImplementation(writeText);
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
  const ui = (enabled: boolean) => (
    <AppAtomRegistryProvider>
      <CopyReferenceShortcutProbe enabled={enabled} fallbackEnvironmentId={environmentId} />
    </AppAtomRegistryProvider>
  );
  await using screen = await render(ui(false));
  const dispatchShortcut = () =>
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "C",
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });

  await dispatchShortcut();
  expect(writeText).not.toHaveBeenCalled();

  await screen.rerender(ui(true));
  await dispatchShortcut();
  await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(url));
  expect(writeText).toHaveBeenCalledTimes(1);

  await screen.rerender(ui(false));
  await dispatchShortcut();
  expect(writeText).toHaveBeenCalledTimes(1);
});

it("copies the open requirement issue link, including MEP ONES without a scope", async () => {
  resetStores();
  const environmentId = EnvironmentId.make("env-1");
  const url = "https://ones.example.com/projects/42/issues/7";
  const serverConfigs = new Map();
  using _configs = patchProperty(
    environmentPresentations,
    "serverConfigsAtom",
    Atom.make(serverConfigs as never),
  );
  useRightPanelStore.getState().openRequirementIssue(REQUIREMENTS_PANEL_REF, {
    environmentId,
    projectId: "project-1",
    provider: "meituan",
    issueId: "7",
    url,
  });
  const input = {
    panelRef: REQUIREMENTS_PANEL_REF,
    fallbackEnvironmentId: environmentId,
    thread: null,
  };

  expect(
    readActiveCopyReferenceTarget(input, {
      registry: fakeRegistry([[environmentServerConfigsAtom, serverConfigs]]),
    }),
  ).toMatchObject({ kind: "issue", value: url });

  await using screen = await render(
    <AppAtomRegistryProvider>
      <CopyTargetOutput {...input} />
    </AppAtomRegistryProvider>,
  );
  await expect.element(screen.getByLabelText("copy target")).toHaveTextContent(`issue:${url}`);
});

it("reads the authoritative URL for a scoped requirement issue before falling back", async () => {
  resetStores();
  const environmentId = EnvironmentId.make("env-1");
  const serverConfigs = new Map([
    [
      environmentId,
      {
        requirementIssueTrackers: true,
        environment: { capabilities: { issues: true } },
      },
    ],
  ]);
  const surfaceUrl = "https://github.com/acme/repo/issues/9?stale";
  const detailUrl = "https://github.com/acme/repo/issues/9";
  const issueDetailAtom = Atom.make(AsyncResult.success({ url: detailUrl } as never));
  using _configs = patchProperty(
    environmentPresentations,
    "serverConfigsAtom",
    Atom.make(serverConfigs as never),
  );
  using _detail = patchProperty(issueEnvironment, "detail", () => issueDetailAtom);
  useRightPanelStore.getState().openRequirementIssue(REQUIREMENTS_PANEL_REF, {
    environmentId,
    projectId: "project-1",
    provider: "github",
    scope: "acme/repo",
    issueId: "9",
    url: surfaceUrl,
  });
  const input = {
    panelRef: REQUIREMENTS_PANEL_REF,
    fallbackEnvironmentId: environmentId,
    thread: null,
  };

  const read = readActiveCopyReferenceTarget(input, {
    registry: fakeRegistry([
      [environmentServerConfigsAtom, serverConfigs],
      [issueDetailAtom, AsyncResult.success({ url: detailUrl })],
    ]),
  });
  expect(read).toMatchObject({ kind: "issue", value: detailUrl });

  await using screen = await render(
    <AppAtomRegistryProvider>
      <CopyTargetOutput {...input} />
    </AppAtomRegistryProvider>,
  );
  await expect
    .element(screen.getByLabelText("copy target"))
    .toHaveTextContent(`issue:${detailUrl}`);
});

it("reads MEP ONES requirement issue URLs from the legacy issueDetail cache", async () => {
  resetStores();
  const environmentId = EnvironmentId.make("env-1");
  const detailUrl = "https://ones.example.com/projects/42/issues/7";
  const serverConfigs = new Map([
    [
      environmentId,
      {
        environment: { capabilities: { issues: true } },
        settings: { meituanIntegrationEnabled: true },
      },
    ],
  ]);
  const legacyDetailAtom = Atom.make(AsyncResult.success({ url: detailUrl } as never));
  const capturedInputs: Array<Record<string, unknown>> = [];
  using _configs = patchProperty(
    environmentPresentations,
    "serverConfigsAtom",
    Atom.make(serverConfigs as never),
  );
  using _legacyDetail = patchProperty(sourceControlEnvironment, "issueDetail", ((target: {
    readonly input: Record<string, unknown>;
  }) => {
    capturedInputs.push(target.input);
    return legacyDetailAtom;
  }) as never);
  useRightPanelStore.getState().openRequirementIssue(REQUIREMENTS_PANEL_REF, {
    environmentId,
    projectId: "project-1",
    provider: "meituan",
    issueId: "7",
  });
  const input = {
    panelRef: REQUIREMENTS_PANEL_REF,
    fallbackEnvironmentId: environmentId,
    thread: null,
  };

  const read = readActiveCopyReferenceTarget(input, {
    registry: fakeRegistry([
      [environmentServerConfigsAtom, serverConfigs],
      [legacyDetailAtom, AsyncResult.success({ url: detailUrl })],
    ]),
  });
  expect(read).toMatchObject({ kind: "issue", value: detailUrl });

  await using screen = await render(
    <AppAtomRegistryProvider>
      <CopyTargetOutput {...input} />
    </AppAtomRegistryProvider>,
  );
  await expect
    .element(screen.getByLabelText("copy target"))
    .toHaveTextContent(`issue:${detailUrl}`);

  expect(capturedInputs.length).toBeGreaterThanOrEqual(2);
  for (const captured of capturedInputs) {
    expect(captured).toEqual({ projectId: "project-1", provider: "meituan", id: "7" });
    expect(Object.keys(captured)).toEqual(["projectId", "provider", "id"]);
  }
});

it("ignores the legacy issueDetail cache when MEP ONES requirements are disabled", async () => {
  resetStores();
  const environmentId = EnvironmentId.make("env-1");
  const serverConfigs = new Map([
    [
      environmentId,
      {
        environment: { capabilities: { issues: true } },
        settings: { meituanIntegrationEnabled: true, meituanRequirementsEnabled: false },
      },
    ],
  ]);
  const legacyDetailAtom = Atom.make(
    AsyncResult.success({ url: "https://ones.example.com/projects/42/issues/7" } as never),
  );
  const issueDetail = vi.fn(() => legacyDetailAtom);
  using _configs = patchProperty(
    environmentPresentations,
    "serverConfigsAtom",
    Atom.make(serverConfigs as never),
  );
  using _legacyDetail = patchProperty(
    sourceControlEnvironment,
    "issueDetail",
    issueDetail as never,
  );
  useRightPanelStore.getState().openRequirementIssue(REQUIREMENTS_PANEL_REF, {
    environmentId,
    projectId: "project-1",
    provider: "meituan",
    issueId: "7",
  });
  const input = {
    panelRef: REQUIREMENTS_PANEL_REF,
    fallbackEnvironmentId: environmentId,
    thread: null,
  };

  expect(
    readActiveCopyReferenceTarget(input, {
      registry: fakeRegistry([[environmentServerConfigsAtom, serverConfigs]]),
    }),
  ).toBeNull();

  await using screen = await render(
    <AppAtomRegistryProvider>
      <CopyTargetOutput {...input} />
    </AppAtomRegistryProvider>,
  );
  await expect.element(screen.getByLabelText("copy target")).toHaveTextContent("none");
  expect(issueDetail).not.toHaveBeenCalled();
});

it("reads legacy GitHub requirement issues from the legacy issueDetail cache", async () => {
  resetStores();
  const environmentId = EnvironmentId.make("env-1");
  const surfaceUrl = "https://github.com/acme/repo/issues/9?stale";
  const detailUrl = "https://github.com/acme/repo/issues/9";
  const serverConfigs = new Map([
    [environmentId, { environment: { capabilities: { issues: true } } }],
  ]);
  const legacyDetailAtom = Atom.make(AsyncResult.success({ url: detailUrl } as never));
  const capturedInputs: Array<Record<string, unknown>> = [];
  using _configs = patchProperty(
    environmentPresentations,
    "serverConfigsAtom",
    Atom.make(serverConfigs as never),
  );
  using _legacyDetail = patchProperty(sourceControlEnvironment, "issueDetail", ((target: {
    readonly input: Record<string, unknown>;
  }) => {
    capturedInputs.push(target.input);
    return legacyDetailAtom;
  }) as never);
  useRightPanelStore.getState().openRequirementIssue(REQUIREMENTS_PANEL_REF, {
    environmentId,
    projectId: "project-1",
    provider: "github",
    scope: "acme/repo",
    issueId: "9",
    url: surfaceUrl,
  });
  const input = {
    panelRef: REQUIREMENTS_PANEL_REF,
    fallbackEnvironmentId: environmentId,
    thread: null,
  };

  const read = readActiveCopyReferenceTarget(input, {
    registry: fakeRegistry([
      [environmentServerConfigsAtom, serverConfigs],
      [legacyDetailAtom, AsyncResult.success({ url: detailUrl })],
    ]),
  });
  expect(read).toMatchObject({ kind: "issue", value: detailUrl });

  await using screen = await render(
    <AppAtomRegistryProvider>
      <CopyTargetOutput {...input} />
    </AppAtomRegistryProvider>,
  );
  await expect
    .element(screen.getByLabelText("copy target"))
    .toHaveTextContent(`issue:${detailUrl}`);

  expect(capturedInputs.length).toBeGreaterThanOrEqual(2);
  for (const captured of capturedInputs) {
    expect(captured).toEqual({
      projectId: "project-1",
      host: "github.com",
      scope: "acme/repo",
      provider: "github",
      id: "9",
    });
    expect(Object.keys(captured)).toEqual(["projectId", "host", "scope", "provider", "id"]);
  }
});

it("includes the issue URL when reading a Linear issue surface", async () => {
  resetStores();
  const environmentId = EnvironmentId.make("env-1");
  const url = "https://linear.app/Acme/issue/ENG-7";
  const detailUrl = "https://linear.app/acme/issue/ENG-7";
  const serverConfigs = new Map([
    [environmentId, { environment: { capabilities: { issues: true } } }],
  ]);
  const issueDetailAtom = Atom.make(AsyncResult.success({ url: detailUrl } as never));
  const capturedInputs: Array<Record<string, unknown>> = [];
  using _configs = patchProperty(
    environmentPresentations,
    "serverConfigsAtom",
    Atom.make(serverConfigs as never),
  );
  using _detail = patchProperty(issueEnvironment, "detail", ((target: {
    readonly input: Record<string, unknown>;
  }) => {
    capturedInputs.push(target.input);
    return issueDetailAtom;
  }) as never);
  useRightPanelStore.getState().openIssue(REQUIREMENTS_PANEL_REF, {
    environmentId,
    projectId: "project-1",
    tracker: "linear",
    scope: "ENG",
    key: "ENG-7",
    url,
  });
  const input = {
    panelRef: REQUIREMENTS_PANEL_REF,
    fallbackEnvironmentId: environmentId,
    thread: null,
  };

  const read = readActiveCopyReferenceTarget(input, {
    registry: fakeRegistry([
      [environmentServerConfigsAtom, serverConfigs],
      [issueDetailAtom, AsyncResult.success({ url: detailUrl })],
    ]),
  });
  expect(read).toMatchObject({ kind: "issue", value: detailUrl });

  await using screen = await render(
    <AppAtomRegistryProvider>
      <CopyTargetOutput {...input} />
    </AppAtomRegistryProvider>,
  );
  await expect
    .element(screen.getByLabelText("copy target"))
    .toHaveTextContent(`issue:${detailUrl}`);

  expect(capturedInputs.length).toBeGreaterThanOrEqual(2);
  for (const captured of capturedInputs) {
    expect(captured).toMatchObject({
      projectId: "project-1",
      tracker: "linear",
      scope: "ENG",
      key: "ENG-7",
      url,
    });
    expect(
      normalizeIssueDetailInput(captured as Parameters<typeof normalizeIssueDetailInput>[0]),
    ).toMatchObject({
      projectId: "project-1",
      tracker: "linear",
      scope: "ENG",
      key: "ENG-7",
      url: detailUrl,
    });
  }
});

it("copies an open requirement issue link on Cmd/Ctrl+Shift+C", async () => {
  resetStores();
  const environmentId = EnvironmentId.make("env-1");
  const url = "https://ones.example.com/projects/42/issues/7";
  useRightPanelStore.getState().openRequirementIssue(REQUIREMENTS_PANEL_REF, {
    environmentId,
    projectId: "project-1",
    provider: "meituan",
    issueId: "7",
    url,
  });
  const writeText = vi.fn().mockResolvedValue(undefined);
  using _clipboard = vi.spyOn(navigator.clipboard, "writeText").mockImplementation(writeText);
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <CopyReferenceShortcutProbe enabled fallbackEnvironmentId={environmentId} />
    </AppAtomRegistryProvider>,
  );
  const shortcutEvent = new KeyboardEvent("keydown", {
    key: "C",
    ctrlKey: true,
    shiftKey: true,
    bubbles: true,
    cancelable: true,
  });
  await act(() => {
    document.dispatchEvent(shortcutEvent);
  });

  await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(url));
  expect(writeText).toHaveBeenCalledTimes(1);
  expect(shortcutEvent.defaultPrevented).toBe(true);
});

it("does not fall through to the thread link when a requirement issue has no URL yet", async () => {
  resetStores();
  const environmentId = EnvironmentId.make("env-1");
  const threadRef: ScopedThreadRef = {
    environmentId,
    threadId: ThreadId.make("thread-1"),
  };
  const serverConfigs = new Map();
  using _configs = patchProperty(
    environmentPresentations,
    "serverConfigsAtom",
    Atom.make(serverConfigs as never),
  );
  useRightPanelStore.getState().openRequirementIssue(threadRef, {
    environmentId,
    projectId: "project-1",
    provider: "meituan",
    issueId: "7",
  });
  const input = {
    panelRef: threadRef,
    fallbackEnvironmentId: environmentId,
    thread: { threadRef, title: "Main thread" },
  };

  expect(
    readActiveCopyReferenceTarget(input, {
      registry: fakeRegistry([[environmentServerConfigsAtom, serverConfigs]]),
    }),
  ).toBeNull();

  await using screen = await render(
    <AppAtomRegistryProvider>
      <CopyTargetOutput {...input} />
    </AppAtomRegistryProvider>,
  );
  await expect.element(screen.getByLabelText("copy target")).toHaveTextContent("none");
});

it("skips the issue detail query for a ported GitHub issue surface on servers without port support", async () => {
  resetStores();
  const environmentId = EnvironmentId.make("env-1");
  const surfaceUrl = "https://forge.test:8443/acme/web/issues/7";
  const detailUrl = "https://forge.test:8443/acme/web/issues/7?detail";
  const issueDetailAtom = Atom.make(AsyncResult.success({ url: detailUrl } as never));
  const input = {
    panelRef: REQUIREMENTS_PANEL_REF,
    fallbackEnvironmentId: environmentId,
    thread: null,
  };
  const openPortedIssue = () =>
    useRightPanelStore.getState().openIssue(REQUIREMENTS_PANEL_REF, {
      environmentId,
      projectId: "project-1",
      tracker: "github",
      host: "forge.test:8443",
      scope: "acme/web",
      key: "7",
      url: surfaceUrl,
    });

  {
    openPortedIssue();
    const serverConfigs = new Map([
      [environmentId, { environment: { capabilities: { issues: true } } }],
    ]);
    const detail = vi.fn(() => issueDetailAtom);
    using _configs = patchProperty(
      environmentPresentations,
      "serverConfigsAtom",
      Atom.make(serverConfigs as never),
    );
    using _detail = patchProperty(issueEnvironment, "detail", detail as never);

    expect(
      readActiveCopyReferenceTarget(input, {
        registry: fakeRegistry([
          [environmentServerConfigsAtom, serverConfigs],
          [issueDetailAtom, AsyncResult.success({ url: detailUrl })],
        ]),
      }),
    ).toMatchObject({ kind: "issue", value: surfaceUrl });

    await using screen = await render(
      <AppAtomRegistryProvider>
        <CopyTargetOutput {...input} />
      </AppAtomRegistryProvider>,
    );
    await expect
      .element(screen.getByLabelText("copy target"))
      .toHaveTextContent(`issue:${surfaceUrl}`);
    expect(detail).not.toHaveBeenCalled();
  }

  resetStores();
  openPortedIssue();
  {
    const serverConfigs = new Map([
      [
        environmentId,
        {
          environment: {
            capabilities: { issues: true, githubIssueSourcePorts: true },
          },
        },
      ],
    ]);
    const detail = vi.fn(() => issueDetailAtom);
    using _configs = patchProperty(
      environmentPresentations,
      "serverConfigsAtom",
      Atom.make(serverConfigs as never),
    );
    using _detail = patchProperty(issueEnvironment, "detail", detail as never);

    expect(
      readActiveCopyReferenceTarget(input, {
        registry: fakeRegistry([
          [environmentServerConfigsAtom, serverConfigs],
          [issueDetailAtom, AsyncResult.success({ url: detailUrl })],
        ]),
      }),
    ).toMatchObject({ kind: "issue", value: detailUrl });

    await using screen = await render(
      <AppAtomRegistryProvider>
        <CopyTargetOutput {...input} />
      </AppAtomRegistryProvider>,
    );
    await expect
      .element(screen.getByLabelText("copy target"))
      .toHaveTextContent(`issue:${detailUrl}`);
    expect(detail).toHaveBeenCalled();
  }
});

it("skips the issue detail query when a GitHub issue host and URL authority disagree", async () => {
  resetStores();
  const environmentId = EnvironmentId.make("env-1");
  const surfaceUrl = "https://forge.test:8443/acme/web/issues/7";
  const detailUrl = "https://forge.test/acme/web/issues/7";
  const issueDetailAtom = Atom.make(AsyncResult.success({ url: detailUrl } as never));
  const serverConfigs = new Map([
    [
      environmentId,
      {
        environment: {
          capabilities: { issues: true, githubIssueSourcePorts: true },
        },
      },
    ],
  ]);
  const detail = vi.fn(() => issueDetailAtom);
  using _configs = patchProperty(
    environmentPresentations,
    "serverConfigsAtom",
    Atom.make(serverConfigs as never),
  );
  using _detail = patchProperty(issueEnvironment, "detail", detail as never);
  useRightPanelStore.getState().openIssue(REQUIREMENTS_PANEL_REF, {
    environmentId,
    projectId: "project-1",
    tracker: "github",
    host: "forge.test",
    scope: "acme/web",
    key: "7",
    url: surfaceUrl,
  });
  const input = {
    panelRef: REQUIREMENTS_PANEL_REF,
    fallbackEnvironmentId: environmentId,
    thread: null,
  };

  expect(
    readActiveCopyReferenceTarget(input, {
      registry: fakeRegistry([
        [environmentServerConfigsAtom, serverConfigs],
        [issueDetailAtom, AsyncResult.success({ url: detailUrl })],
      ]),
    }),
  ).toMatchObject({ kind: "issue", value: surfaceUrl });

  await using screen = await render(
    <AppAtomRegistryProvider>
      <CopyTargetOutput {...input} />
    </AppAtomRegistryProvider>,
  );
  await expect
    .element(screen.getByLabelText("copy target"))
    .toHaveTextContent(`issue:${surfaceUrl}`);
  expect(detail).not.toHaveBeenCalled();
});

it("validates the panel pull request URL through the project host for read and hook", async () => {
  resetStores();
  const environmentId = EnvironmentId.make("env-1");
  const threadRef: ScopedThreadRef = {
    environmentId,
    threadId: ThreadId.make("thread-1"),
  };
  const project = {
    id: "project-1",
    environmentId,
    workspaceRoot: "/repo",
    repositoryIdentity: {
      provider: SourceControlProviderKind.make("github"),
      canonicalKey: "github.com/pingdotgg/t3code",
      displayName: "pingdotgg/t3code",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/pingdotgg/t3code.git",
      },
    },
  };
  const projectAtom = Atom.make(project as never);
  const detailAtom = Atom.make(AsyncResult.success(null) as never);
  using _project = patchProperty(environmentProjects, "projectAtom", () => projectAtom);
  using _pullRequestDetail = patchProperty(pullRequestEnvironment, "detail", () => detailAtom);
  const serverConfigs = new Map();
  const target = {
    environmentId,
    projectId: "project-1",
    repository: "pingdotgg/t3code",
    number: 7,
  };
  const registry = () =>
    fakeRegistry([
      [environmentServerConfigsAtom, serverConfigs],
      [projectAtom, project],
      [detailAtom, AsyncResult.success(null)],
    ]);

  useRightPanelStore.getState().openPullRequest(threadRef, {
    ...target,
    url: "https://gitlab.com/pingdotgg/t3code/-/merge_requests/7",
  });
  expect(readOpenPanelPullRequestUrl(threadRef, registry())).toBeUndefined();
  {
    await using invalidScreen = await render(
      <AppAtomRegistryProvider>
        <PullRequestUrlOutput threadRef={threadRef} />
      </AppAtomRegistryProvider>,
    );
    await expect
      .element(invalidScreen.getByLabelText("pull request url"))
      .toHaveTextContent("none");
  }

  useRightPanelStore.setState({ byThreadKey: {} });
  useRightPanelStore.getState().openPullRequest(threadRef, target);
  const expected = "https://github.com/pingdotgg/t3code/pull/7";
  expect(readOpenPanelPullRequestUrl(threadRef, registry())).toBe(expected);
  await using fallbackScreen = await render(
    <AppAtomRegistryProvider>
      <PullRequestUrlOutput threadRef={threadRef} />
    </AppAtomRegistryProvider>,
  );
  await expect
    .element(fallbackScreen.getByLabelText("pull request url"))
    .toHaveTextContent(expected);
});
