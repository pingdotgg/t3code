import {
  makeThreadRequestOutboxStore,
  ThreadRequestOutboxStorageError,
} from "@t3tools/client-runtime/platform";

import { documentOutbox } from "./document-outbox";

export const mobileThreadRequestOutboxStore = makeThreadRequestOutboxStore(
  documentOutbox(
    "thread-request-outbox.json",
    (cause) => new ThreadRequestOutboxStorageError({ cause }),
  ),
);
