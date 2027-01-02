import {
  makeThreadRequestOutboxStore,
  ThreadRequestOutboxStorageError,
} from "@t3tools/client-runtime/platform";
import * as Effect from "effect/Effect";

import { clearWhenEnvironmentRemoved } from "../connection/environmentOwnedData.ts";
import { documentOutbox } from "./documentOutbox.ts";

/** apps/mobile's mobileThreadRequestOutboxStore. */
export const nitroThreadRequestOutboxStore = makeThreadRequestOutboxStore(
  documentOutbox(
    "thread-request-outbox.json",
    (cause) => new ThreadRequestOutboxStorageError({ cause }),
  ),
);

clearWhenEnvironmentRemoved((environmentId) =>
  Effect.runPromise(nitroThreadRequestOutboxStore.clearEnvironment(environmentId)),
);
