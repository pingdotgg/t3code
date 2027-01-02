import {
  makeThreadTriageOutboxStore,
  ThreadTriageOutboxStorageError,
} from "@t3tools/client-runtime/platform";
import * as Effect from "effect/Effect";

import { clearWhenEnvironmentRemoved } from "../connection/environmentOwnedData.ts";
import { documentOutbox } from "./documentOutbox.ts";

/** apps/mobile's mobileThreadTriageOutboxStore. */
export const nitroThreadTriageOutboxStore = makeThreadTriageOutboxStore(
  documentOutbox(
    "thread-triage-outbox.json",
    (cause) => new ThreadTriageOutboxStorageError({ cause }),
  ),
);

clearWhenEnvironmentRemoved((environmentId) =>
  Effect.runPromise(nitroThreadTriageOutboxStore.clearEnvironment(environmentId)),
);
