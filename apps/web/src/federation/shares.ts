import * as Contracts from "@t3tools/contracts";
import * as PluginRelease from "@t3tools/plugin-api/release";
import { makeProviderHostShares, providerClientShareKeys } from "@t3tools/plugin-api/sharing";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const modules = {
  "@t3tools/contracts": Contracts,
  "@t3tools/plugin-api/release": PluginRelease,
  "effect/Effect": Effect,
  "effect/Schema": Schema,
} satisfies Record<(typeof providerClientShareKeys)[number], object>;

export const providerClientShares = makeProviderHostShares(modules);
