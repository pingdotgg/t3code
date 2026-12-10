import type { ProviderMaintenanceManagedAction } from "@t3tools/provider-core/server/maintenance";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

export class OpenCodeManagedBinary extends Context.Service<
  OpenCodeManagedBinary,
  {
    readonly canInstall: boolean;
    readonly resolveBinaryPath: Effect.Effect<string | null>;
    /** Hold a lease on a managed release directory until the spawned server exits; false if pruned/missing. */
    readonly acquireLease?: (binaryPath: string) => Effect.Effect<boolean, never, Scope.Scope>;
    readonly runManagedUpdate?: ProviderMaintenanceManagedAction["run"];
  }
>()("@t3tools/provider-opencode/server/OpenCodeManagedBinary") {}
