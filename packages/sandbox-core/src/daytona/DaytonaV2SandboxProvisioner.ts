import type * as DaytonaV2 from "@alchemy.run/daytona/v2";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Alchemy from "alchemy";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  buildServerAnswersProbeArgv,
  buildT3ConnectGrantArgv,
  planaSandboxInput,
} from "../bootstrap/sandboxBlueprint.ts";
import {
  type RunningSandbox,
  SandboxProvisioner,
  SandboxServerNotReady,
} from "../wake/SandboxWakeWorker.ts";

export class DaytonaV2LinkError extends Schema.TaggedError<DaytonaV2LinkError>()(
  "DaytonaV2LinkError",
  {
    sandboxId: Schema.String,
    detail: Schema.optionalKey(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const suffix = this.detail ? `: ${this.detail}` : "";
    return `Daytona v2 sandbox '${this.sandboxId}' could not link to its account${suffix}`;
  }
}

/** Covers the server's link proof, the relay's link and its tunnel provisioning. */
const LINK_TIMEOUT = Duration.seconds(45);
/**
 * A new sandbox's server migrates its database for a few seconds after Daytona reports it
 * running.
 */
const SERVER_ANSWER_TIMEOUT = Duration.seconds(20);

/** One Daytona project's `CreateSandbox` binding, and the Worker it runs in. */
export interface DaytonaV2Sandboxes {
  readonly client: DaytonaV2.CreateSandboxClient;
  readonly runtimeContext: Alchemy.BaseRuntimeContext;
}

/**
 * Links a running sandbox with `t3 connect --grant` once its server answers. The sandbox's image
 * runs `t3` on every boot with the env set at create, and the command links that server.
 */
const linkable = (
  sandbox: DaytonaV2.ScopedDaytonaV2Sandbox,
  environmentId: EnvironmentId,
  provide: <A, E>(effect: Effect.Effect<A, E, Alchemy.RuntimeContext>) => Effect.Effect<A, E>,
): RunningSandbox => ({
  link: Effect.fn("DaytonaV2SandboxProvisioner.link")(function* (linkGrant: string) {
    // `t3 connect --grant` needs the running server.
    yield* provide(
      sandbox.waitUntilReady(
        { command: buildServerAnswersProbeArgv({ environmentId }) },
        { timeout: SERVER_ANSWER_TIMEOUT },
      ),
    ).pipe(
      Effect.mapError(
        () =>
          new SandboxServerNotReady({
            sandboxId: sandbox.sandboxId,
            timeout: Duration.format(SERVER_ANSWER_TIMEOUT),
          }),
      ),
    );
    // The command inherits the sandbox's env, which names the relay and the state dir.
    const linked = yield* provide(
      sandbox.exec(buildT3ConnectGrantArgv({ environmentId, linkGrant }), {
        timeout: LINK_TIMEOUT,
      }),
    ).pipe(
      Effect.mapError((cause) => new DaytonaV2LinkError({ sandboxId: sandbox.sandboxId, cause })),
    );
    if (linked.exitCode !== 0) {
      return yield* new DaytonaV2LinkError({
        sandboxId: sandbox.sandboxId,
        detail: `t3 connect --grant exited with code ${linked.exitCode}: ${linked.stderr.trim()}`,
      });
    }
  }),
});

/**
 * `SandboxProvisioner` for one Daytona project: every account gets the sandbox named after its
 * environment id, from the binding's base image. `env` joins the sandbox's env at create, which
 * every process in it inherits. Daytona keeps a sandbox's env for its lifetime, so a changed value
 * reaches only sandboxes created after it.
 */
export const layerProvisioner = (options: {
  readonly sandboxes: DaytonaV2Sandboxes;
  readonly orgId: string;
  readonly relayUrl: string;
  readonly env?: Readonly<Record<string, string>>;
}) => {
  const { client, runtimeContext } = options.sandboxes;
  const provide = <A, E>(effect: Effect.Effect<A, E, Alchemy.RuntimeContext>) =>
    Effect.provideService(effect, Alchemy.RuntimeContext, runtimeContext);
  const getOrCreate = (input: { readonly userId: string; readonly environmentId: EnvironmentId }) =>
    provide(
      client.getOrCreate(
        input.environmentId,
        planaSandboxInput({
          environmentId: input.environmentId,
          ownerUserId: input.userId,
          orgId: options.orgId,
          relayUrl: options.relayUrl,
          ...(options.env === undefined ? {} : { extraEnv: options.env }),
        }),
      ),
    );

  return Layer.succeed(
    SandboxProvisioner,
    SandboxProvisioner.of({
      ensure: Effect.fn("DaytonaV2SandboxProvisioner.ensure")(function* (input) {
        const sandbox = yield* getOrCreate(input);
        return linkable(sandbox, input.environmentId, provide);
      }),
      // A restart passes through `stopped` on its way back to `running`, so the restart only
      // asks and `getOrCreate` does the waiting.
      restart: Effect.fn("DaytonaV2SandboxProvisioner.restart")(function* (input) {
        const sandbox = yield* getOrCreate(input);
        yield* provide(sandbox.restartSandbox());
        yield* getOrCreate(input);
      }),
      // Only Daytona's API and toolbox count as activity, not the server's turns or its tunnel.
      keepAwake: Effect.fn("DaytonaV2SandboxProvisioner.keepAwake")(function* (input) {
        const page = yield* provide(
          client.search({ labels: { name: input.environmentId }, status: ["running"] }),
        );
        yield* Effect.forEach(
          page.sandboxes,
          (found) =>
            provide(client.get(found.id)).pipe(
              Effect.flatMap((sandbox) =>
                sandbox === undefined ? Effect.void : provide(sandbox.resetSandboxIdleTimer()),
              ),
            ),
          { discard: true },
        );
      }),
      // Names aren't unique in Daytona v2, so every sandbox labelled with the name goes.
      delete: Effect.fn("DaytonaV2SandboxProvisioner.delete")(function* (input) {
        const page = yield* provide(client.search({ labels: { name: input.environmentId } }));
        yield* Effect.forEach(page.sandboxes, (sandbox) => provide(client.delete(sandbox.id)), {
          discard: true,
        });
      }),
    }),
  );
};
