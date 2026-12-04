import {
  LIVE_AGENTS_GIVE_UP_MS,
  makeLiveAgentsConnection,
} from "@t3tools/client-runtime/live-agents";
import { createSpacetimeLinkCodeCommand } from "@t3tools/client-runtime/state/link-code";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import type { SpacetimeReactApi } from "@t3tools/spacetime-relay/react";
import * as SecureStore from "expo-secure-store";
import { createContext, useContext, useEffect, useState } from "react";
import * as SpacetimeReact from "spacetimedb/react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { resolveCloudPublicConfig } from "./publicConfig";

// The hooks come from this app's SDK copy so they share its React. The bindings
// compile against @t3tools/spacetime-relay's copy of the same SDK build, so only the
// type identities differ.
export const { SpacetimeDBProvider, useReducer, useSpacetimeDB, useTable } =
  SpacetimeReact as unknown as SpacetimeReactApi;

// This device's Spacetime identity while signed out of T3 Connect.
const TOKEN_KEY = "t3code.live-agents.spacetime-token";

const config = resolveCloudPublicConfig().spacetime;
let connect: ReturnType<typeof makeLiveAgentsConnection> | undefined;

/** False unless T3CODE_SPACETIME_URL is configured. */
export const liveAgentsConfigured = config.url !== null;

/** Builds the Live agents connection; null unless T3CODE_SPACETIME_URL is configured. */
export function connectLiveAgents() {
  if (config.url === null) return null;
  connect ??= makeLiveAgentsConnection({
    url: config.url,
    database: config.database,
    readSession: () => appAtomRegistry.get(managedRelaySessionAtom),
    readToken: (key) => {
      try {
        return SecureStore.getItem(`${TOKEN_KEY}.${key}`) ?? undefined;
      } catch {
        return undefined;
      }
    },
    writeToken: (key, token) => {
      void SecureStore.setItemAsync(`${TOKEN_KEY}.${key}`, token).catch(() => {
        // Without storage the next launch gets a new identity and must relink.
      });
    },
  });
  // Hermes has no DecompressionStream, which the SDK needs for gzip frames.
  return connect().then((builder) => builder.withCompression("none"));
}

type LiveAgentsConnection = Awaited<NonNullable<ReturnType<typeof connectLiveAgents>>>;

/** The Live agents connection, once its first token is read; retried until it is. */
export function useLiveAgentsConnection() {
  const [connection, setConnection] = useState<LiveAgentsConnection | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the Spacetime connection, retrying on a timer until its token reads
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let live = true;
    const attempt = () =>
      connectLiveAgents()?.then(
        (built) => live && setConnection(built),
        () => {
          if (live) timer = setTimeout(attempt, LIVE_AGENTS_GIVE_UP_MS);
        },
      );
    // A task later: after a reconnect remounts this, the SDK closes the old
    // provider's connection a task later, and a provider mounted sooner would
    // reuse it. Drop once clockworklabs/SpacetimeDB#6011's `reconnect(builder)` ships.
    timer = setTimeout(attempt, 0);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, []);
  return connection;
}

/** Remounts the connection's provider, for the panels inside it. */
export const LiveAgentsReconnectContext = createContext<() => void>(() => {});

/** Rebuilds the open connection as the current identity, after signing in or out or a stall. */
export function useReconnectLiveAgents() {
  return useContext(LiveAgentsReconnectContext);
}

/** Asks an environment for a one-time code this device redeems to link it. */
export const createSpacetimeLinkCode = createSpacetimeLinkCodeCommand(connectionAtomRuntime);

/**
 * Whether a panel inside `SpacetimeDBProvider` gave up waiting for its rows,
 * since a handshake that stalls never fails, and a retry that reconnects.
 */
export function useLiveAgentsGiveUp(ready: boolean) {
  const reconnect = useReconnectLiveAgents();
  const [stalled, setStalled] = useState(false);
  // Rows arriving end a give-up, so a later drop waits again.
  if (ready && stalled) setStalled(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the give-up timer for a handshake that never settles
  useEffect(() => {
    if (ready || stalled) return;
    const timer = setTimeout(() => setStalled(true), LIVE_AGENTS_GIVE_UP_MS);
    return () => clearTimeout(timer);
  }, [ready, stalled]);
  return {
    stalled,
    retry: () => {
      setStalled(false);
      reconnect();
    },
  };
}
