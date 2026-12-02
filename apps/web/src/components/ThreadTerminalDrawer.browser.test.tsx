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
  surfaceMounts: [] as HTMLElement[],
  emitFocusInput: false,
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
const createFakeSurface = (options: GhosttyTerminalSurfaceOptions): object =>
  new Proxy(
    {
      input: document.createElement("textarea"),
      focus: () => {
        if (fixture.emitFocusInput) options.onData("\u001b[I");
      },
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
        fixture.surfaceMounts.push(mount);
        fixture.surfaceOptions.push(options);
        fixture.pendingSurfaces.push(() => {
          fixture.typeIntoSurface = options.onData;
          fixture.pressKey = options.beforeKey ?? null;
          resolve(createFakeSurface(options));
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
  return (
    <ThreadTerminalDrawer
      threadRef={props.threadRef}
      threadId={props.threadRef.threadId}
      cwd={props.cwd ?? "/repo"}
      height={240}
      terminalIds={terminalIds}
      activeTerminalId={props.activeTerminalId ?? "term-1"}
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

function setup(originalStatus: "starting" | "exited" = "exited") {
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
  fixture.surfaceMounts = [];
  fixture.emitFocusInput = false;
  fixture.typeIntoSurface = null;
  fixture.pressKey = null;
  fixture.writes = [];
  fixture.writeFramings = [];
  fixture.messages = [];
  fixture.resets = [];
  fixture.sharedGrids = [];
  fixture.surfaceOptions = [];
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

it("accepts focus reports when a terminal finishes loading while focused", async () => {
  const { other: threadRef } = setup();
  fixture.emitFocusInput = true;
  await using _screen = await render(<Drawer threadRef={threadRef} onCloseTerminal={() => {}} />);
  const mount = fixture.surfaceMounts.at(-1)!;
  mount.focus();
  expect(document.activeElement).toBe(mount);
  await act(async () => {
    fixture.pendingSurfaces.shift()?.();
  });
  await vi.waitFor(() =>
    expect(fixture.writes).toContainEqual(expect.objectContaining({ data: "\u001b[I" })),
  );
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

it("refocuses and selects the find query when the find shortcut is pressed inside the find bar", async () => {
  const { other: threadRef } = setup();
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
  await using _screen = await render(<Drawer threadRef={threadRef} onCloseTerminal={() => {}} />);
  await act(async () => {
    fixture.pendingSurfaces.shift()?.();
  });
  const findShortcut = () =>
    new KeyboardEvent("keydown", {
      key: "F",
      code: "KeyF",
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
  await act(async () => {
    fixture.surfaceOptions.at(-1)!.beforeKey(findShortcut());
  });
  const input = document.querySelector<HTMLInputElement>('input[aria-label="Find in terminal"]')!;
  await userEvent.type(input, "needle");
  const next = document.querySelector<HTMLButtonElement>('button[aria-label="Next match"]')!;
  next.focus();

  const event = findShortcut();
  await act(async () => {
    next.dispatchEvent(event);
  });

  expect(event.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(input);
  expect([input.value, input.selectionStart, input.selectionEnd]).toEqual(["needle", 0, 6]);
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
  const hover = (text: string | null, ...fallbacks: string[]) =>
    act(() => fixture.surfaceOptions.at(-1)!.onLinkHover!(text, ...fallbacks));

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
    fixture.sessionEvent(threadRef, "restarted", 456);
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

it("keeps writable terminals attached while hidden so terminal replies and chunked pastes continue", async () => {
  const { other: threadRef } = setup();
  fixture.setSession(threadRef, "closed", 0);
  let settleHeld = () => {};
  fixture.runWrite = (input) => {
    if (input?.plainWrite === "start") {
      return new Promise((resolve) => {
        settleHeld = () => {
          fixture.runWrite = () => Promise.resolve({ _tag: "Success" });
          resolve({ _tag: "Success" });
        };
      });
    }
    return Promise.resolve({ _tag: "Success" });
  };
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

  // Start a split paste, then hide the drawer before remaining chunks flush.
  const largePaste = "p".repeat(70_000);
  fixture.typeIntoSurface?.(largePaste);
  await screen.rerender(
    <Drawer threadRef={threadRef} visible={false} onCloseTerminal={() => {}} />,
  );
  expect(fixture.surfaceOptions).toHaveLength(1);
  fixture.messages.length = 0;
  fixture.resets.length = 0;

  // Live output (such as ESC[6n] cursor queries) continues flowing and terminal replies + queued paste chunks dispatch while hidden.
  await act(async () => {
    fixture.sessionEvent(threadRef, "output", 123, { data: "\x1b[6n", sequence: 2 });
  });
  expect(fixture.messages).toEqual(["\x1b[6n"]);
  expect(fixture.resets).toEqual([]);

  fixture.surfaceOptions.at(-1)!.onReply("\x1b[12;34R");
  await act(async () => {
    settleHeld();
  });
  expect(fixture.writes.map(({ data, expectedPid }) => ({ data, expectedPid }))).toEqual([
    { data: largePaste.slice(0, 65_536), expectedPid: 123 },
    { data: largePaste.slice(65_536), expectedPid: 123 },
    { data: "\x1b[12;34R", expectedPid: undefined },
  ]);
  expect(fixture.writeFramings).toEqual([{ plainWrite: "start" }, { plainWrite: "end" }, {}]);
  expect(fixture.messages).toEqual(["\x1b[6n"]);

  // Showing again keeps the same surface and incremental snapshots still append without resetting Ghostty.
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
  expect(fixture.messages).toEqual(["\x1b[6n", "incremental-delta\r\n"]);
});

it("keeps shared grid and avoids duplicate errors while awaiting incremental re-attach", async () => {
  const { other: threadRef } = setup();
  fixture.setSession(threadRef, "closed", 0);
  await using _screen = await render(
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

  fixture.sharedGrids.length = 0;
  fixture.messages.length = 0;
  fixture.resets.length = 0;

  // Pending incremental attach exposes version: 0 / grid: null / error: null and must not clear the shared grid or duplicate errors.
  await act(async () => {
    fixture.setPendingSession(threadRef);
  });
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

  // Part 2: terminal instance remount (new surface identity) during an in-flight paste, then fresh input.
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

  await act(async () => {
    fixture.typeIntoSurface?.("after-remount");
  });
  expect(fixture.writes.slice(2).map(({ data, expectedPid }) => ({ data, expectedPid }))).toEqual([
    { data: "after-remount", expectedPid: undefined },
  ]);
  expect(fixture.messages).toEqual([]);
});
