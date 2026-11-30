import { UsageLimitSourceError, type HttpQuotaResponse } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const MISTRAL_VIBE_BUDGET_URL = "https://api.mistral.ai/v1/billing/budget";

const decodeBudget = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      vibe_budget: Schema.optional(
        Schema.NullOr(
          Schema.Struct({
            initial_budget: Schema.Finite,
            usage_percentage: Schema.Finite,
            reset_at: Schema.optional(Schema.NullOr(Schema.String)),
          }),
        ),
      ),
    }),
  ),
);

export const decodeMistralVibeQuota = Effect.fn("UsageLimitSources.decodeMistralVibeQuota")(
  function* (
    json: string,
  ): Effect.fn.Return<typeof HttpQuotaResponse.Type, Schema.SchemaError | UsageLimitSourceError> {
    const { vibe_budget: budget } = yield* decodeBudget(json);
    if (!budget || budget.initial_budget <= 0) {
      return yield* new UsageLimitSourceError({
        detail: "No monthly Vibe allowance was reported.",
      });
    }
    const reset = budget.reset_at ? DateTime.make(budget.reset_at) : Option.none();
    return {
      version: 1,
      accounts: [
        {
          id: "vibe",
          label: "Vibe Code",
          windows: [
            {
              id: "monthly",
              kind: "monthly",
              label: "Monthly allowance",
              usedPercent: Math.max(0, Math.min(100, budget.usage_percentage)),
              ...(Option.isSome(reset) ? { resetsAt: DateTime.formatIso(reset.value) } : {}),
            },
          ],
        },
      ],
    };
  },
);
