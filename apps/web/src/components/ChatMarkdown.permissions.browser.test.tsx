import {
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { EditorId } from "@t3tools/contracts/editor";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { useRightPanelStore } from "../rightPanelStore";

const state = vi.hoisted(() => ({
  allowed: true,
  terminalOperate: true,
  preparedConnection: null as {
    httpBaseUrl: string;
    target?: { _tag: string; connectionId?: string };
  } | null,
  listeners: new Set<() => void>(),
  openEditor: vi.fn(),
  link: vi.fn(),
  unlink: vi.fn(),
  search: vi.fn(),
  choose: vi.fn(),
  openFile: vi.fn(),
  openExternal: vi.fn(),
  copy: vi.fn(),
  download: vi.fn(),
  pullRequests: [] as ThreadPullRequestLink[],
}));

vi.mock(import("../state/use-atom-query-runner"), async (original) => ({
  ...(await original()),
  useAtomQueryRunner: (() => state.search) as never,
}));
vi.mock(import("../state/use-atom-command"), async (original) => {
  const { threadEnvironment } = await import("../state/threads");
  return {
    ...(await original()),
    useAtomCommand: ((command: unknown) =>
      command === threadEnvironment.linkPullRequest
        ? state.link
        : command === threadEnvironment.unlinkPullRequest
          ? state.unlink
          : state.openEditor) as never,
  };
});
vi.mock(import("../state/session"), async (original) => {
  const { useSyncExternalStore } = await import("react");
  const readEnvironmentScope = (id: EnvironmentId | null, scope: AuthEnvironmentScope) =>
    id !== null &&
    (scope === AuthTerminalOperateScope
      ? state.terminalOperate
      : scope !== AuthOrchestrationOperateScope || id !== threadRef.environmentId || state.allowed);
  return {
    ...(await original()),
    readPreparedConnection: () => state.preparedConnection as never,
    readEnvironmentScope,
    useEnvironmentScope: (id: EnvironmentId | null, scope: AuthEnvironmentScope) =>
      useSyncExternalStore(
        (listener) => {
          state.listeners.add(listener);
          return () => state.listeners.delete(listener);
        },
        () => readEnvironmentScope(id, scope),
      ),
  };
});
vi.mock(import("../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const config = Atom.make(() => serverConfig);
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, configValueAtom: (() => config) as never },
    environmentServerConfigsAtom: Atom.make(
      () => new Map([[threadRef.environmentId, serverConfig]]),
    ) as never,
  };
});
vi.mock(import("../state/entities"), async (original) => ({
  ...(await original()),
  readThreadShell: (() => ({ pullRequests: state.pullRequests })) as never,
  useProjects: (() => [{ id: projectId, environmentId: threadRef.environmentId }]) as never,
}));
vi.mock(import("../remoteOpen"), async (original) => ({
  ...(await original()),
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }) as never,
}));
vi.mock(import("../hooks/useLocalStorage"), async (original) => ({
  ...(await original()),
  useLocalStorage: (() => ["vscode", vi.fn()]) as never,
  getLocalStorageItem: (() => "vscode") as never,
}));
vi.mock(import("../localApi"), async (original) => ({
  ...(await original()),
  readLocalApi: () =>
    ({
      contextMenu: { show: state.choose },
      shell: { openExternal: state.openExternal },
    }) as never,
}));
vi.mock(import("../hooks/useFileMetadata"), async (original) => ({
  ...(await original()),
  useFileMetadata: ((_id: unknown, path: string) =>
    path.includes("user.ts")
      ? null
      : { kind: path.includes("src") ? "directory" : "file" }) as never,
}));
vi.mock(import("./files/useFileDownload"), () => ({ useFileDownload: () => state.download }));
vi.mock(import("../env"), async (original) => ({ ...(await original()), isElectron: true }));
// Desktop can forward this environment's ports: it runs on another machine.
vi.mock(import("../state/portForwards"), async (original) => ({
  ...(await original()),
  canForwardPorts: () => true,
  useForwardLocality: () => "remote" as const,
  usePortForwards: () => [],
  forwardPort: (async (environmentId: string, remotePort: number) => ({
    environmentId,
    remotePort,
    localPort: 45000,
  })) as never,
}));
vi.mock(import("../state/presentation"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const environment = {
    connection: { phase: "connected" },
    entry: { target: { _tag: "BearerConnectionTarget", connectionId: "saved:remote" } },
    serverConfig: null,
  };
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationsAtom: Atom.make(
        () => new Map([[threadRef.environmentId, environment]]),
      ) as never,
    },
  };
});
vi.mock(import("@t3tools/client-runtime/change-request-links"), async (original) => ({
  ...(await original()),
  resolvePullRequestPreviewTarget: () => null,
  findProjectForChangeRequest: ((projects: readonly { id: ProjectId }[]) => projects[0]) as never,
}));

import ChatMarkdown from "./ChatMarkdown";
import { ToastProvider } from "./ui/toast";

const threadRef = {
  environmentId: EnvironmentId.make("selected"),
  threadId: ThreadId.make("thread"),
};
const projectId = ProjectId.make("project");
const linkedPullRequest: ThreadPullRequestLink = {
  host: "github.com",
  repository: "example/repo",
  number: 42,
  url: "https://github.com/example/repo/pull/42",
  source: "manual",
  linkedAt: "2026-09-08T00:00:00.000Z",
  snapshot: null,
  stack: null,
};
const serverConfig = {
  availableEditors: ["vscode", "file-manager"] as readonly EditorId[],
  shellRevealInFileManager: true,
  shellRevealInFileManagerKind: "xdg-open",
  environment: { platform: { os: "linux" }, capabilities: {} },
};

function setup() {
  using stack = new DisposableStack();
  state.allowed = true;
  state.terminalOperate = true;
  state.preparedConnection = null;
  state.listeners.clear();
  state.pullRequests = [];
  state.openEditor.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.link.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.unlink.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.search.mockReset().mockResolvedValue(AsyncResult.success({ entries: [] }));
  state.choose.mockReset().mockResolvedValue(null);
  state.openFile.mockReset();
  state.openExternal.mockReset().mockResolvedValue(undefined);
  state.copy.mockReset().mockResolvedValue(undefined);
  state.download.mockReset();
  const { openFile } = useRightPanelStore.getState();
  useRightPanelStore.setState({ openFile: state.openFile });
  stack.defer(() => useRightPanelStore.setState({ openFile }));
  stack.use(vi.spyOn(navigator.clipboard, "writeText").mockImplementation(state.copy));
  stack.use(
    vi.spyOn(navigator.clipboard, "write").mockImplementation(async (items) => {
      const item = items[0]!;
      await state.copy(await (await item.getType("text/plain")).text());
    }),
  );
  return stack.move();
}

async function renderMarkdown(text: string) {
  const screen = await render(
    <ToastProvider timeout={0}>
      <ChatMarkdown cwd="/work" threadRef={threadRef} text={text} />
    </ToastProvider>,
  );
  const anchor = () => screen.container.querySelector("a")!;
  return Object.assign(screen, {
    anchor,
    openContextMenu: () =>
      act(async () => {
        anchor().dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 10,
            clientY: 10,
          }),
        );
      }),
  });
}

function offeredActions() {
  return state.choose.mock.lastCall![0].map((item: { id: string }) => item.id);
}

async function setAllowed(allowed: boolean) {
  await act(async () => {
    state.allowed = allowed;
    for (const listener of state.listeners) listener();
  });
}

it("removes host actions after revocation while keeping file preview and copying", async () => {
  using _setup = setup();
  await using screen = await renderMarkdown("[Readme](docs/readme.md)");
  await screen.openContextMenu();
  expect(offeredActions()).toEqual(["open", "reveal", "download", "copy-relative", "copy-full"]);
  await setAllowed(false);
  state.choose.mockResolvedValue("download");
  await screen.openContextMenu();
  expect(offeredActions()).toEqual(["download", "copy-relative", "copy-full"]);
  expect(state.download).toHaveBeenCalledWith("/work", expect.any(Promise));
  await expect(state.download.mock.lastCall![1]).resolves.toBe("/work/docs/readme.md");
  state.choose.mockResolvedValue("copy-full");
  await screen.openContextMenu();
  await vi.waitFor(() => expect(state.copy).toHaveBeenCalledWith("/work/docs/readme.md"));
  await act(async () => screen.anchor().click());
  expect(state.openFile).toHaveBeenCalledWith(threadRef, "docs/readme.md", undefined);
  expect(state.openEditor).not.toHaveBeenCalled();
});

it("copies a file link path over plain http, which has no async clipboard", async () => {
  using _setup = setup();
  await using screen = await renderMarkdown("[Readme](docs/readme.md)");
  const original = Object.getOwnPropertyDescriptor(Navigator.prototype, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
  const copied: string[] = [];
  const execCommand = vi.spyOn(document, "execCommand").mockImplementation(() => {
    copied.push((document.activeElement as HTMLTextAreaElement).value);
    return true;
  });
  try {
    state.choose.mockResolvedValue("copy-full");
    await screen.openContextMenu();
    await vi.waitFor(() => expect(copied).toEqual(["/work/docs/readme.md"]));
    expect(execCommand).toHaveBeenCalledWith("copy");
  } finally {
    execCommand.mockRestore();
    Reflect.deleteProperty(navigator, "clipboard");
    if (original) Object.defineProperty(Navigator.prototype, "clipboard", original);
  }
});

it.each(["link-to-thread"])("rechecks %s after a context menu returns", async (action) => {
  using _setup = setup();
  state.pullRequests = action === "unlink-from-thread" ? [linkedPullRequest] : [];
  const command = action === "link-to-thread" ? state.link : state.unlink;
  let choose: (action: string) => void = () => {
    throw new Error("Menu not opened");
  };
  state.choose.mockImplementationOnce(
    () =>
      new Promise<string>((resolve) => {
        choose = resolve;
      }),
  );
  await using screen = await renderMarkdown(`[Review](${linkedPullRequest.url})`);
  await screen.openContextMenu();
  expect(offeredActions()).toContain(action);
  await act(async () => {
    state.allowed = false;
    choose(action);
  });
  expect(command).not.toHaveBeenCalled();

  await setAllowed(true);
  state.choose.mockResolvedValue(action);
  await screen.openContextMenu();
  await vi.waitFor(() =>
    expect(command).toHaveBeenCalledExactlyOnceWith({
      environmentId: threadRef.environmentId,
      input: expect.objectContaining({
        threadId: threadRef.threadId,
        repository: "example/repo",
        number: 42,
      }),
    }),
  );
});

it("opens a remote environment's localhost link in the system browser through a forward", async () => {
  using _setup = setup();
  await using screen = await renderMarkdown("[App](http://localhost:3000/docs?x=1#top)");
  // Keeps the test page from following the link; React's handlers run before this.
  const stopNavigation = (event: Event) => event.preventDefault();
  window.addEventListener("click", stopNavigation);
  try {
    await userEvent.click(screen.anchor(), { modifiers: ["ControlOrMeta"] });
  } finally {
    window.removeEventListener("click", stopNavigation);
  }
  await vi.waitFor(() =>
    expect(state.openExternal).toHaveBeenCalledWith("http://localhost:45000/docs?x=1#top"),
  );
  expect(state.openExternal).not.toHaveBeenCalledWith("http://localhost:3000/docs?x=1#top");
});

it("opens an IPv6 loopback link in the system browser through a forward", async () => {
  using _setup = setup();
  await using screen = await renderMarkdown("[Preview](http://[::1]:5173/docs?x=1#top)");
  expect(screen.anchor().getAttribute("href")).toBe("http://[::1]:5173/docs?x=1#top");
  const stopNavigation = (event: Event) => event.preventDefault();
  window.addEventListener("click", stopNavigation);
  try {
    await userEvent.click(screen.anchor(), { modifiers: ["ControlOrMeta"] });
  } finally {
    window.removeEventListener("click", stopNavigation);
  }
  await vi.waitFor(() =>
    expect(state.openExternal).toHaveBeenCalledWith("http://localhost:45000/docs?x=1#top"),
  );
  expect(state.openExternal).not.toHaveBeenCalledWith("http://[::1]:5173/docs?x=1#top");
});

it("falls back to a remote private address on desktop when port forwarding is not granted", async () => {
  using _setup = setup();
  state.terminalOperate = false;
  state.preparedConnection = {
    httpBaseUrl: "http://192.168.1.25:3773",
    target: { _tag: "BearerConnectionTarget", connectionId: "saved:remote" },
  };
  await using screen = await renderMarkdown("[App](http://localhost:3000/docs?x=1#top)");
  const stopNavigation = (event: Event) => event.preventDefault();
  window.addEventListener("click", stopNavigation);
  try {
    await userEvent.click(screen.anchor(), { modifiers: ["ControlOrMeta"] });
  } finally {
    window.removeEventListener("click", stopNavigation);
  }
  await vi.waitFor(() =>
    expect(state.openExternal).toHaveBeenCalledWith("http://192.168.1.25:3000/docs?x=1#top"),
  );
});

it.each([
  { label: "without forwarding", terminalOperate: false },
  { label: "with forwarding available", terminalOperate: true },
])(
  "opens an SSH environment's own loopback asset URL directly on desktop $label",
  async ({ terminalOperate }) => {
    using _setup = setup();
    state.terminalOperate = terminalOperate;
    state.preparedConnection = {
      httpBaseUrl: "http://127.0.0.1:43123/",
      target: { _tag: "SshConnectionTarget" },
    };
    await using screen = await renderMarkdown(
      "[Report](http://127.0.0.1:43123/api/assets/report.html)",
    );
    const stopNavigation = (event: Event) => event.preventDefault();
    window.addEventListener("click", stopNavigation);
    try {
      await userEvent.click(screen.anchor(), { modifiers: ["ControlOrMeta"] });
    } finally {
      window.removeEventListener("click", stopNavigation);
    }
    await vi.waitFor(() =>
      expect(state.openExternal).toHaveBeenCalledWith(
        "http://127.0.0.1:43123/api/assets/report.html",
      ),
    );
  },
);

it("forwards a non-asset localhost link even when its port matches the SSH environment tunnel", async () => {
  using _setup = setup();
  state.preparedConnection = {
    httpBaseUrl: "http://127.0.0.1:43123/",
    target: { _tag: "SshConnectionTarget" },
  };
  await using screen = await renderMarkdown("[App](http://localhost:43123/docs)");
  const stopNavigation = (event: Event) => event.preventDefault();
  window.addEventListener("click", stopNavigation);
  try {
    await userEvent.click(screen.anchor(), { modifiers: ["ControlOrMeta"] });
  } finally {
    window.removeEventListener("click", stopNavigation);
  }
  await vi.waitFor(() =>
    expect(state.openExternal).toHaveBeenCalledWith("http://localhost:45000/docs"),
  );
  expect(state.openExternal).not.toHaveBeenCalledWith("http://localhost:43123/docs");
});

it.each([
  {
    label: "SSH loopback tunnel",
    connection: {
      httpBaseUrl: "http://127.0.0.1:43123",
      target: { _tag: "SshConnectionTarget" },
    },
  },
  {
    label: "relay host",
    connection: {
      httpBaseUrl: "https://remote.connect.t3.codes",
      target: { _tag: "RelayConnectionTarget" },
    },
  },
])(
  "refuses to open remote localhost on desktop without forwarding over a $label",
  async ({ connection }) => {
    using _setup = setup();
    state.terminalOperate = false;
    state.preparedConnection = connection;
    await using screen = await renderMarkdown("[App](http://localhost:3000/docs?x=1#top)");
    const stopNavigation = (event: Event) => event.preventDefault();
    window.addEventListener("click", stopNavigation);
    try {
      await userEvent.click(screen.anchor(), { modifiers: ["ControlOrMeta"] });
    } finally {
      window.removeEventListener("click", stopNavigation);
    }
    await expect.element(page.getByText("Unable to open in browser")).toBeVisible();
    expect(state.openExternal).not.toHaveBeenCalled();
  },
);
