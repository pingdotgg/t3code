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
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as MeituanExternalStatusCache from "../persistence/MeituanExternalStatusCache.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as Settings from "../serverSettings.ts";
import {
  canonicalPullRequestKeyFromUrl,
  pullRequestUrlsMatch,
} from "../sourceControl/threadPullRequests.ts";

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
                repos: Schema.optional(Schema.NullOr(Schema.String)),
                releaseType: Schema.optional(Schema.NullOr(Schema.String)),
                releaseValue: Schema.optional(Schema.NullOr(Schema.String)),
                prList: Schema.optional(
                  Schema.NullOr(
                    Schema.Array(
                      Schema.Struct({
                        link: Schema.optional(Schema.NullOr(Schema.String)),
                      }),
                    ),
                  ),
                ),
                repoData: Schema.optional(
                  Schema.NullOr(
                    Schema.Struct({
                      repo: Schema.optional(Schema.NullOr(Schema.String)),
                      releaseType: Schema.optional(Schema.NullOr(Schema.String)),
                      value: Schema.optional(Schema.NullOr(Schema.String)),
                    }),
                  ),
                ),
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
const encodePlanJson = Schema.encodeEffect(Schema.fromJsonString(Plan));

type DecodedPlan = ReturnType<typeof decodePlan>;
type PlanStepOperation = NonNullable<
  NonNullable<DecodedPlan["steps"][number]["stepOperation"]>
>["items"][number];

const ENV_ALIASES: Readonly<Record<string, string>> = {
  production: "prod",
  prd: "prod",
  online: "prod",
  stage: "staging",
  st: "staging",
  testing: "test",
  qa: "test",
  development: "dev",
};

const ENV_RANKS: Readonly<Record<string, number>> = {
  dev: 0,
  test: 1,
  staging: 2,
  prod: 3,
};

const normalizeMcmEnv = (value: string) => {
  const normalized = value.trim().toLowerCase();
  return ENV_ALIASES[normalized] ?? normalized;
};

const mcmEnvMatchesTarget = (operationEnv: string, serviceTarget: string) => {
  const actual = normalizeMcmEnv(operationEnv);
  const expected = normalizeMcmEnv(serviceTarget);
  if (actual === expected) return true;
  const actualRank = ENV_RANKS[actual];
  const expectedRank = ENV_RANKS[expected];
  return actualRank !== undefined && expectedRank !== undefined && actualRank >= expectedRank;
};

const normalizeMcmRepository = (value: string) =>
  value
    .trim()
    .toLowerCase()
    .replace(/^git\.sankuai\.com\//u, "")
    .replace(/^scm\//u, "")
    .replace(/\.git$/u, "")
    .trim();

const firstNonEmpty = (primary?: string | null, fallback?: string | null) => {
  const first = primary?.trim() ?? "";
  return first.length > 0 ? first : (fallback?.trim() ?? "");
};

const DEFAULT_MCM_RELEASE_BRANCHES = new Set(["master", "main"]);

const isDefaultMcmReleaseBranch = (value: string) =>
  DEFAULT_MCM_RELEASE_BRANCHES.has(
    value
      .trim()
      .toLowerCase()
      .replace(/^(?:refs\/heads\/|origin\/)/u, ""),
  );

const mcmOperationMatchesBranchRelease = (
  operation: PlanStepOperation,
  service: DeliveryScope["changedServices"][number],
  options?: { readonly defaultBranchOnly?: boolean },
) => {
  const releaseType = firstNonEmpty(
    operation.releaseType,
    operation.repoData?.releaseType,
  ).toUpperCase();
  if (releaseType !== "BRANCH") return false;
  const releaseValue = firstNonEmpty(operation.releaseValue, operation.repoData?.value);
  if (releaseValue.length === 0) return false;
  if (options?.defaultBranchOnly === true && !isDefaultMcmReleaseBranch(releaseValue)) return false;
  const rawRepos = firstNonEmpty(operation.repos, operation.repoData?.repo);
  const operationRepos = new Set(
    rawRepos
      .split(",")
      .map(normalizeMcmRepository)
      .filter((repo) => repo.length > 0),
  );
  const serviceRepository = canonicalPullRequestKeyFromUrl(service.revision)?.repository;
  const normalizedServiceRepository =
    serviceRepository === undefined ? "" : normalizeMcmRepository(serviceRepository);
  return normalizedServiceRepository.length > 0 && operationRepos.has(normalizedServiceRepository);
};

const mcmOperationMatchesRevision = (
  operation: PlanStepOperation,
  service: DeliveryScope["changedServices"][number],
) => {
  const prLinks = (operation.prList ?? [])
    .map((pr) => (pr.link ?? "").trim())
    .filter((link) => link.length > 0);
  if (prLinks.length > 0)
    return (
      prLinks.some((link) => pullRequestUrlsMatch(link, service.revision)) ||
      mcmOperationMatchesBranchRelease(operation, service, { defaultBranchOnly: true })
    );
  return mcmOperationMatchesBranchRelease(operation, service);
};

const isTerminalMcmPlanStatus = (status: number) => status === 8 || status === 4 || status === 7;

const readDecodedMcmCoverage = (
  plan: DecodedPlan,
  services: DeliveryScope["changedServices"],
): DeliveryEvidence["releases"] => {
  if (plan.status !== 8) return [];
  return services.flatMap((service) =>
    plan.steps.some(
      (step) =>
        step.status === 3 &&
        step.stepOperation?.items.some(
          (operation) =>
            operation.appKey === service.appkey &&
            mcmEnvMatchesTarget(operation.env, service.target) &&
            operation.status === "SUCCEED" &&
            mcmOperationMatchesRevision(operation, service),
        ),
    )
      ? [{ ...service, planId: String(plan.id), completed: true }]
      : [],
  );
};

export function readMcmCoverage(
  input: unknown,
  services: DeliveryScope["changedServices"],
): DeliveryEvidence["releases"] {
  return readDecodedMcmCoverage(decodePlan(input), services);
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
      options?: { readonly forceRefresh?: boolean },
    ) => Effect.Effect<DeliveryEvidence["releases"], McmReleaseError>;
  }
>()("t3/work-items/McmReleaseService") {}

export const layer = Layer.effect(
  McmReleaseService,
  Effect.gen(function* () {
    const runner = yield* ProcessRunner.ProcessRunner;
    const settings = yield* Settings.ServerSettingsService;
    const meituanCache = yield* Effect.serviceOption(
      MeituanExternalStatusCache.MeituanExternalStatusCache,
    );
    const resolveMCodeCommand = yield* makeResolveMCodeCommand;
    const recoverMcmAuthentication = yield* makeRecoverMcmAuthentication;
    const cwd = yield* HostProcess.WorkingDirectory;
    const read = Effect.fn("McmReleaseService.read")(
      function* (
        planId: string,
        services: DeliveryScope["changedServices"],
        options?: { readonly forceRefresh?: boolean },
      ) {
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
        const canonicalKey = MeituanExternalStatusCache.meituanMcmPlanCacheKey(planId);
        if (options?.forceRefresh !== true && Option.isSome(meituanCache)) {
          const cached = yield* meituanCache.value.get({
            service: "requirements",
            kind: "mcm_plan",
            canonicalKey,
            ttlMs: MeituanExternalStatusCache.MEITUAN_MCM_NON_TERMINAL_TTL_MS,
          });
          if (Option.isSome(cached)) {
            const decoded = yield* decodePlanJson(cached.value.payloadJson).pipe(Effect.option);
            if (Option.isSome(decoded)) return readDecodedMcmCoverage(decoded.value, services);
          }
        }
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
        if (Option.isSome(meituanCache)) {
          const payload = yield* encodePlanJson(plan).pipe(Effect.option);
          if (Option.isSome(payload)) {
            yield* meituanCache.value.put({
              service: "requirements",
              kind: "mcm_plan",
              canonicalKey,
              state: String(plan.status),
              isTerminal: isTerminalMcmPlanStatus(plan.status),
              payloadJson: payload.value,
            });
          }
        }
        return readDecodedMcmCoverage(plan, services);
      },
      Effect.mapError((cause) =>
        isMcmReleaseError(cause) ? cause : new McmReleaseError({ reason: "unavailable", cause }),
      ),
    );
    return { read };
  }),
);
