import type { EnvironmentId, SwarmDetails, SwarmMessage } from "@t3tools/contracts";
import { useState } from "react";

import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";

const pageSize = 50;

export function useSwarmMessages(environmentId: EnvironmentId, details: SwarmDetails) {
  const {
    latestSeq,
    swarm: { swarmId },
  } = details;
  const [messages, setMessages] = useState<readonly SwarmMessage[]>([]);
  const [before, setBefore] = useState(() => Math.max(0, latestSeq - pageSize));
  const [loadOlder, setLoadOlder] = useState(false);
  const [more, setMore] = useState(false);
  const afterSeq = messages.at(-1)?.seq ?? before;
  const olderLimit = Math.min(pageSize, before);
  const newerLimit = Math.min(pageSize, latestSeq - afterSeq);
  const earlier = useEnvironmentQuery(
    loadOlder && olderLimit > 0
      ? serverEnvironment.swarmRead({
          environmentId,
          input: { swarmId, afterSeq: before - olderLimit, limit: olderLimit },
        })
      : null,
  );
  const later = useEnvironmentQuery(
    !more && newerLimit > 0
      ? serverEnvironment.swarmRead({
          environmentId,
          input: { swarmId, afterSeq, limit: newerLimit },
        })
      : null,
  );
  // The server exposes an exclusive forward cursor. Freeze the first boundary so new posts never evict history.
  if (earlier.data?.messages.length) {
    setMessages([...earlier.data.messages, ...messages]);
    setBefore(before - olderLimit);
    setLoadOlder(false);
  } else if (later.data?.messages.length) {
    setMessages([...messages, ...later.data.messages]);
    setMore(later.data.hasMore && later.data.nextSeq < latestSeq);
  }
  return {
    messages,
    earlier: before > 0 ? () => setLoadOlder(true) : null,
    later: more ? () => setMore(false) : null,
    loadingEarlier: loadOlder,
    loadingLater: later.isPending,
    failure: earlier.error ? earlier : later.error ? later : null,
  };
}

export type SwarmHistory = ReturnType<typeof useSwarmMessages>;
