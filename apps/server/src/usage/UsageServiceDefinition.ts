import type {
  UsagePricing,
  UsageReadError,
  UsageSummary,
  UsageSummaryInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export class UsageService extends Context.Service<
  UsageService,
  {
    readonly readSummary: (input: UsageSummaryInput) => Effect.Effect<UsageSummary, UsageReadError>;
    readonly refreshRates: Effect.Effect<UsagePricing>;
  }
  // @effect-diagnostics-next-line deterministicKeys:off -- the tag stays stable while its implementation is lazy.
>()("t3/usage/UsageService") {}
