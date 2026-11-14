import type { ProviderDriverKind, ProviderInstanceId } from "@t2code/contracts/providerInstance";
import type { ServerProvider } from "@t2code/contracts/server";
import type * as Stream from "effect/Stream";
import type { ManagedServerProvider } from "@t2code/provider-core/server/snapshot";

export type ProviderSnapshotSource = {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly getSnapshot: ManagedServerProvider["getSnapshot"];
  readonly refresh: ManagedServerProvider["refresh"];
  readonly streamChanges: Stream.Stream<ServerProvider>;
};
