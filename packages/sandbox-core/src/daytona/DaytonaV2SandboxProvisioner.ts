import type * as DaytonaV2 from "@alchemy.run/daytona/v2";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Alchemy from "alchemy";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  buildServerAnswersProbeArgv,
  buildT3ConnectRequestArgv,
  buildT3ConnectRequestStatusArgv,
  decodeConnectRequestOutput,
  planaSandboxInput,
} from "../bootstrap/sandboxBlueprint.ts";
import {
  type RunningSandbox,
  SandboxProvisioner,
  SandboxServerNotReady,
} from "../wake/SandboxWakeWorker.ts";

export class DaytonaV2ConnectRequestError extends Schema.TaggedError<DaytonaV2ConnectRequestError>()(
  "DaytonaV2ConnectRequestError",
  {
    sandboxId: Schema.String,
    detail: Schema.optionalKey(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const suffix = this.detail ? `: ${this.detail}` : "";
    return `Daytona v2 sandbox '${this.sandboxId}' could not ask to join its account${suffix}`;
  }
}

const CONNECT_REQUEST_TIMEOUT = Duration.seconds(30);
/**
 * A new sandbox's server migrates its database for a few seconds after Daytona reports it
 * running. With the create and both `t3 connect` calls, this fits the relay's 60 s ensure.
 */
const SERVER_ANSWER_TIMEOUT = Duration.seconds(20);

/** One Daytona project's `CreateSandbox` binding, and the Worker it runs in. */
export interface DaytonaV2Sandboxes {
  readonly client: DaytonaV2.CreateSandboxClient;
  readonly runtimeContext: Alchemy.BaseRuntimeContext;
}

/**
 * What a `t3 connect` call printed: a request waiting for approval, `null` when the sandbox is
 * linked or approved, or `"no_request"` when it has no live request.
 */
const approvalFrom = (result: {
  readonly exitCode: number;
  readonly stdout: string;
}): { readonly requestId: string; readonly code: string } | null | "no_request" => {
  if (result.exitCode !== 0) return "no_request";
  const output = decodeConnectRequestOutput(result.stdout);
  if (Option.isNone(output)) return "no_request";
  switch (output.value.status) {
    case "already_linked":
    case "approved":
    case "linked":
      return null;
    case "pending":
      return { requestId: output.value.requestId, code: output.value.code };
    default:
      return "no_request";
  }
};

/**
 * Asks a running sandbox to join its account with `t3 connect --for`, once per request, after
 * its server answers. The sandbox's image runs `t3` on every boot with the env set at create, and
 * the server links once the account approves the request.
 */
const linkable = (
  sandbox: DaytonaV2.ScopedDaytonaV2Sandbox,
  environmentId: EnvironmentId,
  provide: <A, E>(effect: Effect.Effect<A, E, Alchemy.RuntimeContext>) => Effect.Effect<A, E>,
): RunningSandbox => ({
  requestLink: Effect.fn("DaytonaV2SandboxProvisioner.requestLink")(function* (email: string) {
    const failed = (cause: unknown) =>
      new DaytonaV2ConnectRequestError({ sandboxId: sandbox.sandboxId, cause });
    // The command inherits the sandbox's env, which names the relay and the state dir.
    const connect = (argv: readonly [string, ...Array<string>]) =>
      provide(sandbox.exec(argv, { timeout: CONNECT_REQUEST_TIMEOUT })).pipe(
        Effect.mapError(failed),
      );

    // `t3 connect` refuses while the server is still starting.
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
    // Fails while the sandbox has no request yet.
    const saved = approvalFrom(yield* connect(buildT3ConnectRequestStatusArgv({ environmentId })));
    if (saved !== "no_request") {
      return saved;
    }
    const requested = yield* connect(buildT3ConnectRequestArgv({ environmentId, email }));
    const approval = approvalFrom(requested);
    if (approval === "no_request") {
      return yield* new DaytonaV2ConnectRequestError({
        sandboxId: sandbox.sandboxId,
        detail: `t3 connect --for exited with code ${requested.exitCode}: ${requested.stderr.trim()}`,
      });
    }
    return approval;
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
