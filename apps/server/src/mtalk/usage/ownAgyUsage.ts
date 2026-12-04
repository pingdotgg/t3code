import * as NodeServices from "@effect/platform-node/NodeServices";
import { UsageLimitSourceId, type UsageLimitSourceSnapshot } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import { makeAntigravityUsageProbe } from "../../provider/antigravityUsageLimits.ts";

export const readOwnAgyUsage = Effect.fn("MtalkUsage.readOwnAgyUsage")(function* () {
  const home = yield* HostProcess.HomeDirectory;
  const environment = yield* HostProcess.Environment;
  const executablePath = yield* resolveCommandPath("agy", { env: environment });
  const probe = yield* makeAntigravityUsageProbe({
    profileDirectory: home,
    authMethod: "oauth-personal",
    environment,
    useOwnSignIn: Effect.succeed(true),
    executable: Effect.succeed({ executablePath: executablePath ?? "agy", version: null }),
  });
  const limits = executablePath
    ? yield* probe.probe
    : makeUnavailableUsageLimits({
        checkedAt: DateTime.formatIso(yield* DateTime.now),
        reason: "unsupported",
        message: "Antigravity CLI (agy) was not found on PATH.",
      });
  return {
    id: UsageLimitSourceId.make("mtalk-own-agy-sign-in"),
    kind: "agy",
    label: "Gemini",
    checkedAt: limits.checkedAt,
    accounts: [],
    ownAgyUsage: limits,
    ...(limits.unavailable?.message ? { error: limits.unavailable.message } : {}),
  } satisfies UsageLimitSourceSnapshot;
}, Effect.provide(NodeServices.layer));
