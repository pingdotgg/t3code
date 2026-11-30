import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ClusterRegistry from "./ClusterRegistry.ts";
import { clusterHosts, resumeLeaseName } from "./clusterModel.ts";

/** Where the cluster resumed a thread of a host that went silent. */
export interface ResumedThread {
  readonly environmentId: string;
  readonly threadId: string;
  /** The resuming host's label, when the registry still lists it. */
  readonly label: string | null;
}

/** What the shared host registry says about another environment. */
export interface EnvironmentDown {
  /** When the registry last heard the environment's heartbeat. */
  readonly lastSeen: number;
}

export interface EnvironmentHealthShape {
  /**
   * The registry's verdict that this environment stopped its heartbeat, or null while it is
   * alive, unknown to the registry, or the registry cannot be read: only a positive verdict
   * counts, so a registry outage never fails anything.
   */
  readonly down: (environmentId: string) => Effect.Effect<EnvironmentDown | null>;
  /** The thread the cluster resumed this one as on a surviving host, if it did. */
  readonly resumedAs: (threadId: string) => Effect.Effect<ResumedThread | null>;
}

/** Without a registry nothing is known, and callers fall back to their own timeouts. */
export const unknownHealth: EnvironmentHealthShape = {
  down: () => Effect.succeed(null),
  resumedAs: () => Effect.succeed(null),
};

/**
 * The cluster's view of other environments (gils-hosts heartbeats and resume records), read by
 * whatever waits on work there, so a host that went down ends that wait within minutes instead
 * of a long silence timeout. A reference, so tests and servers without a registry get
 * `unknownHealth`.
 */
export const EnvironmentHealth = Context.Reference<EnvironmentHealthShape>(
  "t3/cluster/EnvironmentHealth",
  { defaultValue: () => unknownHealth },
);

/** Several followers ask at once; the registry's host list is read at most this often. */
const HOSTS_CACHE = Duration.seconds(60);
/** After a failed read nobody here asks again for this long (gils-studio/home#644). */
const FAILURE_PAUSE = Duration.minutes(2);

const ResumeRecord = Schema.Struct({
  toEnvironmentId: Schema.String,
  toThreadId: Schema.String,
});
const decodeResumeRecord = Schema.decodeUnknownOption(ResumeRecord);

const make = Effect.gen(function* () {
  const registry = yield* ClusterRegistry.ClusterRegistry;
  if (Option.isNone(registry.client)) return unknownHealth;
  const client = registry.client.value;

  let cached: { readonly at: number; readonly hosts: ReturnType<typeof clusterHosts> } | null =
    null;
  let failedAt: number | null = null;
  const hosts = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (cached !== null && now - cached.at < Duration.toMillis(HOSTS_CACHE)) return cached.hosts;
    if (failedAt !== null && now - failedAt < Duration.toMillis(FAILURE_PAUSE)) {
      return yield* Effect.fail("host registry paused after a failure");
    }
    const listed = yield* client.hosts.pipe(
      Effect.tapError(() =>
        Effect.sync(() => {
          failedAt = now;
        }),
      ),
    );
    failedAt = null;
    const next = { at: now, hosts: clusterHosts(listed.hosts, listed.now) };
    cached = next;
    return next.hosts;
  });

  const down: EnvironmentHealthShape["down"] = (environmentId) =>
    hosts.pipe(
      Effect.map((known) => {
        const host = known.find((candidate) => candidate.report.environmentId === environmentId);
        return host === undefined || host.alive ? null : { lastSeen: host.lastSeen };
      }),
      Effect.orElseSucceed(() => null),
    );

  const resumedAs: EnvironmentHealthShape["resumedAs"] = Effect.fn("EnvironmentHealth.resumedAs")(
    function* (threadId: string) {
      const state = yield* client.readState(resumeLeaseName(threadId));
      if (Option.isNone(state)) return null;
      const record = decodeResumeRecord(state.value);
      if (Option.isNone(record)) return null;
      const known = yield* hosts.pipe(Effect.orElseSucceed(() => []));
      const label =
        known.find((host) => host.report.environmentId === record.value.toEnvironmentId)?.report
          .label ?? null;
      return {
        environmentId: record.value.toEnvironmentId,
        threadId: record.value.toThreadId,
        label,
      };
    },
    Effect.orElseSucceed(() => null),
  );

  return { down, resumedAs } satisfies EnvironmentHealthShape;
});

export const layer = Layer.effect(EnvironmentHealth, make);
