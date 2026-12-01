import { expect, it, vi } from "vite-plus/test";
import { AsyncResult, Atom } from "effect/reactivity";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";

import { scopedThreadKey } from "../lib/scopedEntities";
import { selectThreadRuntimeMode } from "./thread-model-selection";
import { getComposerDraftSnapshot, waitForComposerDraftsLoaded } from "./use-composer-drafts";

const mocks = vi.hoisted(() => ({
  runAtomCommand: vi.fn(),
  shell: null as unknown,
}));

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: mocks.runAtomCommand as never,
}));
vi.mock("../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("./session", () => ({ readEnvironmentScope: () => true }));
vi.mock("./threads", () => ({
  environmentThreadShells: { threadShellAtom: () => Atom.make(mocks.shell) },
  threadEnvironment: { setRuntimeMode: { label: "set-runtime-mode" } },
}));
vi.mock("expo-file-system", () => ({
  Directory: class {
    create() {}
  },
  File: class {
    exists = false;
    create() {}
    write() {}
    moveSync() {}
  },
  Paths: { document: { uri: "file:///documents" } },
}));

// Turns started over MCP or the CLI read the thread's mode, not this device's draft.
it("saves a permission pick on an existing thread right away", async () => {
  await waitForComposerDraftsLoaded();
  const ref = {
    environmentId: EnvironmentId.make("environment-local"),
    threadId: ThreadId.make("thread-permission-pick"),
  };
  mocks.shell = { ...ref, runtimeMode: "full-access" };
  mocks.runAtomCommand.mockResolvedValue(AsyncResult.success(undefined));

  selectThreadRuntimeMode(ref, "approval-required");

  expect(mocks.runAtomCommand).toHaveBeenCalledWith(
    expect.anything(),
    expect.anything(),
    {
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId, runtimeMode: "approval-required" },
    },
    expect.anything(),
  );
  const threadKey = scopedThreadKey(ref.environmentId, ref.threadId);
  await vi.waitFor(() => expect(getComposerDraftSnapshot(threadKey).runtimeMode).toBeUndefined());
});
