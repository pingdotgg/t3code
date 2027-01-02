import {
  makeThreadTriageOutboxStore,
  ThreadTriageOutboxStorageError,
} from "@t3tools/client-runtime/platform";

import { localStorageOutbox } from "./localStorageOutbox";

export const browserThreadTriageOutboxStore = makeThreadTriageOutboxStore(
  ...localStorageOutbox(
    "t3code:thread-triage-outbox",
    (cause) => new ThreadTriageOutboxStorageError({ cause }),
  ),
);
