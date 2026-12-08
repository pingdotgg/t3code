import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import { msg } from "gt-react-native";

import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  savedConnectionsByIdAtom,
  useSavedRemoteConnections,
} from "../../state/use-remote-environment-registry";
import {
  getTermuxBridgeStatus,
  requestTermuxRunCommandPermission,
  runTermuxCommand,
  type TermuxBridgeStatus,
} from "./nativeTermuxBridge";
import {
  buildTermuxBridgeLaunchCommand,
  DEFAULT_TERMUX_BRIDGE_PORT,
  DEFAULT_TERMUX_T3_SERVER_PORT,
  TERMUX_HOME,
} from "./termuxPtyBridgeScript";
import {
  ensureAndPairLocalTermuxServer,
  getTermuxAutoManageServerSnapshot,
  hasSavedLocalhostConnection,
  setTermuxAutoManageServer,
  stopManagedLocalTermuxServer,
  subscribeTermuxAutoManageServer,
} from "./termuxLocalServer";
import {
  appendLocalTermuxOutput,
  buildTermuxBridgeShutdownUrl,
  buildTermuxBridgeWsUrl,
  clearLocalTermuxOutput,
  createLocalTermuxBufferState,
  createTermuxBridgeToken,
  encodeTermuxInputMessage,
  encodeTermuxResizeMessage,
  parseTermuxServerMessage,
  probeTermuxBridgeHealth,
} from "./termuxShellProtocol";

export type LocalTermuxPhase = "idle" | "starting" | "connected" | "exited" | "error";

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const HEALTH_POLL_ATTEMPTS = 24;
const HEALTH_POLL_INTERVAL_MS = 250;

// Keep one bridge token per app process so reopening the screen reconnects to the live daemon.
let sharedSessionToken: string | null = null;

function getSessionToken(): string {
  if (sharedSessionToken === null) {
    sharedSessionToken = createTermuxBridgeToken();
  }
  return sharedSessionToken;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function useLocalTermuxSession(options?: {
  readonly port?: number;
  readonly workdir?: string;
}) {
  const port = options?.port ?? DEFAULT_TERMUX_BRIDGE_PORT;
  const workdir = options?.workdir ?? TERMUX_HOME;
  const { savedConnectionsById } = useSavedRemoteConnections();
  const isLocalhostConnected = hasSavedLocalhostConnection(savedConnectionsById, {
    port: DEFAULT_TERMUX_T3_SERVER_PORT,
  });
  const autoManageServer = useSyncExternalStore(
    subscribeTermuxAutoManageServer,
    getTermuxAutoManageServerSnapshot,
    getTermuxAutoManageServerSnapshot,
  );

  const [status, setStatus] = useState<TermuxBridgeStatus>(() => getTermuxBridgeStatus());
  const [phase, setPhase] = useState<LocalTermuxPhase>("idle");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [bridgePid, setBridgePid] = useState<number | null>(null);
  const [shellPid, setShellPid] = useState<number | null>(null);
  const [isConnectingLocalServer, setIsConnectingLocalServer] = useState(false);
  const [serverLaunchNotice, setServerLaunchNotice] = useState<string | null>(null);
  const [sessionGeneration, setSessionGeneration] = useState(1);
  const [terminal, setTerminal] = useState(() => createLocalTermuxBufferState());

  const socketRef = useRef<WebSocket | null>(null);
  const connectEpochRef = useRef(0);
  const gridRef = useRef({ cols: DEFAULT_COLS, rows: DEFAULT_ROWS });
  const mountedRef = useRef(true);

  const closeSocket = useCallback(() => {
    const existing = socketRef.current;
    socketRef.current = null;
    if (existing !== null) {
      existing.onopen = null;
      existing.onmessage = null;
      existing.onerror = null;
      existing.onclose = null;
      try {
        existing.close();
      } catch {
        // Ignore close errors from already-closed sockets.
      }
    }
  }, []);

  const refreshStatus = useCallback(() => {
    const next = getTermuxBridgeStatus();
    setStatus(next);
    return next;
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to Android AppState foreground transitions to refresh Termux installation and permission status
  useEffect(() => {
    mountedRef.current = true;
    const subscription = AppState.addEventListener("change", (nextState) => {
      if (nextState === "active") {
        setStatus(getTermuxBridgeStatus());
      }
    });
    return () => {
      mountedRef.current = false;
      connectEpochRef.current += 1;
      subscription.remove();
      closeSocket();
    };
  }, [closeSocket]);

  const startLocalT3Server = useCallback(async () => {
    const currentStatus = refreshStatus();
    if (!currentStatus.supported || !currentStatus.installed || !currentStatus.hasRunCommandPermission) {
      setServerLaunchNotice(
        m(msg("Termux and RUN_COMMAND permission are required before starting the local server.")),
      );
      return;
    }
    setIsConnectingLocalServer(true);
    setServerLaunchNotice(m(msg("Starting and pairing local T3 Code server on 127.0.0.1…")));
    try {
      const outcome = await ensureAndPairLocalTermuxServer({
        port: DEFAULT_TERMUX_T3_SERVER_PORT,
        workdir,
        startIfNotRunning: true,
        savedConnectionsById: appAtomRegistry.get(savedConnectionsByIdAtom),
      });
      if (!mountedRef.current) return;
      switch (outcome.status) {
        case "paired":
          setServerLaunchNotice(
            outcome.startedServer
              ? m(
                  msg("Started local T3 Code server in Termux and added {origin} automatically.", {
                    origin: outcome.origin,
                  }),
                )
              : m(
                  msg("Paired running local T3 Code server at {origin} automatically.", {
                    origin: outcome.origin,
                  }),
                ),
          );
          break;
        case "already_connected":
          setServerLaunchNotice(
            outcome.startedServer
              ? m(
                  msg("Started local T3 Code server in Termux and reconnected {origin}.", {
                    origin: outcome.origin,
                  }),
                )
              : m(
                  msg("Local T3 Code server ({origin}) is already running and connected.", {
                    origin: outcome.origin,
                  }),
                ),
          );
          break;
        case "failed":
          setServerLaunchNotice(outcome.error);
          break;
        case "unavailable":
          setServerLaunchNotice(
            m(msg("Termux and RUN_COMMAND permission are required before starting the local server.")),
          );
          break;
        case "not_running":
          setServerLaunchNotice(
            m(msg("Local T3 Code server is not running on {origin}.", { origin: outcome.origin })),
          );
          break;
      }
    } finally {
      if (mountedRef.current) {
        setIsConnectingLocalServer(false);
      }
    }
  }, [refreshStatus, workdir]);

  const requestPermission = useCallback(async () => {
    const result = await requestTermuxRunCommandPermission();
    const refreshed = getTermuxBridgeStatus();
    if (mountedRef.current) {
      setStatus(refreshed);
      if (!result.granted) {
        setErrorMessage(
          m(
            msg(
              "Permission com.termux.permission.RUN_COMMAND was not granted. You can enable it in Android app settings.",
            ),
          ),
        );
      } else {
        setErrorMessage(null);
        if (
          !hasSavedLocalhostConnection(appAtomRegistry.get(savedConnectionsByIdAtom), {
            port: DEFAULT_TERMUX_T3_SERVER_PORT,
          })
        ) {
          void startLocalT3Server();
        }
      }
    }
    return result;
  }, [startLocalT3Server]);

  const connect = useCallback(
    async (connectOptions?: { readonly forceRestartBridge?: boolean }) => {
      const epoch = ++connectEpochRef.current;
      closeSocket();

      const currentStatus = refreshStatus();
      if (!currentStatus.supported) {
        setPhase("error");
        setErrorMessage(
          m(
            msg(
              "The native Termux bridge module is only available in Android builds that include t3-termux-bridge.",
            ),
          ),
        );
        return;
      }
      if (!currentStatus.installed) {
        setPhase("error");
        setErrorMessage(m(msg("Termux (com.termux) is not installed on this device.")));
        return;
      }
      if (!currentStatus.hasRunCommandPermission) {
        setPhase("error");
        setErrorMessage(
          m(msg("Grant the Termux RUN_COMMAND permission first so T3 Code can start the bridge.")),
        );
        return;
      }

      setPhase("starting");
      setErrorMessage(null);
      setExitCode(null);
      setShellPid(null);
      setSessionGeneration((value) => value + 1);
      setTerminal(createLocalTermuxBufferState());

      const token = getSessionToken();

      if (connectOptions?.forceRestartBridge) {
        try {
          await fetch(buildTermuxBridgeShutdownUrl(port, token), { method: "POST" });
        } catch {
          // Bridge may not be running yet.
        }
        await delay(150);
      }

      let health = connectOptions?.forceRestartBridge
        ? null
        : await probeTermuxBridgeHealth(port, token);

      if (epoch !== connectEpochRef.current || !mountedRef.current) return;

      if (health === null) {
        try {
          await runTermuxCommand(
            buildTermuxBridgeLaunchCommand({
              port,
              token,
              workdir,
            }),
          );
        } catch (error) {
          if (epoch !== connectEpochRef.current || !mountedRef.current) return;
          setPhase("error");
          setErrorMessage(
            error instanceof Error
              ? error.message
              : m(msg("Failed to dispatch RUN_COMMAND to Termux.")),
          );
          return;
        }

        for (let attempt = 0; attempt < HEALTH_POLL_ATTEMPTS; attempt += 1) {
          if (epoch !== connectEpochRef.current || !mountedRef.current) return;
          health = await probeTermuxBridgeHealth(port, token);
          if (health !== null) break;
          await delay(HEALTH_POLL_INTERVAL_MS);
        }
      }

      if (epoch !== connectEpochRef.current || !mountedRef.current) return;

      if (health === null) {
        setPhase("error");
        setErrorMessage(
          m(
            msg(
              "Termux bridge did not respond on 127.0.0.1. Verify allow-external-apps = true in ~/.termux/termux.properties and that python3 is installed in Termux (pkg install python).",
            ),
          ),
        );
        return;
      }

      setBridgePid(health.pid);

      const wsUrl = buildTermuxBridgeWsUrl({
        port,
        token,
        cols: gridRef.current.cols,
        rows: gridRef.current.rows,
        cwd: workdir,
      });
      const socket = new WebSocket(wsUrl);
      socketRef.current = socket;

      socket.onopen = () => {
        if (epoch !== connectEpochRef.current || !mountedRef.current) return;
        setPhase("connected");
      };

      socket.onmessage = (event) => {
        if (epoch !== connectEpochRef.current || !mountedRef.current) return;
        const message = parseTermuxServerMessage(event.data);
        if (message === null) return;
        switch (message.type) {
          case "ready":
            setShellPid(message.pid);
            setPhase("connected");
            if (
              message.cols !== gridRef.current.cols ||
              message.rows !== gridRef.current.rows
            ) {
              try {
                socket.send(encodeTermuxResizeMessage(gridRef.current.cols, gridRef.current.rows));
              } catch {
                // Ignore transient send errors.
              }
            }
            break;
          case "output":
            setTerminal((prev) => appendLocalTermuxOutput(prev, message.data));
            break;
          case "exit":
            setExitCode(message.code);
            setPhase("exited");
            break;
          case "pong":
            break;
        }
      };

      socket.onerror = () => {
        if (epoch !== connectEpochRef.current || !mountedRef.current) return;
        setPhase((prev) => (prev === "exited" ? prev : "error"));
        setErrorMessage((prev) => prev ?? m(msg("Lost connection to the local Termux bridge.")));
      };

      socket.onclose = () => {
        if (epoch !== connectEpochRef.current || !mountedRef.current) return;
        if (socketRef.current === socket) {
          socketRef.current = null;
        }
        setPhase((prev) => (prev === "connected" ? "exited" : prev));
      };
    },
    [closeSocket, port, refreshStatus, workdir],
  );

  const disconnect = useCallback(() => {
    connectEpochRef.current += 1;
    closeSocket();
    setPhase("idle");
  }, [closeSocket]);

  const sendInput = useCallback((data: string) => {
    const socket = socketRef.current;
    if (socket === null || socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(encodeTermuxInputMessage(data));
    } catch {
      // Ignore closed socket writes.
    }
  }, []);

  const reportGridSize = useCallback((size: { readonly cols: number; readonly rows: number }) => {
    const cols = Math.max(10, Math.min(400, Math.round(size.cols)));
    const rows = Math.max(4, Math.min(200, Math.round(size.rows)));
    if (gridRef.current.cols === cols && gridRef.current.rows === rows) return;
    gridRef.current = { cols, rows };
    const socket = socketRef.current;
    if (socket === null || socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(encodeTermuxResizeMessage(cols, rows));
    } catch {
      // Ignore closed socket writes.
    }
  }, []);

  const clearTerminal = useCallback(() => {
    setTerminal((prev) => clearLocalTermuxOutput(prev));
  }, []);

  const stopLocalT3Server = useCallback(async () => {
    setIsConnectingLocalServer(true);
    try {
      const outcome = await stopManagedLocalTermuxServer({ workdir });
      if (!mountedRef.current) return;
      setServerLaunchNotice(
        outcome.ok
          ? m(msg("Stopped the managed local T3 Code server in Termux."))
          : (outcome.error ?? m(msg("Could not stop the local T3 Code server in Termux."))),
      );
    } finally {
      if (mountedRef.current) {
        setIsConnectingLocalServer(false);
      }
    }
  }, [workdir]);

  const toggleAutoManageServer = useCallback(
    async (enabled: boolean) => {
      await setTermuxAutoManageServer(enabled);
      if (enabled && mountedRef.current) {
        void startLocalT3Server();
      }
    },
    [startLocalT3Server],
  );

  return {
    port,
    status,
    phase,
    errorMessage,
    exitCode,
    bridgePid,
    shellPid,
    isLocalhostConnected,
    isConnectingLocalServer,
    autoManageServer,
    serverLaunchNotice,
    terminal,
    terminalKey: `local-termux:${port}:${sessionGeneration}`,
    refreshStatus,
    requestPermission,
    connect,
    disconnect,
    sendInput,
    reportGridSize,
    clearTerminal,
    startLocalT3Server,
    stopLocalT3Server,
    toggleAutoManageServer,
  };
}
