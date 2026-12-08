import type { ThreadExportFormat, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";

import type { RemoteEnvironmentAuthorization } from "../authorization/service.ts";
import type { PreparedConnection } from "../connection/model.ts";
import type { ManagedRelayDpopSigner } from "../relay/managedRelay.ts";
import {
  executeAuthenticatedEnvironmentHttpRequest,
  withOrchestrationProtocolHeader,
} from "./environmentHttpAuth.ts";

export const fetchEnvironmentThreadExport = Effect.fn(
  "clientRuntime.state.fetchEnvironmentThreadExport",
)(function* (input: {
  readonly prepared: PreparedConnection;
  readonly threadId: ThreadId;
  readonly format: ThreadExportFormat;
  readonly includeTools?: boolean;
  readonly signer: Option.Option<ManagedRelayDpopSigner["Service"]>;
  readonly remoteAuthorization?: Option.Option<RemoteEnvironmentAuthorization["Service"]>;
}) {
  const query = {
    format: input.format,
    ...(input.includeTools === true ? { includeTools: "1" as const } : {}),
  };
  return yield* executeAuthenticatedEnvironmentHttpRequest({
    ...input,
    group: "orchestration",
    method: "GET",
    url: (urls) => urls.threadExport({ params: { threadId: input.threadId }, query }),
    timeoutMs: 60_000,
    request: ({ client, headers }) =>
      client.threadExport({
        params: { threadId: input.threadId },
        query,
        headers: withOrchestrationProtocolHeader(headers),
      }),
  });
});
