import type { ProviderDriverKind } from "@t3tools/contracts";
import type { AnyProviderDriver } from "@t3tools/provider-core/server/driver";

import type { ProviderPluginIdentity } from "./release.ts";

export interface ServerProviderPlugin<R = never, UsageR = unknown> extends ProviderPluginIdentity {
  readonly target: "node";
  readonly providers: ReadonlyArray<{
    readonly localId: string;
    readonly driverKind: ProviderDriverKind;
    readonly driver: AnyProviderDriver<R, UsageR>;
  }>;
}
