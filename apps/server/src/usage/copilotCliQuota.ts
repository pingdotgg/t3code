// @effect-diagnostics nodeBuiltinImport:off
import * as NodeModule from "node:module";

import { providerProbeEnvironment } from "@t3tools/provider-core/server/snapshotProbe";
import { clampPercent } from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const requireFromServer = NodeModule.createRequire(import.meta.url);

class CopilotSdkError extends Schema.TaggedError<
  CopilotSdkError,
  { readonly brand: unique symbol }
>()("CopilotSdkError", { cause: Schema.Defect() }) {}

const sdkError = (cause: unknown) => new CopilotSdkError({ cause });

const quotaWindowLabels = {
  premium_interactions: "Copilot premium requests",
  chat: "Copilot chat requests",
  completions: "Copilot completions",
} as const;
const decodeQuota = Schema.decodeUnknownOption(
  Schema.Struct({
    isUnlimitedEntitlement: Schema.Boolean,
    entitlementRequests: Schema.Finite,
    remainingPercentage: Schema.Finite,
    resetDate: Schema.optional(Schema.String),
  }),
);
const decodeQuotaSnapshots = Schema.decodeUnknownOption(
  Schema.Record(Schema.String, Schema.Unknown),
);

export function copilotQuotaWindows(input: unknown) {
  const snapshots = decodeQuotaSnapshots(input);
  if (Option.isNone(snapshots)) return [];
  return Object.entries(quotaWindowLabels).flatMap(([key, label]) => {
    const quota = decodeQuota(snapshots.value[key]);
    if (
      Option.isNone(quota) ||
      quota.value.isUnlimitedEntitlement ||
      quota.value.entitlementRequests <= 0
    ) {
      return [];
    }
    const { remainingPercentage, resetDate } = quota.value;
    const resetsAt =
      resetDate === undefined
        ? undefined
        : DateTime.make(resetDate).pipe(Option.map(DateTime.formatIso), Option.getOrUndefined);
    return [
      {
        id: `copilot:${key}`,
        label,
        kind: "monthly" as const,
        usedPercent: clampPercent(100 - remainingPercentage),
        ...(resetsAt === undefined ? {} : { resetsAt }),
      },
    ];
  });
}

const resolveSdkExecutable = Effect.fn("CopilotCliQuota.resolveSdkExecutable")(function* (
  command: string,
) {
  if (!/\.(?:cmd|bat)$/iu.test(command)) return command;
  const path = yield* Path.Path;
  const files = yield* FileSystem.FileSystem;
  const arch = yield* HostProcess.Architecture;
  // The SDK spawns a native executable, not npm's Windows batch shim.
  const loader = path.join(
    path.dirname(command),
    "node_modules",
    "@github",
    "copilot",
    "npm-loader.js",
  );
  if (!(yield* files.exists(loader))) return undefined;
  return yield* Effect.try({
    try: () => NodeModule.createRequire(loader).resolve(`@github/copilot-win32-${arch}`),
    catch: sdkError,
  });
});

export const isLegacyCopilotProtocol = (cause: unknown) =>
  cause instanceof Error &&
  /^SDK protocol version mismatch: SDK supports versions \d+-\d+, but server reports version 3\./u.test(
    cause.message,
  );

type QuotaClient =
  | import("@microsoft/copilot-sdk").CopilotClient
  | import("@github/copilot-sdk").CopilotClient;

const readSdkQuota = Effect.fn("CopilotCliQuota.readSdkQuota")(function* (
  makeClient: () => QuotaClient,
) {
  const client = yield* Effect.acquireRelease(
    Effect.try({ try: makeClient, catch: sdkError }),
    (client) =>
      Effect.tryPromise({ try: () => client.forceStop(), catch: sdkError }).pipe(Effect.ignore),
  );
  yield* Effect.tryPromise({ try: () => client.start(), catch: sdkError });
  const account = yield* Effect.tryPromise({ try: () => client.getAuthStatus(), catch: sdkError });
  if (!account.isAuthenticated)
    return { error: "Sign in to GitHub Copilot CLI on this environment to read its quotas." };
  const { quotaSnapshots } = yield* Effect.tryPromise({
    try: () => client.rpc.account.getQuota({}),
    catch: sdkError,
  });
  const windows = copilotQuotaWindows(quotaSnapshots);
  return windows.length === 0
    ? { error: "GitHub Copilot CLI did not report any finite account quotas." }
    : { windows };
}, Effect.scoped);

export const readCopilotCliQuota = Effect.fn("UsageLimitSources.readCopilotCliQuota")(
  function* () {
    const env = providerProbeEnvironment(yield* HostProcess.Environment);
    const command = yield* resolveCommandPath("copilot", { env });
    if (command === null)
      return { error: "GitHub Copilot CLI (copilot) was not found on this environment's PATH." };
    const executable = yield* resolveSdkExecutable(command);
    if (executable === undefined)
      return { error: "Install the official GitHub Copilot CLI executable to read its quotas." };
    const files = yield* FileSystem.FileSystem;
    const workingDirectory = yield* files.makeTempDirectoryScoped({ prefix: "t3-copilot-quota-" });
    return yield* readSdkQuota(() => {
      const sdk = requireFromServer(
        "@microsoft/copilot-sdk",
      ) as typeof import("@microsoft/copilot-sdk");
      return new sdk.CopilotClient({
        mode: "coding-agent",
        observability: { logLevel: "none" },
        runtime: sdk.RuntimeConnection.forSpawnedStdio({ path: executable, env, workingDirectory }),
      });
    }).pipe(
      // CLI distributions can advertise different protocols even at the same version.
      Effect.catchIf(
        (error) => isLegacyCopilotProtocol(error.cause),
        () =>
          readSdkQuota(() => {
            const sdk = requireFromServer(
              "@github/copilot-sdk",
            ) as typeof import("@github/copilot-sdk");
            return new sdk.CopilotClient({
              env,
              workingDirectory,
              logLevel: "none",
              connection: sdk.RuntimeConnection.forStdio({ path: executable }),
            });
          }),
      ),
    );
  },
  Effect.scoped,
  Effect.timeout("10 seconds"),
  Effect.orElseSucceed(() => ({ error: "Could not read GitHub Copilot CLI quotas." })),
);
