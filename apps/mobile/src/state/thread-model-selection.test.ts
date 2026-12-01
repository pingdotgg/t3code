import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import * as Dialog from "../components/ui/Dialog";
import { scopedThreadKey } from "../lib/scopedEntities";
import { selectThreadRuntimeMode } from "./thread-model-selection";
import { getComposerDraftSnapshot } from "./use-composer-drafts";

const sent = vi.hoisted(() => [] as Array<unknown>);
const replies = vi.hoisted(() => [] as Array<Promise<void>>);

vi.mock("../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("./server", () => ({
  serverEnvironment: {
    configValueAtom: (environmentId: string) =>
      Atom.make({
        environment: { capabilities: { runtimeModePick: environmentId !== "env-older" } },
      }),
  },
}));
vi.mock("./session", () => ({ readEnvironmentScope: () => true }));
vi.mock("./threads", () => ({
  environmentThreadShells: {
    threadShellAtom: () => Atom.make({ runtimeMode: "approval-required" }),
  },
  threadEnvironment: {
    setRuntimeMode: {
      label: "change permissions",
      run: (_registry: unknown, input: unknown) => {
        sent.push(input);
        const reply = replies.shift();
        return reply === undefined
          ? Effect.fail({ _tag: "Refused", message: "The current turn would end." })
          : Effect.promise(() => reply);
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

// regression: #29632 a pick equal to the cached thread mode was dropped while another was in flight
it("sends a pick back to the cached mode after the pick still in flight", async () => {
  const ref = { environmentId: EnvironmentId.make("env-order"), threadId: ThreadId.make("thread") };
  const threadKey = scopedThreadKey(ref.environmentId, ref.threadId);
  const first = Promise.withResolvers<void>();
  replies.push(first.promise, Promise.resolve());
  sent.length = 0;

  const fullAccess = selectThreadRuntimeMode(ref, "full-access");
  const supervised = selectThreadRuntimeMode(ref, "approval-required");
  expect(getComposerDraftSnapshot(threadKey).runtimeMode).toBe("approval-required");
  first.resolve();
  await fullAccess;
  expect(getComposerDraftSnapshot(threadKey).runtimeMode).toBe("approval-required");
  await supervised;

  expect(
    sent.map((command) => (command as { input: { runtimeMode: string } }).input.runtimeMode),
  ).toEqual(["full-access", "approval-required"]);
  expect(getComposerDraftSnapshot(threadKey).runtimeMode).toBeUndefined();
});

// regression: #29632 a refused permission pick must not stay on screen as the thread's mode
it("drops a permission pick the server refused, so the thread's own mode shows", async () => {
  const ref = { environmentId: EnvironmentId.make("env-mode"), threadId: ThreadId.make("thread") };
  const threadKey = scopedThreadKey(ref.environmentId, ref.threadId);
  const alerted = new Promise<void>((resolve) => {
    vi.mocked(Dialog.alert).mockImplementation(() => resolve());
  });
  vi.spyOn(console, "error").mockImplementation(() => {});

  sent.length = 0;
  const pick = selectThreadRuntimeMode(ref, "full-access");
  expect(getComposerDraftSnapshot(threadKey).runtimeMode).toBe("full-access");
  await pick;
  await alerted;

  expect(sent).toEqual([
    {
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId, runtimeMode: "full-access", keepRunningTurn: true },
    },
  ]);
  expect(getComposerDraftSnapshot(threadKey).runtimeMode).toBeUndefined();
});

// regression: #29632 a server without the guard drops the flag and ends a running turn on a pick
it("keeps a pick in the draft on a server that does not advertise guarded picks", async () => {
  const ref = { environmentId: EnvironmentId.make("env-older"), threadId: ThreadId.make("thread") };
  sent.length = 0;

  await selectThreadRuntimeMode(ref, "full-access");

  expect(sent).toEqual([]);
  expect(
    getComposerDraftSnapshot(scopedThreadKey(ref.environmentId, ref.threadId)).runtimeMode,
  ).toBe("full-access");
});
