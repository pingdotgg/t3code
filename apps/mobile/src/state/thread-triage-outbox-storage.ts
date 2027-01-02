import {
  makeThreadTriageOutboxStore,
  ThreadTriageOutboxStorageError,
} from "@t3tools/client-runtime/platform";

import { documentOutbox } from "./document-outbox";

export const mobileThreadTriageOutboxStore = makeThreadTriageOutboxStore(
  documentOutbox(
    "thread-triage-outbox.json",
    (cause) => new ThreadTriageOutboxStorageError({ cause }),
  ),
);
