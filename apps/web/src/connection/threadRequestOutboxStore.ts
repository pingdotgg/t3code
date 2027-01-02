import {
  makeThreadRequestOutboxStore,
  ThreadRequestOutboxStorageError,
} from "@t3tools/client-runtime/platform";

import { localStorageOutbox } from "./localStorageOutbox";

export const browserThreadRequestOutboxStore = makeThreadRequestOutboxStore(
  ...localStorageOutbox(
    "t3code:thread-request-outbox",
    (cause) => new ThreadRequestOutboxStorageError({ cause }),
  ),
);
