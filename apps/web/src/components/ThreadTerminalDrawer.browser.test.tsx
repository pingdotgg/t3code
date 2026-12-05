import {
  applyTerminalAttachStreamEvent,
  EMPTY_TERMINAL_SESSION_STATE,
} from "@t3tools/client-runtime/state/terminal";
import {
  EnvironmentId,
  ThreadId,
  TerminalProcessChangedError,
  type ScopedThreadRef,
  type FilesystemEntryMetadata,
  type ResolvedKeybindingsConfig,
  type TerminalSummary,
} from "@t3tools/contracts";
import { Cause } from "effect";
import { compileResolvedKeybindingsConfig, DEFAULT_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { Atom, AsyncResult } from "effect/reactivity";
import type { GhosttyTerminalSurfaceOptions } from "~/terminal/ghostty/surface";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import { useRightPanelStore } from "../rightPanelStore";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { extractTerminalLinks } from "../terminal-links";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, fakeTimers, render } from "../../test/render";
import ThreadTerminalDrawer from "./ThreadTerminalDrawer";

const fixture = vi.hoisted(() => ({
  statusByThreadId: new Map<string, "starting" | "running" | "exited">(),
  supportsConditionalWrites: true,
  pendingSurfaces: [] as Array<() => void>,
  typeIntoSurface: null as ((data: string) => void) | null,
  pressKey: null as ((event: KeyboardEvent) => boolean) | null,
  writes: [] as Array<{ threadId: string; data: string; expectedPid?: number }>,
  writeFramings: [] as Array<{
    plainWrite?: "start" | "continue" | "end" | "abort";
    bracketedPaste?: "start" | "continue" | "end" | "abort";
  }>,
  messages: [] as string[],
  resets: [] as string[],
  sharedGrids: [] as Array<{ cols: number; rows: number } | null>,
  resetSessions: () => {},
  terminalMetadata: (
    _environmentId: EnvironmentId,
  ): Atom.Atom<AsyncResult.AsyncResult<ReadonlyArray<TerminalSummary>>> =>
    Atom.make(AsyncResult.success([])),
  setMetadataPid: (_thread: ScopedThreadRef, _pid: number) => {},
  setSession: (
    _thread: ScopedThreadRef,
    _status: "closed" | "starting" | "running" | "error",
    _version: number,
    _generation?: number,
    _error?: string | null,
  ) => {},
  setPendingSession: (_thread: ScopedThreadRef) => {},
  sessionEvent: (
    _thread: ScopedThreadRef,
    _type: "snapshot" | "restarted" | "closed" | "output",
    _pid = 123,
    _options?: {
      readonly history?: string;
      readonly incremental?: boolean;
      readonly sessionGeneration?: string;
      readonly sequence?: number;
      readonly data?: string;
      readonly cols?: number;
      readonly rows?: number;
      readonly error?: string;
    },
  ) => {},
  surfaceOptions: [] as GhosttyTerminalSurfaceOptions[],
  surfaceMounts: [] as HTMLElement[],
  reportedSize: null as { cols: number; rows: number } | null,
  resizeCommand: {},
  runWrite: (_input?: {
    threadId: string;
    data: string;
    expectedPid?: number;
    plainWrite?: "start" | "continue" | "end" | "abort";
    bracketedPaste?: "start" | "continue" | "end" | "abort";
  }): Promise<{ _tag: "Success" } | AsyncResult.Failure<void, unknown>> =>
    Promise.resolve({ _tag: "Success" }),
  runResize: (_input: unknown): Promise<AsyncResult.AsyncResult<unknown, unknown>> =>
    Promise.resolve(AsyncResult.success(undefined)),
  metadata: new Map<
    string,
    Atom.Writable<AsyncResult.AsyncResult<FilesystemEntryMetadata | null>>
  >(),
}));

// Every other surface method is a no-op; `then` stays undefined so awaiting the surface resolves to it.
const createFakeSurface = (): object =>
  new Proxy(
    {
      input: document.createElement("textarea"),
      write: (data: string) => fixture.messages.push(data),
      resetAndWrite: (data: string) => fixture.resets.push(data),
      setSharedGrid: (grid: { cols: number; rows: number } | null) =>
        fixture.sharedGrids.push(grid),
      // The real surface re-reports its measured grid.
      resendSize: () => {
        const size = fixture.reportedSize;
        if (size) fixture.surfaceOptions.at(-1)!.onResize(size.cols, size.rows);
      },
    },
    {
      get: (target, key) =>
        key === "then" ? undefined : key in target ? Reflect.get(target, key) : () => undefined,
    },
  );
vi.mock("~/terminal/ghostty/surface", () => ({
  GhosttyTerminalSurface: {
    create: (mount: HTMLElement, options: GhosttyTerminalSurfaceOptions) =>
      new Promise((resolve) => {
        fixture.surfaceOptions.push(options);
        fixture.surfaceMounts.push(mount);
        fixture.pendingSurfaces.push(() => {
          fixture.typeIntoSurface = options.onData;
          fixture.pressKey = options.beforeKey ?? null;
          resolve(createFakeSurface());
        });
      }),
  },
}));
vi.mock("../state/terminalSessions", async () => {
  const Atom = await import("effect/reactivity/Atom");
  // A strong map, not Atom.family: a family holds weakly, so a GC could hand setSession a new atom.
  const summary = (threadId: ThreadId, pid: number) => ({
    threadId,
    terminalId: "term-1",
    cwd: "/repo",
    worktreePath: null,
    status: "running" as const,
    pid,
    exitCode: null,
    exitSignal: null,
    hasRunningSubprocess: false,
    label: "Terminal 1",
    updatedAt: "2026-11-15T00:00:00.000Z",
  });
  const makeSession = (threadId: ThreadId) =>
    Atom.make<typeof EMPTY_TERMINAL_SESSION_STATE>({
      ...EMPTY_TERMINAL_SESSION_STATE,
      summary: summary(threadId, 123),
      pid: 123,
      supportsConditionalWrites: fixture.supportsConditionalWrites,
      status: fixture.statusByThreadId.get(threadId) ?? "closed",
      version: 1,
    }).pipe(Atom.keepAlive);
  let sessions = new Map<string, ReturnType<typeof makeSession>>();
  let pendingSnapshots = new Map<string, typeof EMPTY_TERMINAL_SESSION_STATE>();
  const session = (environmentId: EnvironmentId, threadId: ThreadId) => {
    const key = JSON.stringify([environmentId, threadId]);
    const atom = sessions.get(key) ?? makeSession(threadId);
    sessions.set(key, atom);
    return atom;
  };
  fixture.resetSessions = () => {
    sessions = new Map();
    pendingSnapshots = new Map();
  };
  const metadata = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<AsyncResult.AsyncResult<ReadonlyArray<TerminalSummary>>>(
      AsyncResult.waiting(AsyncResult.success([])),
    ).pipe(Atom.keepAlive),
  );
  fixture.terminalMetadata = metadata;
  fixture.setMetadataPid = (thread, pid) =>
    appAtomRegistry.set(
      metadata(thread.environmentId),
      AsyncResult.waiting(AsyncResult.success([summary(thread.threadId, pid)])),
    );
  fixture.setSession = (thread, status, version, generation, error = null) => {
    appAtomRegistry.set(session(thread.environmentId, thread.threadId), {
      ...EMPTY_TERMINAL_SESSION_STATE,
      status,
      version,
      error,
      ...(generation === undefined
        ? {}
        : { output: { ...EMPTY_TERMINAL_SESSION_STATE.output, generation } }),
    });
  };
  fixture.setPendingSession = (thread) => {
    const key = JSON.stringify([thread.environmentId, thread.threadId]);
    const atom = session(thread.environmentId, thread.threadId);
    const current = appAtomRegistry.get(atom);
    if (current.version > 0) pendingSnapshots.set(key, current);
    appAtomRegistry.set(atom, {
      ...EMPTY_TERMINAL_SESSION_STATE,
      status: "running",
      version: 0,
    });
  };
  fixture.sessionEvent = (thread, type, pid = 123, options = {}) => {
    const key = JSON.stringify([thread.environmentId, thread.threadId]);
    const atom = session(thread.environmentId, thread.threadId);
    const current = pendingSnapshots.get(key) ?? appAtomRegistry.get(atom);
    pendingSnapshots.delete(key);
    appAtomRegistry.set(atom, {
      ...current,
      ...applyTerminalAttachStreamEvent(current, {
        threadId: thread.threadId,
        terminalId: "term-1",
        ...(type === "closed"
          ? { type }
          : type === "output"
            ? {
                type,
                data: options.data ?? "",
                ...(options.sequence === undefined ? {} : { sequence: options.sequence }),
              }
            : {
                type,
                snapshot: {
                  threadId: thread.threadId,
                  terminalId: "term-1",
                  cwd: "/repo",
                  worktreePath: null,
                  status: "running",
                  pid,
                  supportsConditionalWrites: fixture.supportsConditionalWrites,
                  history: options.history ?? "",
                  ...(options.incremental === undefined
                    ? {}
                    : { incremental: options.incremental }),
                  ...(options.sessionGeneration === undefined
                    ? {}
                    : { sessionGeneration: options.sessionGeneration }),
                  ...(options.sequence === undefined ? {} : { sequence: options.sequence }),
                  ...(options.cols === undefined ? {} : { cols: options.cols }),
                  ...(options.rows === undefined ? {} : { rows: options.rows }),
                  ...(options.error === undefined ? {} : { error: options.error }),
                  exitCode: null,
                  exitSignal: null,
                  label: "Terminal 1",
                  updatedAt: "2026-11-15T00:00:00.000Z",
                },
              }),
      }),
    });
  };
  return {
    attachedTerminalSessionAtom: (environmentId: EnvironmentId, terminal: { threadId: ThreadId }) =>
      session(environmentId, terminal.threadId),
  };
});
vi.mock("../state/session", () => ({
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand:
    (command: object) =>
    async (args: {
      input: {
        threadId: string;
        data?: string;
        expectedPid?: number;
        plainWrite?: "start" | "continue" | "end" | "abort";
        bracketedPaste?: "start" | "continue" | "end" | "abort";
      };
    }) => {
      if (command === fixture.resizeCommand) return fixture.runResize(args);
      if (args.input.data !== undefined) {
        const { threadId, data, expectedPid, plainWrite, bracketedPaste } = args.input;
        fixture.writes.push({
          threadId,
          data,
          ...(expectedPid === undefined ? {} : { expectedPid }),
        });
        fixture.writeFramings.push({
          ...(plainWrite === undefined ? {} : { plainWrite }),
          ...(bracketedPaste === undefined ? {} : { bracketedPaste }),
        });
        return fixture.runWrite({
          threadId,
          data,
          ...(expectedPid === undefined ? {} : { expectedPid }),
          ...(plainWrite === undefined ? {} : { plainWrite }),
          ...(bracketedPaste === undefined ? {} : { bracketedPaste }),
        });
      }
      return { _tag: "Success" };
    },
}));
// The commands are replaced above; importing their runtime would connect a client.
vi.mock("../state/server", async () => {
  const Atom = await import("effect/reactivity/Atom");
  const config = Atom.make(null);
  return { serverEnvironment: { configValueAtom: () => config } };
});
vi.mock("../state/terminal", () => ({
  terminalEnvironment: {
    write: {},
    resize: fixture.resizeCommand,
    metadata: ({ environmentId }: { environmentId: EnvironmentId }) =>
      fixture.terminalMetadata(environmentId),
  },
}));
vi.mock("../state/preview", () => ({ previewEnvironment: { open: {} } }));
vi.mock("../state/projects", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  return {
    projectEnvironment: {
      fileMetadata: ({
        environmentId,
        input,
      }: {
        environmentId: string;
        input: { path: string };
      }) => {
        const key = JSON.stringify([environmentId, input.path]);
        let atom = fixture.metadata.get(key);
        if (!atom) {
          atom = Atom.make<AsyncResult.AsyncResult<FilesystemEntryMetadata | null>>(
            AsyncResult.success(null),
          );
          fixture.metadata.set(key, atom);
        }
        return atom;
      },
    },
  };
});
vi.mock("../editorPreferences", () => ({ useOpenInPreferredEditor: () => () => {} }));
vi.mock("./preview/openTerminalLinkInPreview", () => ({ openTerminalLinkInPreview: () => {} }));
vi.mock("~/localApi", () => ({ readLocalApi: () => null }));
vi.mock("../hooks/useSettings", async () => {
  const { DEFAULT_CLIENT_SETTINGS } = await import("@t3tools/contracts/settings");
  return {
    useClientSettings: <T,>(select: (settings: typeof DEFAULT_CLIENT_SETTINGS) => T) =>
      select(DEFAULT_CLIENT_SETTINGS),
    ensureClientSettingsHydrated: async () => {},
    getClientSettings: () => DEFAULT_CLIENT_SETTINGS,
  };
});

function Drawer(props: {
  threadRef: ScopedThreadRef;
  cwd?: string;
  visible?: boolean;
  onCloseTerminal: (terminalId: string, threadRef?: ScopedThreadRef) => void;
  keybindings?: ResolvedKeybindingsConfig;
  terminalIds?: string[];
  activeTerminalId?: string;
  onActiveTerminalChange?: (terminalId: string) => void;
}) {
  const terminalIds = props.terminalIds ?? ["term-1"];
  const activeTerminalId = props.activeTerminalId ?? "term-1";
  return (
    <ThreadTerminalDrawer
      threadRef={props.threadRef}
      threadId={props.threadRef.threadId}
      cwd={props.cwd ?? "/repo"}
      height={240}
      terminalIds={terminalIds}
      activeTerminalId={activeTerminalId}
      terminalGroups={[{ id: "group-1", terminalIds }]}
      activeTerminalGroupId="group-1"
      onSplitTerminal={() => {}}
      onSplitTerminalVertical={() => {}}
      onNewTerminal={() => {}}
      onActiveTerminalChange={props.onActiveTerminalChange ?? (() => {})}
      onCloseTerminal={props.onCloseTerminal}
      onHeightChange={() => {}}
      onAddTerminalContext={() => {}}
      keybindings={props.keybindings ?? []}
      {...(props.visible === undefined ? {} : { visible: props.visible })}
    />
  );
}

function setup(originalStatus: "starting" | "running" | "exited" = "exited") {
  fixture.resetSessions();
  const original: ScopedThreadRef = {
    environmentId: EnvironmentId.make(`environment-a-${expect.getState().currentTestName}`),
    threadId: ThreadId.make("thread-a"),
  };
  const other: ScopedThreadRef = {
    environmentId: EnvironmentId.make(`environment-b-${expect.getState().currentTestName}`),
    threadId: ThreadId.make("thread-b"),
  };
  fixture.statusByThreadId = new Map([
    [original.threadId, originalStatus],
    [other.threadId, "running"],
  ]);
  fixture.pendingSurfaces = [];
  fixture.typeIntoSurface = null;
  fixture.pressKey = null;
  fixture.writes = [];
  fixture.writeFramings = [];
  fixture.messages = [];
  fixture.resets = [];
  fixture.sharedGrids = [];
  fixture.surfaceOptions = [];
  fixture.surfaceMounts = [];
  fixture.reportedSize = null;
  fixture.runResize = () => Promise.resolve(AsyncResult.success(undefined));
  fixture.runWrite = () => Promise.resolve({ _tag: "Success" });
  fixture.supportsConditionalWrites = true;
  fixture.metadata.clear();
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  useTerminalUiStateStore.setState(useTerminalUiStateStore.getInitialState());
  return { original, other };
}

it("drops input until the shell runs instead of failing a write for every key", async () => {
  const { original } = setup("starting");
  fixture.setSession(original, "closed", 0);
  await using _screen = await render(<Drawer threadRef={original} onCloseTerminal={() => {}} />);
  await act(async () => {
    fixture.pendingSurfaces.shift()?.();
  });
  const clearShortcut = () => new KeyboardEvent("keydown", { key: "l", ctrlKey: true });
  fixture.typeIntoSurface?.("before attach");
  fixture.pressKey?.(clearShortcut());
  await act(() => fixture.setSession(original, "running", 0));
  fixture.typeIntoSurface?.("stale metadata");
  fixture.pressKey?.(clearShortcut());
  await act(() => fixture.setSession(original, "starting", 1));
  fixture.typeIntoSurface?.("early");
  fixture.pressKey?.(clearShortcut());
  expect(fixture.writes).toEqual([]);
  await act(() => fixture.setSession(original, "running", 1));
  fixture.typeIntoSurface?.("ready");
  fixture.pressKey?.(clearShortcut());
  expect(fixture.writes).toEqual([
    { threadId: original.threadId, data: "ready" },
    { threadId: original.threadId, data: "\u000c" },
  ]);
});

it("switches terminals from a click anywhere on an inactive terminal tab", async () => {
  const { original } = setup();
  const onActiveTerminalChange = vi.fn();
  await using screen = await render(
    <Drawer
      threadRef={original}
      onCloseTerminal={() => {}}
      terminalIds={["term-1", "term-2"]}
      activeTerminalId="term-2"
      onActiveTerminalChange={onActiveTerminalChange}
    />,
  );
  const label = screen.getByRole("button", { name: "Terminal 1", exact: true }).element();
  const tab = label.parentElement!;
  const { width, height } = tab.getBoundingClientRect();
  await userEvent.click(tab, { position: { x: width - 3, y: height / 2 } });
  await userEvent.click(tab, { position: { x: width / 2, y: 1 } });
  expect(onActiveTerminalChange.mock.calls).toEqual([["term-1"], ["term-1"]]);
});

it("activates a split pane whose running app stops pointer events for mouse reporting", async () => {
  const { original } = setup();
  const onActiveTerminalChange = vi.fn();
  await using _screen = await render(
    <Drawer
      threadRef={original}
      onCloseTerminal={() => {}}
      terminalIds={["term-1", "term-2"]}
      activeTerminalId="term-2"
      onActiveTerminalChange={onActiveTerminalChange}
    />,
  );
  expect(fixture.surfaceMounts).toHaveLength(2);
  for (const mount of fixture.surfaceMounts) {
    mount.addEventListener("pointerdown", (event) => event.stopPropagation());
    mount.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
  }
  expect(onActiveTerminalChange.mock.calls).toEqual([["term-1"]]);
});

it("closes an exited terminal on its own thread after navigating to one reusing its ID", async () => {
  const { original, other } = setup();
  const onCloseTerminal = vi.fn();
  await using screen = await render(
    <Drawer threadRef={original} onCloseTerminal={onCloseTerminal} />,
  );
  using _timers = fakeTimers();
  // The exit is seen once the surface loads, and its close waits for the next task.
  await act(async () => {
    fixture.pendingSurfaces.shift()?.();
  });
  await screen.rerender(<Drawer threadRef={other} onCloseTerminal={onCloseTerminal} />);
  await act(async () => {
    vi.runOnlyPendingTimers();
  });
  expect(onCloseTerminal.mock.calls).toEqual([["term-1", original]]);
});

it("closes a terminal that another client closed while its surface was loading", async () => {
  const { original } = setup("running");
  const onCloseTerminal = vi.fn();
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <Drawer threadRef={original} onCloseTerminal={onCloseTerminal} />
    </AppAtomRegistryProvider>,
  );
  using _timers = fakeTimers();
  await act(() => fixture.sessionEvent(original, "closed"));
  await act(async () => {
    fixture.pendingSurfaces.shift()?.();
  });
  await act(async () => {
    vi.runOnlyPendingTimers();
  });
  expect(onCloseTerminal.mock.calls).toEqual([["term-1", original]]);
});

// Thread navigation defaults have no `!terminalFocus`, so they apply in a focused terminal.
it("hands thread navigation shortcuts from a focused terminal back to the app", async () => {
  const { other: threadRef } = setup();
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
  useRightPanelStore.getState().openBrowser(threadRef, null);
  await using _screen = await render(
    <Drawer
      threadRef={threadRef}
      onCloseTerminal={() => {}}
      keybindings={compileResolvedKeybindingsConfig([
        ...DEFAULT_KEYBINDINGS,
        { key: "ctrl+r", command: "thread.next", when: "!previewOpen" },
        { key: "ctrl+g", command: "thread.previous", when: "terminalOpen" },
      ])}
    />,
  );
  await act(async () => {
    fixture.pendingSurfaces.shift()?.();
  });
  const terminalHandles = (key: string, code: string, shiftKey = true) =>
    fixture.surfaceOptions
      .at(-1)!
      .beforeKey(new KeyboardEvent("keydown", { key, code, ctrlKey: true, shiftKey }));

  expect([terminalHandles("{", "BracketLeft"), terminalHandles("}", "BracketRight")]).toEqual([
    false,
    false,
  ]);
  expect(terminalHandles("C", "KeyC")).toBe(true);
  // Sidebar sees the open preview and the closed drawer and rejects these, so the shell keeps them.
  expect([terminalHandles("r", "KeyR", false), terminalHandles("g", "KeyG", false)]).toEqual([
    true,
    true,
  ]);
});

it("hands terminal shortcuts to the app only when their drawer condition holds", async () => {
  const { other: threadRef } = setup();
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
  await using _screen = await render(
    <Drawer
      threadRef={threadRef}
      onCloseTerminal={() => {}}
      keybindings={compileResolvedKeybindingsConfig([
        ...DEFAULT_KEYBINDINGS,
        { key: "ctrl+r", command: "terminal.new", when: "terminalOpen" },
        { key: "ctrl+g", command: "terminal.split", when: "terminalOpen" },
        { key: "ctrl+y", command: "terminal.new", when: "!terminalOpen" },
        { key: "ctrl+u", command: "terminal.toggle", when: "!previewOpen" },
        { key: "ctrl+b", command: "terminal.new", when: "!terminalOpen && !rightPanelOpen" },
      ])}
    />,
  );
  await act(async () => {
    fixture.pendingSurfaces.shift()?.();
  });
  const terminalHandles = (key: string) =>
    fixture.surfaceOptions
      .at(-1)!
      .beforeKey(
        new KeyboardEvent("keydown", { key, code: `Key${key.toUpperCase()}`, ctrlKey: true }),
      );

  // The drawer is closed, as when this terminal lives in the right panel.
  expect(["r", "g", "y"].map(terminalHandles)).toEqual([true, true, false]);
  useTerminalUiStateStore.getState().setTerminalOpen(threadRef, true);
  expect(["r", "g", "y"].map(terminalHandles)).toEqual([false, false, true]);
  // The app rejects these with the preview open in the right panel, so the shell keeps them.
  useTerminalUiStateStore.getState().setTerminalOpen(threadRef, false);
  expect(["u", "b"].map(terminalHandles)).toEqual([false, false]);
  useRightPanelStore.getState().openBrowser(threadRef, null);
  expect(["u", "b"].map(terminalHandles)).toEqual([true, true]);
});

it("only activates terminal paths confirmed to exist on their environment", async () => {
  const { other: threadRef } = setup();
  const key = (path: string) => JSON.stringify([threadRef.environmentId, path]);
  const pending = Atom.make<AsyncResult.AsyncResult<FilesystemEntryMetadata | null>>(
    AsyncResult.initial(),
  );
  fixture.metadata.set(key("/repo/src/main.ts"), pending);
  fixture.metadata.set(
    key("/repo/src/…notes.ts"),
    Atom.make<AsyncResult.AsyncResult<FilesystemEntryMetadata | null>>(
      AsyncResult.success<FilesystemEntryMetadata | null>({ kind: "file" }),
    ),
  );
  fixture.metadata.set(
    key("/repo/src"),
    Atom.make<AsyncResult.AsyncResult<FilesystemEntryMetadata | null>>(
      AsyncResult.success<FilesystemEntryMetadata | null>({ kind: "directory" }),
    ),
  );
  await using screen = await render(
    <AppAtomRegistryProvider>
      <Drawer threadRef={threadRef} onCloseTerminal={() => {}} />
    </AppAtomRegistryProvider>,
  );
  await act(async () => {
    fixture.pendingSurfaces.shift()?.();
  });
  const canActivate = (text: string) => fixture.surfaceOptions.at(-1)!.canActivateLink!(text);
  const validate = (text: string) => fixture.surfaceOptions.at(-1)!.validateLink!(text);
  const hover = (text: string | null, fallback?: string) =>
    act(() => fixture.surfaceOptions.at(-1)!.onLinkHover!(text, fallback));

  expect(canActivate("https://example.com")).toBe(true);
  for (const branch of ["t3/fix-html-image-details", "t3/fix-html-…mage-details"]) {
    const candidates = extractTerminalLinks(branch);
    expect(candidates.length).toBeGreaterThan(0);
    for (const candidate of candidates) {
      expect(canActivate(candidate.text)).toBe(false);
      await hover(candidate.text);
      expect(canActivate(candidate.text)).toBe(false);
      expect(await validate(candidate.text)).toBe(false);
    }
  }
  const pressedValidation = validate("src/main.ts:12:7");
  await hover("src/main.ts:12:7");
  expect(canActivate("src/main.ts:12:7")).toBe(false);
  await act(async () => {
    appAtomRegistry.set(pending, AsyncResult.success({ kind: "file" }));
  });
  expect(canActivate("src/main.ts:12:7")).toBe(true);
  expect(await pressedValidation).toBe(true);
  expect(canActivate("missing/file.ts")).toBe(false);
  await hover("missing/file.ts");
  expect(canActivate("missing/file.ts")).toBe(false);
  for (const path of ["/repo/src/…notes.ts", "/repo/src"]) {
    await hover(path);
    expect(canActivate(path)).toBe(true);
  }
  const grepHit = Atom.make<AsyncResult.AsyncResult<FilesystemEntryMetadata | null>>(
    AsyncResult.initial(),
  );
  fixture.metadata.set(key("/repo/src/a.js:1:function"), grepHit);
  fixture.metadata.set(
    key("/repo/src/a.js"),
    Atom.make<AsyncResult.AsyncResult<FilesystemEntryMetadata | null>>(
      AsyncResult.success<FilesystemEntryMetadata | null>({ kind: "file" }),
    ),
  );
  await hover("./src/a.js:1:function", "./src/a.js:1");
  expect(canActivate("./src/a.js:1")).toBe(false);
  await act(async () => {
    appAtomRegistry.set(grepHit, AsyncResult.success(null));
  });
  expect(canActivate("./src/a.js:1:function")).toBe(false);
  expect(canActivate("./src/a.js:1")).toBe(true);
  fixture.metadata.set(
    key("/repo/src:1:22:DD"),
    Atom.make<AsyncResult.AsyncResult<FilesystemEntryMetadata | null>>(
      AsyncResult.success<FilesystemEntryMetadata | null>({ kind: "directory" }),
    ),
  );
  await hover("/repo/src:1:22:DD", "/repo/src:1:22");
  expect(canActivate("/repo/src:1:22:DD")).toBe(true);
  expect(canActivate("/repo/src:1:22")).toBe(false);
  await hover(null);
  expect(canActivate("/repo/src")).toBe(false);
  fixture.metadata.set(
    key("/home/alice/notes.ts"),
    Atom.make<AsyncResult.AsyncResult<FilesystemEntryMetadata | null>>(
      AsyncResult.success<FilesystemEntryMetadata | null>({ kind: "file" }),
    ),
  );
  await screen.rerender(
    <AppAtomRegistryProvider>
      <Drawer threadRef={threadRef} cwd="/home/alice/project" onCloseTerminal={() => {}} />
    </AppAtomRegistryProvider>,
  );
  await act(async () => {
    fixture.pendingSurfaces.shift()?.();
  });
  expect(await validate("~/notes.ts:5:2")).toBe(true);
  await hover("~/notes.ts:5:2");
  expect(canActivate("~/notes.ts:5:2")).toBe(true);
});

it("drops the rest of a split paste when the shell restarts mid-paste", async () => {
  const { other: threadRef } = setup();
  let settleWrite = () => {};
  fixture.runWrite = () =>
    new Promise((resolve) => {
      settleWrite = () => resolve({ _tag: "Success" });
    });
  await using _screen = await render(<Drawer threadRef={threadRef} onCloseTerminal={() => {}} />);
  await act(async () => {
    fixture.pendingSurfaces.shift()?.();
  });
  fixture.typeIntoSurface?.("p".repeat(70_000));
  await act(async () => {
    fixture.sessionEvent(threadRef, "restarted");
    settleWrite();
  });
  fixture.typeIntoSurface?.("after");
  expect(fixture.writes.map(({ data }) => data.length)).toEqual([65_536, 5]);
});

it.each([
  { pid: 123, guarded: true, recovers: true },
  { pid: 456, guarded: true, recovers: true },
  { pid: 123, guarded: false, recovers: true },
  { pid: 456, guarded: false, recovers: false },
])(
  "recovers interrupted paste with conditional writes $guarded and attachment PID $pid",
  async ({ pid, guarded, recovers }) => {
    const { other: threadRef } = setup();
    fixture.supportsConditionalWrites = guarded;
    if (!guarded) fixture.setMetadataPid(threadRef, 123);
    let settleWrite = () => {};
    fixture.runWrite = () =>
      new Promise((resolve) => {
        settleWrite = () => {
          fixture.runWrite = () => Promise.resolve({ _tag: "Success" });
          resolve({ _tag: "Success" });
        };
      });
    await using _screen = await render(<Drawer threadRef={threadRef} onCloseTerminal={() => {}} />);
    await act(async () => {
      fixture.pendingSurfaces.shift()?.();
    });
    const large = `\x1b[200~${"p".repeat(70_000)}\x1b[201~`;
    fixture.typeIntoSurface?.(large);
    await act(async () => {
      fixture.sessionEvent(threadRef, "snapshot", pid);
      settleWrite();
    });
    await act(async () => {
      fixture.typeIntoSurface?.("after");
    });
    expect(
      fixture.messages.filter((message) => message.includes("paste interrupted")),
    ).toHaveLength(1);
    const identity = guarded ? { expectedPid: 123 } : {};
    expect(fixture.writes.map(({ threadId: _, ...write }) => write)).toEqual([
      { data: large.slice(0, 65_536), ...identity },
      ...(recovers ? [{ data: "\x1b[201~", ...identity }] : []),
      { data: "after" },
    ]);
  },
);

it.each(["metadata first", "closed"] as const)(
  "clears legacy paste recovery when the process is gone (%s)",
  async (change) => {
    const { other: threadRef } = setup();
    fixture.supportsConditionalWrites = false;
    fixture.setMetadataPid(threadRef, 123);
    let failWrite = () => {};
    fixture.runWrite = () =>
      new Promise((resolve) => {
        failWrite = () => {
          fixture.runWrite = () => Promise.resolve({ _tag: "Success" });
          resolve(AsyncResult.failure(Cause.die(new Error("acknowledgement lost"))));
        };
      });
    await using _screen = await render(<Drawer threadRef={threadRef} onCloseTerminal={() => {}} />);
    await act(async () => {
      fixture.pendingSurfaces.shift()?.();
    });
    const paste = `\x1b[200~${"p".repeat(70_000)}\x1b[201~`;
    fixture.typeIntoSurface?.(paste);
    await act(async () => {
      if (change === "closed") fixture.sessionEvent(threadRef, "closed");
      else fixture.setMetadataPid(threadRef, 456);
      failWrite();
    });
    expect(fixture.writes.map(({ data }) => data)).toEqual([paste.slice(0, 65_536)]);
    await act(async () => {
      // After close, reopen without a PID change to expose any stale recovery obligation.
      fixture.sessionEvent(threadRef, "snapshot", change === "closed" ? 123 : 456);
      fixture.typeIntoSurface?.("after");
    });
    expect(fixture.writes.map(({ data }) => data)).toEqual([paste.slice(0, 65_536), "after"]);
  },
);

it("stops a split paste on its original process once that process is replaced", async () => {
  const { other: threadRef } = setup();
  fixture.runWrite = async () =>
    fixture.writes.length >= 2 && fixture.writes.at(-1)?.expectedPid !== undefined
      ? AsyncResult.failure(Cause.fail(new TerminalProcessChangedError()))
      : { _tag: "Success" };
  await using _screen = await render(<Drawer threadRef={threadRef} onCloseTerminal={() => {}} />);
  await act(async () => {
    fixture.pendingSurfaces.shift()?.();
  });
  const paste = `\x1b[200~${"p".repeat(140_000)}\x1b[201~`;
  await act(async () => {
    fixture.typeIntoSurface?.(paste);
    fixture.typeIntoSurface?.("after");
  });
  expect(fixture.writes.map(({ data, expectedPid }) => ({ data, expectedPid }))).toEqual([
    { data: paste.slice(0, 65_536), expectedPid: 123 },
    { data: paste.slice(65_536, 131_072), expectedPid: 123 },
    { data: "\x1b[201~", expectedPid: 123 },
    { data: "after", expectedPid: undefined },
  ]);
});

it("closes an interrupted paste after disposal before input from a remounted view", async () => {
  const { other: threadRef } = setup();
  let settleWrite = () => {};
  fixture.runWrite = () =>
    new Promise((resolve) => {
      settleWrite = () => {
        fixture.runWrite = () => Promise.resolve({ _tag: "Success" });
        resolve({ _tag: "Success" });
      };
    });
  await using screen = await render(<Drawer threadRef={threadRef} onCloseTerminal={() => {}} />);
  await act(async () => {
    fixture.pendingSurfaces.shift()?.();
  });
  const large = `\x1b[200~${"p".repeat(70_000)}\x1b[201~`;
  fixture.typeIntoSurface?.(large);
  fixture.typeIntoSurface?.("stale");
  await screen.rerender(<div />);
  await act(async () => {
    settleWrite();
  });
  await screen.rerender(<Drawer threadRef={threadRef} onCloseTerminal={() => {}} />);
  await act(async () => {
    fixture.pendingSurfaces.shift()?.();
  });
  await act(async () => {
    fixture.typeIntoSurface?.("after");
  });
  expect(fixture.writes.map(({ data }) => data.length)).toEqual([65_536, 6, 5]);
});

it("resends a failed resize once in each writable session", async () => {
  const { other: threadRef } = setup();
  const resizes: unknown[] = [];
  const failure = AsyncResult.failure(Cause.die(new Error("resize rejected")));
  let failFirstResize = () => {};
  fixture.runResize = (input) => {
    resizes.push(input);
    if (resizes.length > 1) return Promise.resolve(failure);
    return new Promise((resolve) => {
      failFirstResize = () => resolve(failure);
    });
  };
  await using _screen = await render(<Drawer threadRef={threadRef} onCloseTerminal={() => {}} />);
  await act(async () => {
    fixture.pendingSurfaces.shift()?.();
  });
  await act(async () => {
    fixture.reportedSize = { cols: 57, rows: 41 };
    fixture.surfaceOptions.at(-1)!.onResize(57, 41);
  });
  // The first request fails while the attachment reconnects, so its retry is not sent.
  await act(async () => {
    fixture.setSession(threadRef, "running", 0, 1);
    failFirstResize();
  });
  expect(resizes).toHaveLength(1);
  await act(async () => {
    fixture.setSession(threadRef, "running", 1, 2);
  });
  const resize = {
    environmentId: threadRef.environmentId,
    input: { threadId: threadRef.threadId, terminalId: "term-1", cols: 57, rows: 41 },
  };
  expect(resizes).toEqual([resize, resize, resize]);
});

it("detaches the live terminal stream while hidden and appends incremental output when shown", async () => {
  const { other: threadRef } = setup();
  fixture.setSession(threadRef, "closed", 0);
  await using screen = await render(
    <Drawer threadRef={threadRef} visible onCloseTerminal={() => {}} />,
  );
  await act(async () => {
    fixture.pendingSurfaces.shift()?.();
  });
  await act(async () => {
    fixture.sessionEvent(threadRef, "snapshot", 123, {
      history: "initial\r\n",
      sessionGeneration: "gen-1",
      sequence: 1,
    });
  });
  expect(fixture.resets).toEqual(["initial\r\n"]);
  expect(fixture.surfaceOptions).toHaveLength(1);

  // Hiding keeps the Ghostty surface warm but stops subscribing to live session updates.
  await screen.rerender(
    <Drawer threadRef={threadRef} visible={false} onCloseTerminal={() => {}} />,
  );
  expect(fixture.surfaceOptions).toHaveLength(1);
  fixture.messages.length = 0;
  fixture.resets.length = 0;

  await act(async () => {
    fixture.sessionEvent(threadRef, "output", 123, { data: "while-hidden\r\n", sequence: 2 });
  });
  expect(fixture.messages).toEqual([]);
  expect(fixture.resets).toEqual([]);

  // Showing again re-subscribes and appends missed delta without resetting Ghostty.
  await screen.rerender(<Drawer threadRef={threadRef} visible onCloseTerminal={() => {}} />);
  await act(async () => {
    fixture.sessionEvent(threadRef, "snapshot", 123, {
      history: "incremental-delta\r\n",
      incremental: true,
      sessionGeneration: "gen-1",
      sequence: 3,
    });
  });
  expect(fixture.surfaceOptions).toHaveLength(1);
  expect(fixture.resets).toEqual([]);
  expect(fixture.messages).toEqual(["while-hidden\r\n", "incremental-delta\r\n"]);
});

it("keeps shared grid and avoids duplicate errors while awaiting incremental re-attach", async () => {
  const { other: threadRef } = setup();
  fixture.setSession(threadRef, "closed", 0);
  await using screen = await render(
    <Drawer threadRef={threadRef} visible onCloseTerminal={() => {}} />,
  );
  await act(async () => {
    fixture.pendingSurfaces.shift()?.();
  });
  await act(async () => {
    fixture.sessionEvent(threadRef, "snapshot", 123, {
      history: "initial\r\n",
      sessionGeneration: "gen-1",
      sequence: 1,
      cols: 120,
      rows: 40,
      error: "Previous shell warning",
    });
  });
  expect(fixture.sharedGrids.at(-1)).toEqual({ cols: 120, rows: 40 });
  expect(fixture.messages.some((line) => line.includes("Previous shell warning"))).toBe(true);

  await screen.rerender(
    <Drawer threadRef={threadRef} visible={false} onCloseTerminal={() => {}} />,
  );
  fixture.sharedGrids.length = 0;
  fixture.messages.length = 0;
  fixture.resets.length = 0;

  // Re-showing while the incremental attach reply is pending exposes version: 0 / grid: null / error: null.
  await act(async () => {
    fixture.setPendingSession(threadRef);
  });
  await screen.rerender(<Drawer threadRef={threadRef} visible onCloseTerminal={() => {}} />);
  // Metadata updates while still pending must not clear the shared grid or previous error either.
  await act(async () => {
    fixture.setPendingSession(threadRef);
  });
  expect(fixture.sharedGrids).toEqual([]);

  await act(async () => {
    fixture.sessionEvent(threadRef, "snapshot", 123, {
      history: "delta\r\n",
      incremental: true,
      sessionGeneration: "gen-1",
      sequence: 2,
      cols: 120,
      rows: 40,
      error: "Previous shell warning",
    });
  });
  expect(fixture.sharedGrids).toEqual([{ cols: 120, rows: 40 }]);
  expect(fixture.resets).toEqual([]);
  expect(fixture.messages).toEqual(["delta\r\n"]);

  // A real version: 0 attach failure must still surface its error message.
  await act(async () => {
    fixture.setSession(threadRef, "error", 0, undefined, "Attach failed");
  });
  expect(fixture.messages.some((line) => line.includes("Attach failed"))).toBe(true);
});

it.each(["\x03", "\x04"])(
  "cancels a queued split paste with %j without printing a superseded chunk error",
  async (control) => {
    const { other: threadRef } = setup();
    let failFirstChunk = () => {};
    fixture.runWrite = (input) => {
      if (input?.plainWrite === "start") {
        return new Promise((resolve) => {
          failFirstChunk = () =>
            resolve(
              AsyncResult.failure(
                Cause.die(new Error("Input cancelled before the shell was ready")),
              ),
            );
        });
      }
      return Promise.resolve({ _tag: "Success" });
    };
    await using _screen = await render(
      <Drawer threadRef={threadRef} visible onCloseTerminal={() => {}} />,
    );
    await act(async () => {
      fixture.pendingSurfaces.shift()?.();
    });
    await act(async () => {
      fixture.sessionEvent(threadRef, "snapshot", 123, {
        sessionGeneration: "gen-1",
        sequence: 1,
      });
    });

    const large = "p".repeat(140_000);
    fixture.typeIntoSurface?.(large);
    fixture.typeIntoSurface?.("\r");
    await act(async () => {
      fixture.typeIntoSurface?.(control);
    });
    expect(fixture.writes.map(({ data }) => data)).toEqual([large.slice(0, 65_536), control]);

    await act(async () => {
      failFirstChunk();
    });
    await act(async () => {
      fixture.typeIntoSurface?.("next");
    });

    expect(fixture.writes.map(({ data, expectedPid }) => ({ data, expectedPid }))).toEqual([
      { data: large.slice(0, 65_536), expectedPid: 123 },
      { data: control, expectedPid: undefined },
      { data: "", expectedPid: 123 },
      { data: "next", expectedPid: undefined },
    ]);
    expect(fixture.writeFramings).toEqual([
      { plainWrite: "start" },
      {},
      { plainWrite: "abort" },
      {},
    ]);
    expect(fixture.messages).toEqual([]);
  },
);

it("drops hidden queued paste chunks without bogus errors and resumes input and interrupts when shown", async () => {
  const { other: threadRef } = setup();
  let settleHeld = () => {};
  const holdNextWrite = () => {
    fixture.runWrite = () =>
      new Promise((resolve) => {
        settleHeld = () => {
          fixture.runWrite = () => Promise.resolve({ _tag: "Success" });
          resolve({ _tag: "Success" });
        };
      });
  };
  await using screen = await render(
    <Drawer threadRef={threadRef} visible onCloseTerminal={() => {}} />,
  );
  await act(async () => {
    fixture.pendingSurfaces.shift()?.();
  });
  await act(async () => {
    fixture.sessionEvent(threadRef, "snapshot", 123, {
      sessionGeneration: "gen-1",
      sequence: 1,
    });
  });

  // Hide while a split paste is queued behind an in-flight write: zero paste chunks dispatch and no error prints.
  holdNextWrite();
  fixture.typeIntoSurface?.("first");
  fixture.typeIntoSurface?.("p".repeat(70_000));
  fixture.typeIntoSurface?.("queued-hidden");
  await screen.rerender(
    <Drawer threadRef={threadRef} visible={false} onCloseTerminal={() => {}} />,
  );
  await act(async () => {
    settleHeld();
  });
  expect(fixture.writes.map(({ data }) => data)).toEqual(["first"]);
  expect(fixture.messages).toEqual([]);

  // Resume with incremental re-attach and confirm normal input, Ctrl+C, and Ctrl+D dispatch cleanly.
  await act(async () => {
    fixture.setPendingSession(threadRef);
  });
  await screen.rerender(<Drawer threadRef={threadRef} visible onCloseTerminal={() => {}} />);
  await act(async () => {
    fixture.sessionEvent(threadRef, "snapshot", 123, {
      history: "delta\r\n",
      incremental: true,
      sessionGeneration: "gen-1",
      sequence: 2,
    });
  });
  expect(fixture.messages).toEqual(["delta\r\n"]);
  fixture.messages.length = 0;

  await act(async () => {
    fixture.typeIntoSurface?.("after-resume");
    fixture.typeIntoSurface?.("\x03");
    fixture.typeIntoSurface?.("\x04");
  });
  expect(fixture.writes.map(({ data }) => data)).toEqual(["first", "after-resume", "\x03", "\x04"]);
  expect(fixture.messages).toEqual([]);

  // Hide mid-paste while chunk 0 settles hidden: chunk 1 drops via !visibleRef.current and abort still runs.
  fixture.writes.length = 0;
  fixture.writeFramings.length = 0;
  const hiddenMidPaste = "h".repeat(70_000);
  holdNextWrite();
  fixture.typeIntoSurface?.(hiddenMidPaste);
  await screen.rerender(
    <Drawer threadRef={threadRef} visible={false} onCloseTerminal={() => {}} />,
  );
  await act(async () => {
    settleHeld();
  });
  expect(fixture.writes.map(({ data, expectedPid }) => ({ data, expectedPid }))).toEqual([
    { data: hiddenMidPaste.slice(0, 65_536), expectedPid: 123 },
    { data: "", expectedPid: 123 },
  ]);
  expect(fixture.writeFramings).toEqual([{ plainWrite: "start" }, { plainWrite: "abort" }]);
  expect(fixture.messages.some((message) => message.includes("Terminal write failed"))).toBe(false);
  fixture.messages.length = 0;

  // Resume, then hide mid-paste and immediately re-show while incremental attach is pending:
  // remaining chunks drop via not-dispatched and plainWrite abort still releases the server's hold.
  await act(async () => {
    fixture.setPendingSession(threadRef);
  });
  await screen.rerender(<Drawer threadRef={threadRef} visible onCloseTerminal={() => {}} />);
  await act(async () => {
    fixture.sessionEvent(threadRef, "snapshot", 123, {
      history: "delta-1\r\n",
      incremental: true,
      sessionGeneration: "gen-1",
      sequence: 3,
    });
  });
  fixture.messages.length = 0;
  fixture.writes.length = 0;
  fixture.writeFramings.length = 0;
  const large = "q".repeat(70_000);
  holdNextWrite();
  fixture.typeIntoSurface?.(large);
  await screen.rerender(
    <Drawer threadRef={threadRef} visible={false} onCloseTerminal={() => {}} />,
  );
  await act(async () => {
    fixture.setPendingSession(threadRef);
  });
  await screen.rerender(<Drawer threadRef={threadRef} visible onCloseTerminal={() => {}} />);
  await act(async () => {
    settleHeld();
  });
  expect(fixture.writes.map(({ data, expectedPid }) => ({ data, expectedPid }))).toEqual([
    { data: large.slice(0, 65_536), expectedPid: 123 },
    { data: "", expectedPid: 123 },
  ]);
  expect(fixture.writeFramings).toEqual([{ plainWrite: "start" }, { plainWrite: "abort" }]);
  expect(fixture.messages.some((message) => message.includes("Terminal write failed"))).toBe(false);
  fixture.messages.length = 0;

  // Completing the incremental re-attach accepts fresh input and Ctrl+C cancels a pre-hide held paste cleanly.
  await act(async () => {
    fixture.sessionEvent(threadRef, "snapshot", 123, {
      history: "delta-2\r\n",
      incremental: true,
      sessionGeneration: "gen-1",
      sequence: 4,
    });
  });
  fixture.messages.length = 0;
  fixture.writes.length = 0;
  fixture.writeFramings.length = 0;
  let failHeldPaste = () => {};
  fixture.runWrite = (input) => {
    if (input?.plainWrite === "start") {
      return new Promise((resolve) => {
        failHeldPaste = () =>
          resolve(
            AsyncResult.failure(Cause.die(new Error("Input cancelled before the shell was ready"))),
          );
      });
    }
    return Promise.resolve({ _tag: "Success" });
  };
  const resumedPaste = "m".repeat(70_000);
  fixture.typeIntoSurface?.(resumedPaste);
  await screen.rerender(
    <Drawer threadRef={threadRef} visible={false} onCloseTerminal={() => {}} />,
  );
  await act(async () => {
    fixture.setPendingSession(threadRef);
  });
  await screen.rerender(<Drawer threadRef={threadRef} visible onCloseTerminal={() => {}} />);
  await act(async () => {
    fixture.sessionEvent(threadRef, "snapshot", 123, {
      history: "",
      incremental: true,
      sessionGeneration: "gen-1",
      sequence: 5,
    });
  });
  await act(async () => {
    fixture.typeIntoSurface?.("\x03");
  });
  await act(async () => {
    failHeldPaste();
  });
  await act(async () => {
    fixture.typeIntoSurface?.("resumed");
  });
  expect(fixture.writes.map(({ data, expectedPid }) => ({ data, expectedPid }))).toEqual([
    { data: resumedPaste.slice(0, 65_536), expectedPid: 123 },
    { data: "\x03", expectedPid: undefined },
    { data: "", expectedPid: 123 },
    { data: "resumed", expectedPid: undefined },
  ]);
  expect(fixture.messages).toEqual([]);
});

it("drops stale queued chunks on session reattach and terminal remount without stale errors and accepts fresh interrupts", async () => {
  const { other: threadRef } = setup();
  let failHeld = () => {};
  let settleHeld = () => {};
  const holdFirstWrite = () => {
    fixture.runWrite = () =>
      new Promise((resolve) => {
        failHeld = () => {
          fixture.runWrite = () => Promise.resolve({ _tag: "Success" });
          resolve(AsyncResult.failure(Cause.die(new Error("stale session write error"))));
        };
        settleHeld = () => {
          fixture.runWrite = () => Promise.resolve({ _tag: "Success" });
          resolve({ _tag: "Success" });
        };
      });
  };
  await using screen = await render(
    <Drawer threadRef={threadRef} visible onCloseTerminal={() => {}} />,
  );
  await act(async () => {
    fixture.pendingSurfaces.shift()?.();
  });
  await act(async () => {
    fixture.sessionEvent(threadRef, "snapshot", 123, {
      sessionGeneration: "gen-1",
      sequence: 1,
    });
  });

  // Part 1: session generation / lifecycleVersion reattach while a write and queued paste are pending.
  holdFirstWrite();
  fixture.typeIntoSurface?.("old-input");
  fixture.typeIntoSurface?.("p".repeat(70_000));
  fixture.typeIntoSurface?.("stale-key");
  await act(async () => {
    fixture.sessionEvent(threadRef, "snapshot", 456, {
      history: "reattached\r\n",
      sessionGeneration: "gen-2",
      sequence: 1,
    });
    failHeld();
  });
  expect(fixture.writes.map(({ data }) => data)).toEqual(["old-input"]);
  expect(fixture.messages).toEqual([]);

  await act(async () => {
    fixture.typeIntoSurface?.("fresh");
    fixture.typeIntoSurface?.("\x03");
    fixture.typeIntoSurface?.("\x04");
  });
  expect(fixture.writes.map(({ data }) => data)).toEqual(["old-input", "fresh", "\x03", "\x04"]);
  expect(fixture.messages).toEqual([]);

  // Part 2: terminal instance remount (new surface identity) during an in-flight paste, then fresh input and Ctrl+C/Ctrl+D.
  fixture.writes.length = 0;
  fixture.writeFramings.length = 0;
  const large = "r".repeat(70_000);
  holdFirstWrite();
  fixture.typeIntoSurface?.(large);
  fixture.typeIntoSurface?.("stale-remount");
  await screen.rerender(
    <Drawer threadRef={threadRef} cwd="/repo-reattached" visible onCloseTerminal={() => {}} />,
  );
  await act(async () => {
    fixture.pendingSurfaces.shift()?.();
  });
  await act(async () => {
    settleHeld();
  });
  expect(fixture.writes.map(({ data, expectedPid }) => ({ data, expectedPid }))).toEqual([
    { data: large.slice(0, 65_536), expectedPid: 456 },
    { data: "", expectedPid: 456 },
  ]);
  expect(fixture.writeFramings).toEqual([{ plainWrite: "start" }, { plainWrite: "abort" }]);
  expect(fixture.messages).toEqual([]);

  // Ctrl+C cancels a new split paste on the remounted terminal without error, and Ctrl+D dispatches cleanly.
  let failNewPaste = () => {};
  fixture.runWrite = (input) => {
    if (input?.plainWrite === "start") {
      return new Promise((resolve) => {
        failNewPaste = () =>
          resolve(
            AsyncResult.failure(Cause.die(new Error("Input cancelled before the shell was ready"))),
          );
      });
    }
    return Promise.resolve({ _tag: "Success" });
  };
  const nextPaste = "s".repeat(70_000);
  fixture.typeIntoSurface?.(nextPaste);
  await act(async () => {
    fixture.typeIntoSurface?.("\x03");
  });
  await act(async () => {
    failNewPaste();
  });
  await act(async () => {
    fixture.typeIntoSurface?.("\x04");
    fixture.typeIntoSurface?.("after-remount");
  });
  expect(fixture.writes.slice(2).map(({ data, expectedPid }) => ({ data, expectedPid }))).toEqual([
    { data: nextPaste.slice(0, 65_536), expectedPid: 456 },
    { data: "\x03", expectedPid: undefined },
    { data: "", expectedPid: 456 },
    { data: "\x04", expectedPid: undefined },
    { data: "after-remount", expectedPid: undefined },
  ]);
  expect(fixture.messages).toEqual([]);
});
