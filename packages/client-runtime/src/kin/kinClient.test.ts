import {
  AuthKinChatScope,
  EnvironmentId,
  KinChatError,
  KinOrgId,
  KinRecordKey,
  type AuthSessionState,
  type KinWorkEvent,
  type KinOrgsListResult,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import { runKinCommand } from "./kinRunCommand.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type * as RpcSession from "../rpc/session.ts";
import { makeKinClient, type KinClientPlatform } from "./kinClient.ts";
import { createKinOwnerTimeZoneSync } from "./kinTimeZone.ts";

vi.mock("../state/session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: () => grantedSession }),
}));
const grantedSession = Atom.make<AsyncResult.AsyncResult<AuthSessionState, string>>(
  AsyncResult.success<AuthSessionState>({
    authenticated: true,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "test",
    },
    scopes: [AuthKinChatScope],
    permissions: [AuthKinChatScope],
  }),
);

const env = EnvironmentId.make("kin-host");
const org = KinOrgId.make("org-ambermill");
const otherOrg = KinOrgId.make("org-other");

class HostRefused extends Schema.TaggedError<HostRefused>()("HostRefused", {
  message: Schema.String,
}) {}
type Answers = Record<string, (input: never) => Effect.Effect<unknown, HostRefused>>;

const connected: SupervisorConnectionState = {
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  network: "online",
  phase: "connected",
  attempt: 1,
  generation: 1,
};

/** A host that answers the named Kin methods and records every call; the rest never answer. */
const fakeHost = Effect.fn("TestKinHost.make")(function* (answers: Answers) {
  const calls: Array<{ readonly tag: string; readonly input: unknown }> = [];
  const client = new Proxy({} as WsRpcProtocolClient, {
    get: (_target, tag: string) => (input: never) => {
      calls.push({ tag, input });
      return answers[tag]?.(input) ?? Effect.never;
    },
  });
  const session = (): RpcSession.RpcSession => ({
    client,
    initialConfig: Effect.never,
    subscribeServerConfig: () => Stream.never,
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  });
  const supervisorSession = yield* SubscriptionRef.make(Option.some(session()));
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: new PrimaryConnectionTarget({
      environmentId: env,
      label: "Ambermill host",
      httpBaseUrl: "https://host.example.test",
      wsBaseUrl: "wss://host.example.test",
    }),
    state: yield* SubscriptionRef.make(connected),
    session: supervisorSession,
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const registryService = {
    run: (_id: EnvironmentId, effect: Effect.Effect<unknown, HostRefused, never>) =>
      Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    followStream: (_id: EnvironmentId, stream: Stream.Stream<unknown, HostRefused, never>) =>
      Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    stateChanges: () => SubscriptionRef.changes(supervisor.state),
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];
  const runtime = Atom.runtime(
    Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registryService),
  );
  /** The socket dropped and came back: a new session on the same host. */
  const reconnect = SubscriptionRef.set(supervisorSession, Option.some(session()));
  const count = (tag: string) => calls.filter((call) => call.tag === tag).length;
  return { runtime, calls, count, reconnect };
});

const setup = Effect.fn("TestKinHost.setup")(function* (
  answers: Answers,
  platform?: KinClientPlatform<never>,
) {
  const host = yield* fakeHost(answers);
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  return { ...host, registry, ...makeKinClient(host.runtime, registry, platform) };
});

/** A read's settled answer, with the read kept mounted for the rest of the test. */
const settled = Effect.fn("TestKinHost.settled")(function* <A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
) {
  yield* AtomRegistry.mount(registry, atom);
  return yield* AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true }).pipe(
    Effect.exit,
  );
});

const directory: KinOrgsListResult = {
  orgs: [{ orgId: org, name: "Ambermill Studio", agents: [] }],
  me: [],
} as unknown as KinOrgsListResult;

describe("makeKinClient", () => {
  it.effect("creates one agent per org and name in flight, whatever the domain says", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const started = yield* Queue.unbounded<KinOrgId>();
        const { kinClient, registry, calls } = yield* setup({
          "kin.lead.create": (input: { readonly orgId: KinOrgId }) =>
            Queue.offer(started, input.orgId).pipe(
              Effect.andThen(Deferred.await(gate)),
              Effect.as({ outcome: "created" }),
            ),
        });
        const create = (orgId: KinOrgId, domain: string) =>
          Effect.promise(() =>
            runKinCommand(registry, kinClient.leadCreate, {
              environmentId: env,
              input: { orgId, name: "Finance", domain, charter: "Keeps the books." } as never,
            }),
          );
        // A double tap with the domain edited between the taps, and another company's create.
        const all = yield* Effect.forkChild(
          Effect.all(
            [create(org, "money"), create(org, "money and invoices"), create(otherOrg, "money")],
            { concurrency: "unbounded" },
          ),
        );
        const reached = [yield* Queue.take(started), yield* Queue.take(started)];
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(all);
        expect(reached.toSorted()).toEqual([org, otherOrg].toSorted());
        expect(calls.filter((call) => call.tag === "kin.lead.create")).toHaveLength(2);
      }),
    ),
  );

  it.effect("reads the agents' In hand lines again when a task in Work changes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const asked = yield* Queue.unbounded<void>();
        const work = yield* Queue.unbounded<KinWorkEvent>();
        const { kinClient, registry } = yield* setup({
          "kin.leads.list": () => Queue.offer(asked, undefined).pipe(Effect.as({ leads: [] })),
          "kin.work.subscribe": () => Stream.fromQueue(work),
        } as unknown as Answers);
        yield* settled(registry, kinClient.leads({ environmentId: env, input: { orgId: org } }));
        yield* Queue.take(asked);
        yield* Queue.offer(work, {
          _tag: "counts",
          seq: 1,
          asOf: "2026-11-19T05:00:00.000Z",
          open: 1,
          doing: 0,
          waiting: 1,
          late: 0,
          dueThisWeek: 0,
          whole: true,
          owners: [],
        });
        // W-2 moves from waiting on Rhea to doing on another screen: no `leads` move is sent.
        yield* Queue.offer(work, { _tag: "changed", seq: 2, key: KinRecordKey.make("W-2") });
        yield* Queue.take(asked);
      }),
    ),
  );

  it.effect("reads Check-ins and Profile's Briefs again after either one saves", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let at = "10:30";
        const { kinClient, registry, count, refreshKinBriefs } = yield* setup({
          "kin.checkIns.list": () => Effect.sync(() => ({ checkIns: [{ at }] })),
          "kin.briefs.list": () => Effect.sync(() => ({ briefs: [{ at }] })),
        } as unknown as Answers);
        const input = { environmentId: env, input: { orgId: org } };
        const both = Effect.all([
          settled(registry, kinClient.checkIns(input)),
          settled(registry, kinClient.briefs(input)),
        ]);
        yield* both;
        // Rhea saves 09:30 in Profile → Briefs, then opens Check-ins within the read's 30 seconds.
        at = "09:30";
        refreshKinBriefs(env, org);
        const [checkIns, briefs] = yield* both;
        expect([checkIns, briefs]).toEqual([
          Exit.succeed({ checkIns: [{ at: "09:30" }] }),
          Exit.succeed({ briefs: [{ at: "09:30" }] }),
        ]);
        expect([count("kin.checkIns.list"), count("kin.briefs.list")]).toEqual([2, 2]);
      }),
    ),
  );

  it.effect("hands each directory answer to the app's device cache", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const saved: Array<KinOrgsListResult> = [];
        const { kinClient, registry } = yield* setup(
          { "kin.orgs.list": () => Effect.succeed(directory) },
          { onOrgs: (_environmentId, result) => Effect.sync(() => saved.push(result)) },
        );
        yield* settled(registry, kinClient.orgs({ environmentId: env, input: {} }));
        expect(saved).toEqual([directory]);
      }),
    ),
  );

  it.effect("reads a private ask once for its line; one the host won't give stays a line", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const ask = { askId: "ask-14", chatId: "zoya-finance", widget: { widgetId: "w-14" } };
        const { kinClient, registry, count } = yield* setup({
          "kin.asks.get": (input: { readonly askId: string }) =>
            input.askId === "ask-14"
              ? Effect.succeed(ask)
              : Effect.fail(new KinChatError({ reason: "not_found", message: "Not found." })),
        } as Answers);
        // Any signed-in person may ask; the host decides whose ask it gives.
        yield* AtomRegistry.mount(registry, kinClient.asksGet.permissionAtom(env));
        expect(registry.get(kinClient.asksGet.permissionAtom(env))).toBe(true);
        const line = (askId: string) => kinClient.askCard({ environmentId: env, input: { askId } });
        expect(yield* settled(registry, line("ask-14"))).toEqual(
          Exit.succeed({ kind: "card", ask }),
        );
        yield* settled(registry, line("ask-14"));
        expect(count("kin.asks.get")).toBe(1);
        expect(yield* settled(registry, line("ask-15"))).toEqual(Exit.succeed({ kind: "line" }));
      }),
    ),
  );

  it.effect("hides an owner-level control until the host says who this is, and still asks", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { kinClient, registry, count } = yield* setup({
          "kin.agents.defaults.set": () => Effect.fail(new HostRefused({ message: "not allowed" })),
        });
        yield* AtomRegistry.mount(registry, kinClient.agentDefaultsSet.permissionAtom(env));
        expect(registry.get(kinClient.agentDefaultsSet.permissionAtom(env))).toBe(false);
        // The hidden control is a courtesy: a call still goes, and the host's answer is the answer.
        const outcome = yield* Effect.promise(() =>
          runKinCommand(registry, kinClient.agentDefaultsSet, {
            environmentId: env,
            input: { orgId: org } as never,
          }),
        );
        expect(count("kin.agents.defaults.set")).toBe(1);
        expect(AsyncResult.isFailure(outcome)).toBe(true);
      }),
    ),
  );
});

describe("createKinOwnerTimeZoneSync", () => {
  const device = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const zoneHost = (access: () => Effect.Effect<unknown, HostRefused>) =>
    Effect.gen(function* () {
      const host = yield* fakeHost({
        "kin.access.me": access,
        "kin.triggers.getTimeZone": () => Effect.succeed({ orgId: org, timeZone: "Etc/GMT+13" }),
        "kin.triggers.setTimeZone": (input: { readonly timeZone: string }) =>
          Effect.succeed({ orgId: org, timeZone: input.timeZone }),
      });
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const sync = createKinOwnerTimeZoneSync(host.runtime);
      const run = Effect.promise(async () => {
        await sync(registry, env, [org]);
      });
      const setTo = () =>
        host.calls.flatMap((call) =>
          call.tag === "kin.triggers.setTimeZone"
            ? [(call.input as { readonly timeZone: string }).timeZone]
            : [],
        );
      return { ...host, registry, sync, run, setTo };
    });

  it.effect("sets the owner's zone after a first read that failed, then stops asking", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let reads = 0;
        const { run, count, setTo } = yield* zoneHost(() =>
          reads++ === 0
            ? Effect.fail(new HostRefused({ message: "not connected yet" }))
            : Effect.succeed({ access: "owner" }),
        );
        yield* run;
        expect(setTo()).toEqual([]);
        yield* run;
        expect(setTo()).toEqual([device]);
        yield* run;
        expect([count("kin.access.me"), setTo()]).toEqual([2, [device]]);
      }),
    ),
  );

  it.effect("sets the owner's zone when the session's grants arrive after the directory", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { registry, sync, setTo } = yield* zoneHost(() =>
          Effect.succeed({ access: "owner" }),
        );
        const granted = registry.get(grantedSession);
        registry.set(grantedSession, AsyncResult.initial());
        const synced = sync(registry, env, [org]);
        registry.set(grantedSession, granted);
        yield* Effect.promise(async () => {
          await synced;
        });
        expect(setTo()).toEqual([device]);
      }),
    ),
  );

  it.effect.each(["co_owner", "member"])("never sets it for a %s, and asks once", (access) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { run, count, setTo } = yield* zoneHost(() => Effect.succeed({ access }));
        yield* run;
        yield* run;
        expect([count("kin.access.me"), setTo()]).toEqual([1, []]);
      }),
    ),
  );

  it.effect("stops asking once the host refuses the zone", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* fakeHost({
          "kin.access.me": () => Effect.succeed({ access: "owner" }),
          "kin.triggers.getTimeZone": () => Effect.succeed({ orgId: org, timeZone: "Etc/GMT+13" }),
          "kin.triggers.setTimeZone": () =>
            Effect.fail(new KinChatError({ reason: "invalid_state", message: "Invalid zone." })),
        } as unknown as Answers);
        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
        const sync = createKinOwnerTimeZoneSync(host.runtime);
        const run = Effect.promise(async () => {
          await sync(registry, env, [org]);
        });
        yield* run;
        yield* run;
        expect(host.count("kin.triggers.setTimeZone")).toBe(1);
      }),
    ),
  );
});
