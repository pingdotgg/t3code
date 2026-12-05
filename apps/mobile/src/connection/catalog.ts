import { DeviceTunnelMonitor } from "@t3tools/client-runtime/connection";
import { createEnvironmentCatalogAtoms } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { connectionAtomRuntime } from "./runtime";

export const environmentCatalog = createEnvironmentCatalogAtoms(connectionAtomRuntime);

export const deviceTunnelStalledAtom = connectionAtomRuntime.atom(
  Stream.unwrap(
    DeviceTunnelMonitor.DeviceTunnel.pipe(
      Effect.map((deviceTunnel) => SubscriptionRef.changes(deviceTunnel.stalled)),
    ),
  ),
  { initialValue: new Set<EnvironmentId>() as ReadonlySet<EnvironmentId> },
);
