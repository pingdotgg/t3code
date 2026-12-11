import { useSyncExternalStore } from "react";

type Permissions = { accessibility: boolean; inputMonitoring: boolean };

let permissions: Permissions | null = null;
let retry: (() => void) | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setGlobalDictationPermissions(value: Permissions | null) {
  if (
    permissions?.accessibility === value?.accessibility &&
    permissions?.inputMonitoring === value?.inputMonitoring
  )
    return;
  permissions = value;
  for (const listener of listeners) listener();
}

export function useGlobalDictationPermissions() {
  return useSyncExternalStore(subscribe, () => permissions);
}

export function retryGlobalDictationPermissions() {
  retry?.();
}

export function startGlobalDictationPermissionChecks(
  enable: () => Promise<void>,
  reportError: (error: unknown) => void,
) {
  let pending = false;
  function check() {
    if (pending) return;
    pending = true;
    void enable()
      .catch(reportError)
      .finally(() => {
        pending = false;
      });
  }
  function onFocus() {
    if (permissions && (!permissions.accessibility || !permissions.inputMonitoring)) check();
  }
  retry = check;
  window.addEventListener("focus", onFocus);
  check();
  return () => {
    window.removeEventListener("focus", onFocus);
    retry = null;
    setGlobalDictationPermissions(null);
  };
}
