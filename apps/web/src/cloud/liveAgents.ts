import {
  LIVE_AGENTS_GIVE_UP_MS,
  makeLiveAgentsConnection,
} from "@t3tools/client-runtime/live-agents";
import { createSpacetimeLinkCodeCommand } from "@t3tools/client-runtime/state/link-code";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { createContext, useContext, useEffect, useState } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { resolveCloudPublicConfig } from "./publicConfig";

// This browser's Spacetime identity while signed out of T3 Connect.
const TOKEN_KEY = "t3code.spacetime-token";

function readToken(key: string) {
  try {
    return localStorage.getItem(`${TOKEN_KEY}.${key}`) ?? undefined;
  } catch {
    return undefined;
  }
}

function writeToken(key: string, token: string) {
  try {
    localStorage.setItem(`${TOKEN_KEY}.${key}`, token);
  } catch {
    // Without storage the next visit gets a new identity and must relink.
  }
}

const { url, database } = resolveCloudPublicConfig().spacetime;

/** Builds the Live agents connection; null unless T3CODE_SPACETIME_URL is configured. */
export const connectLiveAgents = url
  ? makeLiveAgentsConnection({
      url,
      database,
      readSession: () => appAtomRegistry.get(managedRelaySessionAtom),
      readToken,
      writeToken,
    })
  : null;

type LiveAgentsConnection = Awaited<ReturnType<NonNullable<typeof connectLiveAgents>>>;

/** The Live agents connection, once its first token is read; retried until it is. */
export function useLiveAgentsConnection() {
  const [connection, setConnection] = useState<LiveAgentsConnection | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the Spacetime connection, retrying on a timer until its token reads
  useEffect(() => {
    if (!connectLiveAgents) return;
    const connect = connectLiveAgents;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let live = true;
    const attempt = () =>
      connect().then(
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
function useReconnectLiveAgents() {
  return useContext(LiveAgentsReconnectContext);
}

/** Asks an environment for a one-time code this browser redeems to link it. */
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
