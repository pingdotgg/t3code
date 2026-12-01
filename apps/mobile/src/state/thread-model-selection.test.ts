import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import * as Dialog from "../components/ui/Dialog";
import { scopedThreadKey } from "../lib/scopedEntities";
import { selectThreadRuntimeMode } from "./thread-model-selection";
import { getComposerDraftSnapshot } from "./use-composer-drafts";

const sent = vi.hoisted(() => [] as Array<unknown>);

vi.mock("../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("./session", () => ({ readEnvironmentScope: () => true }));
vi.mock("./threads", () => ({
  environmentThreadShells: {
    threadShellAtom: () => Atom.make({ runtimeMode: "full-access" }),
  },
  threadEnvironment: {
    setRuntimeMode: {
      label: "change permissions",
      run: (_registry: unknown, input: unknown) => {
        sent.push(input);
        return Effect.fail({ _tag: "Refused", message: "The current turn would end." });
      },
    },
  },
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

// regression: #29632 a refused permission pick must not stay on screen as the thread's mode
it("drops a permission pick the server refused, so the thread's own mode shows", async () => {
  const ref = { environmentId: EnvironmentId.make("env-mode"), threadId: ThreadId.make("thread") };
  const threadKey = scopedThreadKey(ref.environmentId, ref.threadId);
  const alerted = new Promise<void>((resolve) => {
    vi.mocked(Dialog.alert).mockImplementation(() => resolve());
  });
  vi.spyOn(console, "error").mockImplementation(() => {});

  selectThreadRuntimeMode(ref, "approval-required");
  expect(getComposerDraftSnapshot(threadKey).runtimeMode).toBe("approval-required");
  await alerted;

  expect(sent).toEqual([
    {
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId, runtimeMode: "approval-required", keepRunningTurn: true },
    },
  ]);
  expect(getComposerDraftSnapshot(threadKey).runtimeMode).toBeUndefined();
});
