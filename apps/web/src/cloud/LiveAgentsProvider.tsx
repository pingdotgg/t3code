import { useState, type ReactNode } from "react";
import { SpacetimeDBProvider } from "spacetimedb/react";

import { LiveAgentsReconnectContext, useLiveAgentsConnection } from "./liveAgents";

type Props = { readonly children: ReactNode; readonly fallback: ReactNode };

/**
 * Opens the Live agents connection for `children` once its first token is read.
 * A reconnect remounts it, which rebuilds it as the current identity.
 */
export function LiveAgentsProvider({ children, fallback }: Props) {
  const [generation, setGeneration] = useState(0);
  const reconnect = () => setGeneration((current) => current + 1);
  return (
    <LiveAgentsReconnectContext value={reconnect}>
      <LiveAgentsConnection key={generation} fallback={fallback}>
        {children}
      </LiveAgentsConnection>
    </LiveAgentsReconnectContext>
  );
}

function LiveAgentsConnection({ children, fallback }: Props) {
  const connection = useLiveAgentsConnection();
  return connection ? (
    <SpacetimeDBProvider connectionBuilder={connection}>{children}</SpacetimeDBProvider>
  ) : (
    fallback
  );
}
