import type { EnvironmentId } from "@t3tools/contracts";
import * as Alchemy from "alchemy";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  buildPlanaDaytonaCreateRequest,
  buildT3ConnectRequestArgv,
  buildT3ConnectRequestStatusArgv,
  decodeConnectRequestOutput,
} from "../bootstrap/sandboxBlueprint.ts";
import { SandboxProvisioner } from "../wake/SandboxWakeWorker.ts";
import * as DaytonaV2SandboxPool from "./DaytonaV2SandboxPool.ts";

export const DaytonaV2BootstrapStep = Schema.Literals(["resolve_sandbox", "connect_request"]);
export type DaytonaV2BootstrapStep = typeof DaytonaV2BootstrapStep.Type;

export class DaytonaV2BootstrapError extends Schema.TaggedError<DaytonaV2BootstrapError>()(
  "DaytonaV2BootstrapError",
  {
    step: DaytonaV2BootstrapStep,
    providerInstanceId: Schema.String,
    externalId: Schema.String,
    detail: Schema.optionalKey(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const suffix = this.detail ? `: ${this.detail}` : "";
    return `Daytona v2 sandbox '${this.externalId}' bootstrap failed at '${this.step}'${suffix}`;
  }
}

const CONNECT_REQUEST_TIMEOUT = Duration.seconds(30);

export interface DaytonaV2SandboxTarget {
  readonly providerInstanceId: string;
  readonly externalId: string;
}

export interface DaytonaV2SandboxLinkRequest {
  readonly target: DaytonaV2SandboxTarget;
  readonly environmentId: EnvironmentId;
  /** A verified address of the sandbox's account, which the sandbox asks to join. */
  readonly email: string;
  readonly localStateRoot?: string;
}

/** A `t3 connect --for` request that waits for the account to approve it. */
export interface DaytonaV2SandboxApproval {
  readonly requestId: string;
  readonly code: string;
}

/**
 * Asks a Daytona sandbox to join its account with `t3 connect --for`, once per request. The
 * sandbox's image runs `t3` on every boot with the env set at create, and the server links once
 * the account approves the request.
 */
export class DaytonaV2SandboxBootstrap extends Context.Service<
  DaytonaV2SandboxBootstrap,
  {
    /** `null` when the sandbox is linked or approved and needs no approval. */
    readonly requestLink: (
      input: DaytonaV2SandboxLinkRequest,
    ) => Effect.Effect<DaytonaV2SandboxApproval | null, DaytonaV2BootstrapError>;
  }
>()("@t3tools/sandbox-core/daytona/DaytonaV2SandboxBootstrap") {}

/**
 * What a `t3 connect` call printed: a request waiting for approval, `null` when the sandbox is
 * linked or approved, or `"no_request"` when it has no live request.
 */
const approvalFrom = (result: {
  readonly exitCode: number;
  readonly stdout: string;
}): DaytonaV2SandboxApproval | null | "no_request" => {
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

const makeBootstrap = Effect.gen(function* () {
  const pool = yield* DaytonaV2SandboxPool.DaytonaV2SandboxPool;

  return DaytonaV2SandboxBootstrap.of({
    requestLink: Effect.fn("DaytonaV2SandboxBootstrap.requestLink")(function* (input) {
      const { providerInstanceId, externalId } = input.target;
      const failedAt = (step: DaytonaV2BootstrapStep) => (cause: unknown) =>
        new DaytonaV2BootstrapError({ step, providerInstanceId, externalId, cause });
      const { client, runtimeContext } = yield* pool
        .resolve(providerInstanceId)
        .pipe(Effect.mapError(failedAt("resolve_sandbox")));
      const sandbox = yield* client
        .get(externalId)
        .pipe(
          Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
          Effect.mapError(failedAt("resolve_sandbox")),
        );
      if (sandbox === undefined) {
        return yield* new DaytonaV2BootstrapError({
          step: "resolve_sandbox",
          providerInstanceId,
          externalId,
          detail: "sandbox not found",
        });
      }
      // The command inherits the sandbox's env, which names the relay and the state dir.
      const connect = (argv: readonly [string, ...Array<string>]) =>
        sandbox
          .exec(argv, { timeout: CONNECT_REQUEST_TIMEOUT })
          .pipe(
            Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
            Effect.mapError(failedAt("connect_request")),
          );
      const stateInput = {
        environmentId: input.environmentId,
        ...(input.localStateRoot === undefined ? {} : { localStateRoot: input.localStateRoot }),
      };

      // Fails while the sandbox has no request yet.
      const saved = approvalFrom(yield* connect(buildT3ConnectRequestStatusArgv(stateInput)));
      if (saved !== "no_request") {
        return saved;
      }
      const requested = yield* connect(
        buildT3ConnectRequestArgv({ ...stateInput, email: input.email }),
      );
      const approval = approvalFrom(requested);
      if (approval === "no_request") {
        return yield* new DaytonaV2BootstrapError({
          step: "connect_request",
          providerInstanceId,
          externalId,
          detail: `t3 connect --for exited with code ${requested.exitCode}: ${requested.stderr.trim()}`,
        });
      }
      return approval;
    }),
  });
});

export const layer = Layer.effect(DaytonaV2SandboxBootstrap, makeBootstrap);

/**
 * `SandboxProvisioner` for one Daytona project: every account gets a sandbox there.
 * `env` joins the sandbox's env at create, which every process in it inherits. Daytona keeps a
 * sandbox's env for its lifetime, so a changed value reaches only sandboxes created after it.
 */
export const layerProvisioner = (options: {
  readonly providerInstanceId: string;
  readonly orgId: string;
  readonly relayUrl: string;
  readonly image?: string;
  readonly env?: Readonly<Record<string, string>>;
}) =>
  Layer.effect(
    SandboxProvisioner,
    Effect.gen(function* () {
      const bootstrap = yield* DaytonaV2SandboxBootstrap;
      return SandboxProvisioner.of({
        createRequest: ({ userId, environmentId }) =>
          buildPlanaDaytonaCreateRequest({
            providerInstanceId: options.providerInstanceId,
            ownerUserId: userId,
            environmentId,
            orgId: options.orgId,
            relayUrl: options.relayUrl,
            ...(options.image === undefined ? {} : { image: options.image }),
            ...(options.env === undefined ? {} : { extraEnv: options.env }),
          }),
        requestLink: Effect.fn("SandboxProvisioner.requestLink")(function* ({
          environmentId,
          ref,
          email,
        }) {
          return yield* bootstrap.requestLink({ target: ref, environmentId, email });
        }),
      });
    }),
  );
