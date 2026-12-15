import { EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { runAmbientConnectionsHost } from "./ambient.ts";
import * as EnvironmentRegistry from "./registry.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";

const laptop = EnvironmentId.make("environment-laptop");
const box = EnvironmentId.make("environment-box");

it.effect("lends each connected environment to the others with its read-only token", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const issued = yield* Ref.make<Array<EnvironmentId>>([]);
      const served = yield* Ref.make<
        Array<{ readonly target: EnvironmentId; readonly connections: ReadonlyArray<unknown> }>
      >([]);
      const bothServed = yield* Deferred.make<void>();

      const makeEnvironment = (
        environmentId: EnvironmentId,
        label: string,
        httpBaseUrl: string,
        token: string,
      ) =>
        Effect.gen(function* () {
          const session = {
            client: {
              [WS_METHODS.ambientConnectionsIssue]: () =>
                Ref.update(issued, (current) => [...current, environmentId]).pipe(
                  Effect.as({ token, expiresAt: "2099-01-01T00:00:00.000Z" }),
                ),
              [WS_METHODS.ambientConnectionsServe]: (input: {
                readonly connections: ReadonlyArray<unknown>;
              }) =>
                Stream.concat(
                  Stream.fromEffect(
                    Ref.update(served, (current) => [
                      ...current,
                      { target: environmentId, connections: input.connections },
                    ]).pipe(
                      Effect.tap(() =>
                        Ref.get(served).pipe(
                          Effect.flatMap((entries) =>
                            entries.length >= 2
                              ? Deferred.succeed(bothServed, undefined)
                              : Effect.void,
                          ),
                        ),
                      ),
                    ),
                  ),
                  Stream.never,
                ),
            },
          };
          const sessionRef = yield* SubscriptionRef.make<Option.Option<unknown>>(
            Option.some(session),
          );
          const preparedRef = yield* SubscriptionRef.make<Option.Option<unknown>>(
            Option.some({ environmentId, label, httpBaseUrl }),
          );
          const supervisor = {
            target: { environmentId, label, _tag: "PrimaryConnectionTarget" },
            state: yield* SubscriptionRef.make(undefined),
            session: sessionRef,
            prepared: preparedRef,
          };
          return {
            session,
            supervisor,
            connected: {
              environmentId,
              label,
              httpBaseUrl,
              session: session as unknown as EnvironmentRegistry.ConnectedEnvironment["session"],
            } satisfies EnvironmentRegistry.ConnectedEnvironment,
          };
        });

      const a = yield* makeEnvironment(laptop, "Laptop", "http://127.0.0.1:1", "token-laptop");
      const b = yield* makeEnvironment(box, "Box", "https://box.example/", "token-box");
      const supervisors = new Map<EnvironmentId, unknown>([
        [laptop, a.supervisor],
        [box, b.supervisor],
      ]);
      const connected = yield* SubscriptionRef.make<
        ReadonlyMap<EnvironmentId, EnvironmentRegistry.ConnectedEnvironment>
      >(
        new Map([
          [laptop, a.connected],
          [box, b.connected],
        ]),
      );
      const fakeRegistry = {
        connectedEnvironments: connected,
        run: (
          environmentId: EnvironmentId,
          effect: Effect.Effect<string, never, EnvironmentSupervisor.EnvironmentSupervisor>,
        ) =>
          Effect.provideService(
            effect,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisors.get(
              environmentId,
            ) as EnvironmentSupervisor.EnvironmentSupervisor["Service"],
          ),
        runStream: (
          environmentId: EnvironmentId,
          stream: Stream.Stream<string, never, EnvironmentSupervisor.EnvironmentSupervisor>,
        ) =>
          Stream.provideService(
            stream,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisors.get(
              environmentId,
            ) as EnvironmentSupervisor.EnvironmentSupervisor["Service"],
          ),
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];

      yield* runAmbientConnectionsHost().pipe(
        Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, fakeRegistry),
        Effect.forkScoped,
      );
      yield* Deferred.await(bothServed).pipe(Effect.timeout("2 seconds"));

      const offers = yield* Ref.get(served);
      expect(offers).toHaveLength(2);
      expect(offers.find((entry) => entry.target === laptop)?.connections).toEqual([
        { environmentId: box, label: "Box", url: "https://box.example/", token: "token-box" },
      ]);
      expect(offers.find((entry) => entry.target === box)?.connections).toEqual([
        {
          environmentId: laptop,
          label: "Laptop",
          url: "http://127.0.0.1:1",
          token: "token-laptop",
        },
      ]);
      expect((yield* Ref.get(issued)).sort()).toEqual([box, laptop].sort());
    }),
  ),
);
