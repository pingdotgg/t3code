import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, type RuntimeMode, ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import { useComposerDraftStore } from "../../composerDraftStore";
import { sendThreadRuntimeModePick } from "./threadRuntimeModePick";

// regression: #29632 a pick equal to the cached thread mode was dropped while another was in flight
it("sends a pick back to the cached mode after the pick still in flight", async () => {
  const target = scopeThreadRef(EnvironmentId.make("env-order"), ThreadId.make("thread"));
  const draftMode = () =>
    useComposerDraftStore.getState().draftsByThreadKey[scopedThreadKey(target)]?.runtimeMode ??
    null;
  const sent: Array<RuntimeMode> = [];
  const first = Promise.withResolvers<AtomCommandResult<void, never>>();
  const pick = (mode: RuntimeMode, reply: Promise<AtomCommandResult<void, never>>) => {
    useComposerDraftStore.getState().setRuntimeMode(target, mode);
    return sendThreadRuntimeModePick({
      target,
      mode,
      serverConfig: { environment: { capabilities: { runtimeModePick: true } } } as never,
      send: () => {
        sent.push(mode);
        return reply;
      },
      onFailure: () => expect.unreachable(),
    });
  };

  // The thread is Supervised, and stays so in the client's cache for the whole sequence.
  const fullAccess = pick("full-access", first.promise);
  const supervised = pick("approval-required", Promise.resolve(AsyncResult.success(undefined)));
  first.resolve(AsyncResult.success(undefined));
  await fullAccess;
  expect(draftMode()).toBe("approval-required");
  await supervised;

  expect(sent).toEqual(["full-access", "approval-required"]);
  expect(draftMode()).toBeNull();
});

// regression: #29632 a server without the guard drops the flag and ends a running turn on a pick
it("keeps a pick in the draft on a server that does not advertise guarded picks", async () => {
  const target = scopeThreadRef(EnvironmentId.make("env-older"), ThreadId.make("thread"));
  useComposerDraftStore.getState().setRuntimeMode(target, "approval-required");

  await sendThreadRuntimeModePick({
    target,
    mode: "approval-required",
    serverConfig: { environment: { capabilities: { repositoryIdentity: true } } } as never,
    send: () => expect.unreachable(),
    onFailure: () => expect.unreachable(),
  });

  expect(
    useComposerDraftStore.getState().draftsByThreadKey[scopedThreadKey(target)]?.runtimeMode,
  ).toBe("approval-required");
});
