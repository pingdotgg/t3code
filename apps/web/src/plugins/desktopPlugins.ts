import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import {
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";

import { readLocalApi } from "../localApi";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { pluginEnvironment } from "../rpc/plugins";
import { readEnvironment } from "../state/environments";
import { readEnvironmentScope } from "../state/session";

export async function canPopOutPluginThread(environmentId: EnvironmentId): Promise<boolean> {
  const bridge = window.desktopBridge;
  const environment = readEnvironment(environmentId);
  if (
    environment?.connection.phase !== "connected" ||
    environment.serverConfig?.environment.capabilities.plugins !== true ||
    !readEnvironmentScope(environmentId, AuthOrchestrationReadScope)
  )
    return false;
  if (bridge) {
    if (!bridge.getDesktopPluginTrust || !bridge.openPluginThreadWindow) return false;
    const trust = await bridge.getDesktopPluginTrust().catch(() => null);
    if (!trust?.threadPopout) return false;
  }
  const snapshot = await Effect.runPromise(
    AtomRegistry.getResult(
      appAtomRegistry,
      pluginEnvironment.subscribe({ environmentId, input: { view: "enabled" } }),
    ).pipe(
      Effect.orElseSucceed(() => undefined),
      Effect.scoped,
    ),
    { signal: AbortSignal.timeout(1500) },
  ).catch(() => undefined);
  return (
    snapshot?.installed.some(
      ({ enabled, manifest }) => enabled && manifest.contributes?.desktop?.threadPopout === true,
    ) ?? false
  );
}

export async function openPluginThreadWindow(ref: ScopedThreadRef): Promise<boolean> {
  if (window.desktopBridge) {
    return (await window.desktopBridge.openPluginThreadWindow?.(ref)) ?? false;
  }
  const api = readLocalApi();
  if (!api) return false;
  const url = new URL(window.location.origin);
  url.pathname = `/${encodeURIComponent(ref.environmentId)}/${encodeURIComponent(ref.threadId)}`;
  await api.shell.openExternal(url.href);
  return true;
}
