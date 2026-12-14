import type { DeliveryScope, DeliveryEvidence } from "@t3tools/contracts";
import { isMeituanServiceEnabled } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  makeRecoverMcmAuthentication,
  makeResolveMCodeCommand,
} from "../sourceControl/MCodeRuntime.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ProcessRunner from "../processRunner.ts";
import * as Settings from "../serverSettings.ts";

const Plan = Schema.Struct({
  id: Schema.Number,
  status: Schema.Number,
  steps: Schema.Array(
    Schema.Struct({
      status: Schema.Number,
      stepOperation: Schema.optional(
        Schema.NullOr(
          Schema.Struct({
            items: Schema.Array(
              Schema.Struct({
                appKey: Schema.String,
                env: Schema.String,
                status: Schema.String,
                prList: Schema.optional(Schema.Array(Schema.Struct({ link: Schema.String }))),
              }),
            ),
          }),
        ),
      ),
    }),
  ),
});

const decodePlan = Schema.decodeUnknownSync(Plan);
const decodePlanJson = Schema.decodeEffect(Schema.fromJsonString(Plan));

export function readMcmCoverage(
  input: unknown,
  services: DeliveryScope["changedServices"],
): DeliveryEvidence["releases"] {
  const plan = decodePlan(input);
  if (plan.status !== 8) return [];
  return services.flatMap((service) =>
    plan.steps.some(
      (step) =>
        step.status === 3 &&
        step.stepOperation?.items.some(
          (operation) =>
            operation.appKey === service.appkey &&
            operation.env === service.target &&
            operation.status === "SUCCEED" &&
            operation.prList?.some((pr) => pr.link === service.revision),
        ),
    )
      ? [{ ...service, planId: String(plan.id), completed: true }]
      : [],
  );
}

export class McmReleaseError extends Schema.TaggedError<
  McmReleaseError,
  { readonly brand: unique symbol }
>()("McmReleaseError", {
  reason: Schema.Literals([
    "disabled",
    "invalid-plan",
    "unauthenticated",
    "forbidden",
    "not-found",
    "timeout",
    "truncated-output",
    "command-failed",
    "invalid-response",
    "unavailable",
  ]),
  exitCode: Schema.optional(Schema.Number),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    switch (this.reason) {
      case "disabled":
        return "MCM queries require the Meituan requirements integration.";
      case "invalid-plan":
        return "Invalid MCM plan identifier.";
      case "unauthenticated":
        return "MCM authentication expired or is unavailable. Sign in with Meituan OIDC in Settings → Meituan integration.";
      case "forbidden":
        return "MCM denied access to this plan. Check the account's permissions.";
      case "not-found":
        return "The MCM plan was not found. Check the plan identifier.";
      case "timeout":
        return "The MCM plan query timed out. Check the server's connection.";
      case "truncated-output":
        return "The MCM plan response exceeded the output limit.";
      case "invalid-response":
        return "MCM returned an invalid plan response.";
      case "command-failed":
        return `The MCM command failed${this.exitCode === undefined ? "" : ` (exit code ${this.exitCode})`}.`;
      case "unavailable":
        return "Could not run the MCM plan query on this server.";
    }
  }
}
const isMcmReleaseError = Schema.is(McmReleaseError);

function classifyMcmCommandFailure(result: {
  readonly timedOut: boolean;
  readonly stdoutTruncated: boolean;
  readonly stderr: string;
}): McmReleaseError["reason"] {
  if (result.timedOut) return "timeout";
  if (result.stdoutTruncated) return "truncated-output";
  if (
    /auth.*expired|not authenticated|unauthorized|no token|token.*(?:invalid|expired)|\b401\b/iu.test(
      result.stderr,
    )
  )
    return "unauthenticated";
  if (/permission denied|forbidden|access denied|\b403\b/iu.test(result.stderr)) return "forbidden";
  if (/not found|does not exist|\b404\b/iu.test(result.stderr)) return "not-found";
  return "command-failed";
}

export class McmReleaseService extends Context.Service<
  McmReleaseService,
  {
    readonly read: (
      planId: string,
      services: DeliveryScope["changedServices"],
    ) => Effect.Effect<DeliveryEvidence["releases"], McmReleaseError>;
  }
>()("t3/work-items/McmReleaseService") {}

export const layer = Layer.effect(
  McmReleaseService,
  Effect.gen(function* () {
    const runner = yield* ProcessRunner.ProcessRunner;
    const settings = yield* Settings.ServerSettingsService;
    const resolveMCodeCommand = yield* makeResolveMCodeCommand;
    const recoverMcmAuthentication = yield* makeRecoverMcmAuthentication;
    const cwd = yield* HostProcess.WorkingDirectory;
    const read = Effect.fn("McmReleaseService.read")(
      function* (planId: string, services: DeliveryScope["changedServices"]) {
        if (!isMeituanServiceEnabled(yield* settings.getSettings, "requirements"))
          return yield* new McmReleaseError({
            reason: "disabled",
            cause: new Error("Meituan integration is disabled on this environment."),
          });
        if (!/^[1-9]\d*$/.test(planId))
          return yield* new McmReleaseError({
            reason: "invalid-plan",
            cause: new Error("Invalid MCM plan identifier"),
          });
        const input = {
          operation: "McmReleaseService.read",
          cwd,
          command: "mcm",
          args: ["plan", "detail", planId, "--format", "json"],
          timeout: "30 seconds" as const,
        };
        const invocation = yield* resolveMCodeCommand(input);
        const result = yield* runner
          .run({ ...input, ...invocation })
          .pipe(Effect.flatMap((result) => recoverMcmAuthentication(input, result)));
        if (result.code !== 0 || result.timedOut || result.stdoutTruncated)
          return yield* new McmReleaseError({
            reason: classifyMcmCommandFailure(result),
            ...(result.code === null ? {} : { exitCode: result.code }),
            cause: new Error("MCM command returned an unsuccessful result."),
          });
        const plan = yield* decodePlanJson(result.stdout).pipe(
          Effect.mapError((cause) => new McmReleaseError({ reason: "invalid-response", cause })),
        );
        return readMcmCoverage(plan, services);
      },
      Effect.mapError((cause) =>
        isMcmReleaseError(cause) ? cause : new McmReleaseError({ reason: "unavailable", cause }),
      ),
    );
    return { read };
  }),
);
