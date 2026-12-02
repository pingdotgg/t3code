import { ProviderSetupError, type ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { withSecretFileLock } from "../auth/secretFileLock.ts";

/** Keep rotating tokens and their active profile atomic across servers sharing a secret store. */
export const withChatGptSessionLock = <A, E, R>(
  directory: string | undefined,
  key: string,
  instanceId: ProviderInstanceId,
  task: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | ProviderSetupError, R> =>
  withSecretFileLock(
    directory,
    key,
    (cause) =>
      new ProviderSetupError({
        instanceId,
        operation: "credential-lock",
        detail: "Could not lock the ChatGPT connection for an update. Try again.",
        cause,
      }),
    task,
  );
