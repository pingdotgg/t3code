import { ProviderDriverKind, ProviderInstanceId } from "@t2code/contracts/providerInstance";
import type { ProviderDriverCreateInput } from "./driver.ts";
export type { ProviderDriverCreateInput as ProviderAdapterDriverCreateInput } from "./driver.ts";
import * as Schema from "effect/Schema";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import type * as ProviderAdapter from "@t2code/provider-core/server/ProviderAdapter";

export class ProviderAdapterDriverCreateError extends Schema.TaggedError<ProviderAdapterDriverCreateError>()(
  "ProviderAdapterDriverCreateError",
  {
    driver: ProviderDriverKind,
    instanceId: ProviderInstanceId,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to create orchestration-v2 provider adapter ${this.instanceId} (${this.driver}): ${this.detail}`;
  }
}

export interface ProviderAdapterDriver<Config, R = never> {
  readonly create: (
    input: ProviderDriverCreateInput<Config>,
  ) => Effect.Effect<
    ProviderAdapter.ProviderAdapter["Service"],
    ProviderAdapterDriverCreateError,
    R | Scope.Scope
  >;
}
