import { describe, expect, it } from "@effect/vitest";
import { type DispatchPairAnswerDecisionInput, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { requiredScopeForRpcMethod } from "../auth/RpcAuthorization.ts";
import * as DispatchPairActions from "./DispatchPairActions.ts";
import * as DispatchPairBridge from "./DispatchPairBridge.ts";
import * as DispatchPairStore from "./DispatchPairStore.ts";

describe("dispatchPair RPC scopes", () => {
  it.each([
    ["dispatchPair.subscribe", "orchestration:read"],
    ["dispatchPair.authorize", "orchestration:operate"],
    ["dispatchPair.decline", "orchestration:operate"],
    ["dispatchPair.setNotNow", "orchestration:operate"],
    ["dispatchPair.start", "orchestration:operate"],
    ["dispatchPair.setSupervision", "orchestration:operate"],
    ["dispatchPair.checkIn", "orchestration:operate"],
    ["dispatchPair.stop", "orchestration:operate"],
    ["dispatchPair.settle", "orchestration:operate"],
    ["dispatchPair.raiseCeiling", "orchestration:operate"],
    ["dispatchPair.answerDecision", "orchestration:operate"],
    ["dispatchPair.packInitiative", "orchestration:operate"],
    ["dispatchPair.unpackInitiative", "orchestration:operate"],
    ["dispatchPair.releaseInitiative", "orchestration:operate"],
  ] as const)("%s requires %s", (method, scope) => {
    expect(requiredScopeForRpcMethod(method)).toBe(scope);
  });
});

const setup = Effect.fnUntraced(function* () {
  const answered: Array<{
    readonly input: DispatchPairAnswerDecisionInput;
    readonly actor: { readonly subject: string; readonly label: string };
  }> = [];
  let kicks = 0;
  const actions = yield* DispatchPairActions.DispatchPairActions.pipe(
    Effect.provide(
      Layer.mock(DispatchPairActions.DispatchPairActions)({
        answerDecision: (input, actor) =>
          Effect.sync(() => {
            answered.push({ input, actor });
            return { ok: true as const, coalesced: false };
          }),
      }),
    ),
  );
  const store = yield* DispatchPairStore.DispatchPairStore.pipe(
    Effect.provide(DispatchPairStore.layerMemory),
  );
  const bridge = DispatchPairBridge.DispatchPairBridge.of({
    kick: Effect.sync(() => {
      kicks += 1;
    }),
    inFlight: Effect.succeed(0),
    changes: Stream.empty,
  });
  const handlers = DispatchPairBridge.rpcHandlers({
    bridge: Option.some(bridge),
    actions: Option.some(actions),
    store: Option.some(store),
    actor: Effect.succeed({ subject: "session-subject-7", label: "Pixel 9" }),
  });
  return { handlers, answered, store, kicks: () => kicks };
});

it.effect("answerDecision passes the session's subject as the actor, then kicks the bridge", () =>
  Effect.gen(function* () {
    const { handlers, answered, kicks } = yield* setup();
    const input = { slug: "alpha", decisionId: "dec-1", optionKey: "b" };

    const result = yield* handlers[WS_METHODS.dispatchPairAnswerDecision](input);

    expect(result).toEqual({ ok: true, coalesced: false });
    expect(answered).toEqual([
      { input, actor: { subject: "session-subject-7", label: "Pixel 9" } },
    ]);
    expect(kicks()).toBe(1);
  }),
);

it.effect("setNotNow records the choice for the pair's generation, then kicks the bridge", () =>
  Effect.gen(function* () {
    const { handlers, store, kicks } = yield* setup();

    yield* handlers[WS_METHODS.dispatchPairSetNotNow]({
      slug: "alpha",
      generation: 2,
      notNow: true,
    });

    expect((yield* store.read).pairs.alpha).toEqual({ generation: 2, notNow: true, notes: [] });
    expect(kicks()).toBe(1);
  }),
);

it.effect("every action fails as unavailable on a server built without the bridge", () =>
  Effect.gen(function* () {
    const handlers = DispatchPairBridge.rpcHandlers({
      bridge: Option.none(),
      actions: Option.none(),
      store: Option.none(),
      actor: Effect.succeed({ subject: "s", label: "l" }),
    });
    const unavailable = {
      _tag: "DispatchPairError",
      reason: "failed",
      dpCode: "",
      dpReason: "",
      message: "Pair bridge unavailable on this server.",
    };

    const failures = yield* Effect.all([
      handlers[WS_METHODS.dispatchPairAuthorize]({ slug: "alpha" }).pipe(Effect.flip),
      handlers[WS_METHODS.dispatchPairSetNotNow]({
        slug: "alpha",
        generation: 1,
        notNow: true,
      }).pipe(Effect.flip),
      handlers[WS_METHODS.dispatchPairUnpackInitiative]({ archiveBase64: "", dir: "/d" }).pipe(
        Effect.flip,
      ),
      handlers[WS_METHODS.dispatchPairSubscribe]().pipe(Stream.runCollect, Effect.flip),
    ]);

    for (const failure of failures) expect(failure).toMatchObject(unavailable);
  }),
);
