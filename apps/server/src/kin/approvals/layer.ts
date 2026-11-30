import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as KinPersistence from "../persistence/KinPersistence.ts";
import * as ActionExecutor from "./ActionExecutor.ts";
import * as ActionHandlers from "./ActionHandlers.ts";
import * as ApproverKeys from "./ApproverKeys.ts";
import * as Audit from "../audit/Audit.ts";
import * as AttestationTrust from "./attestation/AttestationTrust.ts";
import * as GrantPorts from "./GrantPorts.ts";
import * as GrantVerifier from "./GrantVerifier.ts";
import * as PendingActions from "./PendingActions.ts";

const handlers = Layer.succeed(ActionHandlers.KinActionHandlers, ActionHandlers.make([]));

/**
 * The executor and its worker, with nothing in the output: context lookups go by key string, so
 * anything here would reach every service holding `kin.services`. Built on top of the layer that
 * supplies `KinPendingActions`, so it takes the very approvals that instance publishes.
 */
export const executorLayer = Layer.empty.pipe(
  Layer.provide(
    ActionExecutor.layer.pipe(
      Layer.provide(Layer.merge(handlers, PendingActions.ledgerLayer)),
      Layer.provide(GrantPorts.orgRolesLayer),
      Layer.provide(Audit.layer),
      Layer.provide(KinPersistence.layer),
    ),
  ),
);

/** Push routing and level control read pending actions, so they stay in the output. */
export const layer = GrantVerifier.layer.pipe(
  Layer.provideMerge(ApproverKeys.layer),
  Layer.provideMerge(PendingActions.layer),
  Layer.provide(
    Layer.mergeAll(
      AttestationTrust.layer.pipe(Layer.provide(FetchHttpClient.layer)),
      GrantPorts.orgRolesLayer,
      GrantPorts.liveTargetsUnconfiguredLayer,
      GrantPorts.auditLayer,
    ),
  ),
  Layer.provide(Audit.layer),
  Layer.provide(KinPersistence.layer),
);
