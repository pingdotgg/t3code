import type { ProviderDriverKind } from "@t3tools/contracts";
import type { ProviderClientDefinition } from "@t3tools/provider-core/client";

import type { ProviderPluginIdentity } from "./release.ts";

export interface ClientProviderPlugin extends ProviderPluginIdentity {
  readonly target: "web";
  readonly providers: ReadonlyArray<{
    readonly localId: string;
    readonly driverKind: ProviderDriverKind;
    readonly client: ProviderClientDefinition;
  }>;
}
