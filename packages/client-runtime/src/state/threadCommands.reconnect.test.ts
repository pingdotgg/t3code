import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";

import { AVAILABLE_CONNECTION_STATE, BearerConnectionTarget } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import {
  makeThreadTriageOutboxStore,
  ThreadTriageOutboxStore,
} from "../platform/threadTriageOutboxStore.ts";
import type { RpcSession } from "../rpc/session.ts";
import { v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import * as EnvironmentShells from "./environmentShells.ts";
import * as EnvironmentThreads from "./environmentThreads.ts";
import type { EnvironmentShellState, EnvironmentShellStatus } from "./shell.ts";
import * as ThreadCommandQueue from "./threadCommandQueue.ts";
import { createThreadEnvironmentAtoms } from "./threadCommands.ts";

describe("thread placement while reconnecting", () => {
  it.effect.each(["resume", "snapshot"] as const)(
    "keeps a queued settle sent on the replacement socket during an equal-cursor %s",
    (kind) =>
      Effect.gen(function* () {
        const environmentId = EnvironmentId.make("remote");
        const target = { environmentId, input: { threadId: v2ThreadShell.id } };
        const requests = yield* Queue.unbounded<{
          connection: string;
          reply: Deferred.Deferred<{ sequence: number }, Error>;
        }>();
        const socket = (connection: string) =>
          ({
            client: {
              [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: () =>
                Effect.gen(function* () {
                  const reply = yield* Deferred.make<{ sequence: number }, Error>();
                  yield* Queue.offer(requests, { connection, reply });
                  return yield* Deferred.await(reply);
                }),
            },
          }) as unknown as RpcSession;
        const first = socket("first");
        const replacement = socket("replacement");
        const session = yield* SubscriptionRef.make(Option.some(first));
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: new BearerConnectionTarget({
            environmentId,
            label: "Test",
            connectionId: "test",
          }),
          state: yield* SubscriptionRef.make({ ...AVAILABLE_CONNECTION_STATE, phase: "connected" }),
          session,
        } as EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
        const initial = { ...v2ShellSnapshot, snapshotSequence: 10 };
        const snapshot = Atom.make(initial);
        const status = Atom.make<EnvironmentShellStatus>("live");
        const history = Atom.make<EnvironmentShellState["commandHistory"]>({
          synchronizedSession: first,
        });
        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
        const shells = EnvironmentShells.EnvironmentShells.of({
          changes: () =>
            AtomRegistry.toStream(
              registry,
              Atom.make((get) => ({
                ...EnvironmentShells.EMPTY_SHELL_STATE,
                snapshot: Option.some(get(snapshot)),
                status: get(status),
                ...Option.match(Option.fromUndefinedOr(get(history)), {
                  onNone: () => ({}),
                  onSome: (commandHistory) => ({ commandHistory }),
                }),
              })),
            ),
        });
        const runtime = Atom.runtime(
          ThreadCommandQueue.layer.pipe(
            Layer.provide(Layer.succeed(EnvironmentShells.EnvironmentShells, shells)),
            Layer.provideMerge(
              Layer.mergeAll(
                Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
                  run: (_id, effect) =>
                    Effect.provideService(
                      effect,
                      EnvironmentSupervisor.EnvironmentSupervisor,
                      supervisor,
                    ),
                } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
                Layer.succeed(
                  SecureRandom.SecureRandom,
                  SecureRandom.make((size) => new Uint8Array(size)),
                ),
                Layer.succeed(
                  ThreadTriageOutboxStore,
                  makeThreadTriageOutboxStore(() => Effect.void),
                ),
                Layer.succeed(
                  EnvironmentThreads.EnvironmentThreads,
                  EnvironmentThreads.EnvironmentThreads.of({
                    changes: () => Stream.die("unused"),
                    loadEarlier: () => Effect.die("unused"),
                    reconcilePendingWork: () => Effect.void,
                  }),
                ),
              ),
            ),
          ),
        );
        const commands = createThreadEnvironmentAtoms(
          runtime,
          () => snapshot,
          () => history,
        );
        const visible = commands.snapshotAtom(environmentId);

        const blocker = yield* Effect.forkChild(Effect.exit(commands.unpin.run(registry, target)), {
          startImmediately: true,
        });
        const original = yield* Queue.take(requests);
        expect(original.connection).toBe("first");
        const settling = yield* Effect.forkChild(commands.settle.run(registry, target), {
          startImmediately: true,
        });
        expect(yield* Queue.size(requests)).toBe(0);

        registry.set(status, "synchronizing");
        yield* SubscriptionRef.set(session, Option.some(replacement));
        yield* Deferred.fail(original.reply, new Error("Socket closed"));
        yield* Fiber.join(blocker);
        const accepted = yield* Queue.take(requests);
        expect(accepted.connection).toBe("replacement");
        yield* Deferred.succeed(accepted.reply, { sequence: 11 });
        yield* Fiber.join(settling);

        if (kind === "snapshot") {
          registry.set(history, {
            synchronizedSession: first,
            rewind: { generation: 2, session: replacement, bootstrap: true },
          });
          registry.set(snapshot, { ...initial });
          expect(registry.get(visible)?.threads[0]?.settledOverride).toBe("settled");
        }
        registry.update(history, (current) => ({ ...current, synchronizedSession: replacement }));
        registry.set(status, "live");
        expect(registry.get(visible)?.threads[0]?.settledOverride).toBe("settled");

        const caughtUp = {
          ...initial,
          snapshotSequence: 11,
          threads: [{ ...v2ThreadShell, settledOverride: "settled" as const }],
        };
        registry.set(snapshot, caughtUp);
        expect(registry.get(visible)).toBe(caughtUp);
      }),
  );
});
