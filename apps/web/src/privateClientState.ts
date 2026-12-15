import { msg, type Msg } from "gt-react";
import { useSyncExternalStore } from "react";

export const isPrivateClient =
  typeof window !== "undefined" && window.desktopBridge?.privateClient === true;
type Status = {
  phase: "loading" | "ready" | "saving" | "error";
  hydrated: boolean;
  dirty: boolean;
  unavailableServers: number;
  message: string | Msg;
};
let status: Status = {
  phase: isPrivateClient ? "loading" : "ready",
  hydrated: !isPrivateClient,
  dirty: false,
  unavailableServers: 0,
  message: msg("Connect to the server to load drafts."),
};
const listeners = new Set<() => void>();

export function setPrivateClientStatus(patch: Partial<Status>) {
  status = { ...status, ...patch };
  for (const listener of listeners) listener();
}

export function getPrivateClientStatus() {
  return status;
}

export function usePrivateClientStatus() {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, getPrivateClientStatus);
}

export function settledPrivateClientStatus(): Pick<Status, "phase" | "message"> {
  return status.unavailableServers === 0
    ? { phase: "ready", message: msg("Drafts saved on the server.") }
    : {
        phase: "error",
        message: msg(
          "Some servers could not load drafts. Their drafts stay in this window only. Retry to load them.",
        ),
      };
}
