import { render, fakeTimers } from "../../../test/render";
import { type AuthSessionState, EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

const { runAtomCommand, getUnsavedFile, getSavedContents, setDraft } = vi.hoisted(() => ({
  runAtomCommand: vi.fn(),
  getUnsavedFile: vi.fn(),
  getSavedContents: vi.fn(),
  setDraft: vi.fn(),
}));
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: runAtomCommand as never,
}));
// The real session atom boots the connection runtime, whose endless discovery poll
// would keep vi.runAllTimersAsync from ever draining once its timers are faked.
vi.mock(import("~/state/session"), async (original) => {
  const actual = await original();
  const reactivity = await import("effect/reactivity");
  const signedOut = reactivity.Atom.make(reactivity.AsyncResult.initial<AuthSessionState>());
  return {
    ...actual,
    environmentSession: { ...actual.environmentSession, sessionStateAtom: () => signedOut },
    readEnvironmentScope: () => true,
  };
});
vi.mock(import("./projectFilesQueryState"), async (original) => ({
  ...(await original()),
  confirmProjectFileQueryData: () => true,
  getUnsavedProjectFileQueryData: getUnsavedFile,
  getSavedProjectFileContents: getSavedContents,
  setProjectFileQueryData: setDraft,
}));

import { toastManager } from "~/components/ui/toast";

import { changeFileSaveSession, useFileSaveSession } from "./fileSaveSessions";

const target = {
  environmentId: EnvironmentId.make("file-save-sessions-browser"),
  cwd: "/workspace",
  relativePath: "README.md",
};
const onPendingChange = vi.fn();

function setup() {
  runAtomCommand.mockReset();
  getUnsavedFile.mockReset().mockReturnValue(null);
  getSavedContents.mockReset();
  setDraft.mockReset();
  onPendingChange.mockReset();
}

// The editor and rendered-markdown surfaces are different component types, so
// switching between them unmounts one session holder and mounts another.
function EditorSurface() {
  useFileSaveSession({ ...target }, onPendingChange);
  return <div>editor</div>;
}
function MarkdownSurface() {
  useFileSaveSession({ ...target }, onPendingChange);
  return <div>markdown</div>;
}

describe("file save sessions in React", () => {
  it("writes a pending draft once when the file switches surfaces under StrictMode", async () => {
    setup();
    let finishWrite = () => {};
    runAtomCommand.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishWrite = () => resolve(AsyncResult.success({ relativePath: target.relativePath }));
        }),
    );
    await using screen = await render(
      <StrictMode>
        <EditorSurface />
      </StrictMode>,
      { router: false }, // no routes involved; the surfaces are bare effect hosts
    );
    using _timers = fakeTimers();
    // An edit lands in the query cache, unconfirmed until its write settles.
    getUnsavedFile.mockReturnValue({ contents: "draft" });
    changeFileSaveSession(target, "draft");

    await screen.rerender(
      <StrictMode>
        <MarkdownSurface />
      </StrictMode>,
    );
    finishWrite();
    getUnsavedFile.mockReturnValue(null);
    await vi.runAllTimersAsync();

    expect(runAtomCommand.mock.calls.map(([, , request]) => request)).toEqual([
      {
        environmentId: target.environmentId,
        input: { cwd: "/workspace", relativePath: "README.md", contents: "draft" },
      },
    ]);
    expect(onPendingChange).toHaveBeenLastCalledWith("README.md", false);
  });

  it("pins the saved contents an edit replaces before the draft overwrites them", async () => {
    setup();
    // Until its refetch lands, a confirmed save is only in the draft the next edit replaces.
    let saved = "saved";
    getSavedContents.mockImplementation(() => saved);
    setDraft.mockImplementation(() => {
      saved = "stale read";
    });
    runAtomCommand.mockResolvedValue(AsyncResult.success({ relativePath: target.relativePath }));
    await using _screen = await render(<EditorSurface />, { router: false }); // no routes involved; the surface is a bare effect host
    using _timers = fakeTimers();
    changeFileSaveSession(target, "edit");
    await vi.runAllTimersAsync();

    expect(
      runAtomCommand.mock.calls.map(([, , request]) => request.input.expectedContents),
    ).toEqual(["saved"]);
  });

  it.each([
    { draft: "stale", notices: 1 },
    { draft: null, notices: 0 },
    { draft: "typed after reload", notices: 0 },
  ])(
    "shows a conflict notice only while its write is the unsaved draft (draft: $draft)",
    async ({ draft, notices }) => {
      setup();
      runAtomCommand.mockResolvedValue(
        AsyncResult.success({ relativePath: target.relativePath, conflict: true }),
      );
      await using _screen = await render(<EditorSurface />, { router: false }); // no routes involved; the surface is a bare effect host
      using _timers = fakeTimers();
      using add = vi.spyOn(toastManager, "add");
      getUnsavedFile.mockReturnValue(draft === null ? null : { contents: draft });
      changeFileSaveSession(target, "stale");
      await vi.runAllTimersAsync();

      expect(add).toHaveBeenCalledTimes(notices);
    },
  );

  it("shows no notice for a write that Reload discarded, even when the same text is retyped", async () => {
    setup();
    const conflict = AsyncResult.success({ relativePath: target.relativePath, conflict: true });
    let finishWrite = () => {};
    runAtomCommand.mockResolvedValueOnce(conflict).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishWrite = () => resolve(conflict);
        }),
    );
    await using _screen = await render(<EditorSurface />, { router: false }); // no routes involved; the surface is a bare effect host
    using _timers = fakeTimers();
    using add = vi.spyOn(toastManager, "add");
    getUnsavedFile.mockReturnValue({ contents: "stale" });
    changeFileSaveSession(target, "stale");
    await vi.runAllTimersAsync();
    const reload = add.mock.calls[0]?.[0].actionProps?.onClick;

    getUnsavedFile.mockReturnValue({ contents: "retyped" });
    changeFileSaveSession(target, "retyped");
    await vi.advanceTimersByTimeAsync(500);
    reload?.({} as never);
    finishWrite();
    await vi.runAllTimersAsync();

    expect(add).toHaveBeenCalledOnce();
  });
});
