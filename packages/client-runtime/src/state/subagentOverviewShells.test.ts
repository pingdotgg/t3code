import {
  EnvironmentId,
  ThreadId,
  WS_METHODS,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadFamily,
  type OrchestrationV2ThreadShell,
  type PeerLinkThreadInput,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { AVAILABLE_CONNECTION_STATE } from "../connection/model.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { createSubagentOverviewShellsAtom } from "./subagentOverviewShells.ts";

const here = EnvironmentId.make("environment-here");
const there = EnvironmentId.make("environment-there");
const parent = { environmentId: here, threadId: ThreadId.make("thread-parent") };
const child = { environmentId: there, threadId: ThreadId.make("thread-child") };
const shell = (id: string, title = id): OrchestrationV2ThreadShell => ({
  ...v2ThreadShell,
  id: ThreadId.make(id),
  title,
});
const task = (status: OrchestrationV2Subagent["status"]) =>
  ({ id: "task", status, remoteChild: { ...child, label: "There" } }) as OrchestrationV2Subagent;

it.effect("reads a linked task's subagents through the link until this app connects there", () =>
  Effect.gen(function* () {
    const requests = yield* Queue.unbounded<PeerLinkThreadInput>();
    const replies = yield* Queue.unbounded<OrchestrationV2ThreadFamily>();
    const session = {
      client: {
        [WS_METHODS.peerLinksThreadFamily]: (input: PeerLinkThreadInput) =>
          Queue.offer(requests, input).pipe(Effect.andThen(Queue.take(replies))),
      },
      initialConfig: Effect.succeed({
        environment: { capabilities: { linkThreadFamily: true } },
      }),
      closed: Effect.never,
    };
    const supervisor = EnvironmentSupervisor.of({
      target: { environmentId: here, label: "Here" },
      state: yield* SubscriptionRef.make({ ...AVAILABLE_CONNECTION_STATE, phase: "connected" }),
      session: yield* SubscriptionRef.make(Option.some(session)),
    } as unknown as EnvironmentSupervisor["Service"]);
    const environments = EnvironmentRegistry.of({
      run: (_id, effect) => Effect.provideService(effect, EnvironmentSupervisor, supervisor),
      followStream: (_id, stream) =>
        Stream.provideService(stream, EnvironmentSupervisor, supervisor),
    } as Pick<
      EnvironmentRegistry["Service"],
      "run" | "followStream"
    > as EnvironmentRegistry["Service"]);

    const source = Atom.make({ subagents: [task("running")] });
    const phase = Atom.make<EnvironmentConnectionPhase | undefined>(undefined);
    const live = Atom.make<ReadonlyArray<OrchestrationV2ThreadShell>>([]);
    const family = Atom.make<AsyncResult.AsyncResult<OrchestrationV2ThreadFamily>>(
      AsyncResult.initial(),
    );
    const nothing = Atom.make<ReadonlyArray<OrchestrationV2ThreadShell>>([]);
    const shellState = Atom.make({ removedAt: new Map([[ThreadId.make("removed"), 9]]) });
    const overview = createSubagentOverviewShellsAtom(
      Atom.runtime(Layer.succeed(EnvironmentRegistry, environments)),
      {
        subagentsSourceAtom: () => source,
        descendantSubagentsAtom: ({ environmentId }) => (environmentId === there ? live : nothing),
        connectionPhaseAtom: () => phase,
        shellStateAtom: () => shellState,
        threadFamilyAtom: () => family,
      },
    )(parent);
    const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
      Effect.sync(() => registry.dispose()),
    );
    const seen = yield* Queue.unbounded<ReadonlyArray<string>>();
    registry.subscribe(overview, (shells) => {
      Queue.offerUnsafe(
        seen,
        shells.map(({ title }) => title),
      );
    });

    expect(yield* Queue.take(requests)).toEqual(child);
    yield* Queue.offer(replies, { snapshotSequence: 1, threads: [shell("first")] });
    expect(yield* Queue.take(seen)).toEqual(["first"]);

    // The task's record here changing is the one sign that work there moved on.
    registry.set(source, { subagents: [task("completed")] });
    yield* Queue.take(requests);
    yield* Queue.offer(replies, {
      snapshotSequence: 2,
      threads: [shell("first"), shell("second")],
    });
    expect(yield* Queue.take(seen)).toEqual(["first", "second"]);

    // Connected, its live rows win over its family's copies, and a removed thread stays out.
    registry.set(live, [shell("first", "first, live")]);
    registry.set(
      family,
      AsyncResult.success({
        snapshotSequence: 3,
        threads: [shell("first"), shell("second"), shell("removed")],
      }),
    );
    registry.set(phase, "connected");
    expect(registry.get(overview).map(({ title }) => title)).toEqual(["first, live", "second"]);
    expect(yield* Queue.size(requests)).toBe(0);
  }).pipe(Effect.scoped),
);
