import { EnvironmentHttpApi, EnvironmentHttpBadRequestError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

// T3 Connect is removed. The contracts still declare its routes, so each one refuses.
// Delete this file with the `connect` group in `packages/contracts`.
const removed = () =>
  Effect.fail(new EnvironmentHttpBadRequestError({ message: "T3 Connect is not available." }));

export const layer = HttpApiBuilder.group(EnvironmentHttpApi, "connect", (handlers) =>
  handlers
    .handle("linkProof", removed)
    .handle("relayConfig", removed)
    .handle("linkState", removed)
    .handle("checkReachability", removed)
    .handle("unlink", removed)
    .handle("preferences", removed)
    .handle("liveActivityPreference", removed)
    .handle("health", removed)
    .handle("t3MintCredential", removed),
);
