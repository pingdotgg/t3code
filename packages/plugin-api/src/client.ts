import type { ProviderDriverKind } from "@t3tools/contracts";
import type {
  ProviderClientDefinition,
  ProviderEnvironmentField,
} from "@t3tools/provider-core/client";

import type { ProviderPluginIdentity } from "./release.ts";

export interface ClientProviderPlugin extends ProviderPluginIdentity {
  readonly target: "web";
  readonly preparations?: ReadonlyArray<{
    readonly localId: string;
    readonly label: string;
    readonly description?: string;
    readonly emptyDescription?: string;
    readonly environmentFields?: ReadonlyArray<ProviderEnvironmentField>;
  }>;
  readonly providers: ReadonlyArray<{
    readonly localId: string;
    readonly driverKind: ProviderDriverKind;
    readonly client: ProviderClientDefinition;
  }>;
}
