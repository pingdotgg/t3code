import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type MoorageArtifact,
  type MoorageArtifactsChange,
  type MoorageArtifactsListResult,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  type PreparedConnection,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type * as RpcSession from "../rpc/session.ts";
import { createMoorageArtifactsEnvironmentAtoms } from "./moorageArtifacts.ts";

const environmentId = EnvironmentId.make("environment-1");
const artifact: MoorageArtifact = {
  number: 1,
  kind: "note",
  title: "Ideas",
  file: null,
  noteWordCount: 0,
  madeBy: { type: "person" },
  madeAt: "2026-01-01T00:00:00.000Z",
  thread: null,
  runId: null,
  messageId: null,
  attachmentId: null,
  projectId: null,
  repositoryKey: null,
  revision: 1,
  removedAt: null,
  words: "",
  facts: [],
  note: { type: "doc" },
};

it.effect("reads an opened page once, and again only for a change it has not seen", () =>
  Effect.gen(function* () {
    const changes = yield* Queue.unbounded<MoorageArtifactsChange>();
    const artifactReads = yield* Queue.unbounded<number>();
    let serverRevision = 1;
    let reads = 0;
    const client = {
      [WS_METHODS.moorageArtifactsSubscribe]: () => Stream.fromQueue(changes),
      [WS_METHODS.moorageArtifactsList]: () =>
        Effect.sync((): MoorageArtifactsListResult => {
          reads += 1;
          return { artifacts: [], next: null, counts: [], revision: serverRevision };
        }),
      [WS_METHODS.moorageArtifactsGet]: () =>
        Queue.offer(artifactReads, serverRevision).pipe(Effect.as(artifact)),
    };
    const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
      target: new PrimaryConnectionTarget({
        environmentId,
        label: "Environment",
        httpBaseUrl: "https://artifacts.example.test",
        wsBaseUrl: "wss://artifacts.example.test",
      }),
      state: yield* SubscriptionRef.make<SupervisorConnectionState>({
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        network: "online",
        phase: "connected",
        attempt: 1,
        generation: 1,
      }),
      session: yield* SubscriptionRef.make(
        Option.some({ client } as unknown as RpcSession.RpcSession),
      ),
      prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
    });
    const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_id, effect) =>
      Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
    const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
      _id,
      stream,
    ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
    const environments = EnvironmentRegistry.EnvironmentRegistry.of({
      run,
      followStream,
    } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
    const atoms = createMoorageArtifactsEnvironmentAtoms(
      Atom.runtime(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments)),
    );
    const registry = AtomRegistry.make();
    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

    registry.mount(atoms.list({ environmentId, input: {} }));
    registry.mount(atoms.artifact({ environmentId, input: { number: 1 } }));
    yield* Queue.take(artifactReads);
    expect(reads).toBe(1);

    // An opened artifact is read for every event, which tells when the page has seen it too.
    const change = Effect.fn("TestArtifacts.change")(function* (revision: number) {
      yield* Queue.offer(changes, { revision });
      yield* Queue.take(artifactReads);
    });

    // The event every subscription starts with says nothing new.
    yield* change(1);
    expect(reads).toBe(1);

    serverRevision = 3;
    yield* change(2);
    expect(reads).toBe(2);

    // That answer already held the third change.
    yield* change(3);
    expect(reads).toBe(2);

    serverRevision = 4;
    yield* change(4);
    expect(reads).toBe(3);

    // A stream started again opens with the revision already seen, and the artifact may have
    // changed alone while it was down.
    yield* change(4);
    expect(reads).toBe(3);
  }),
);
