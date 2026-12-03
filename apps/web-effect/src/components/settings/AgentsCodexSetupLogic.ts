import type { AgentsAuthState } from "../../domain/settings/AgentsModel.ts";
import type { AgentsInstallState } from "../../domain/settings/AgentsProvidersModel.ts";

// apps/web's CodexSetupSection.logic, over the Agents projections of auth and install state.

const RUNNING_INSTALL_PHASES = new Set(["downloading", "extracting", "verifying"]);

export const isInstallRunning = (state: AgentsInstallState | null | undefined) =>
  state != null && RUNNING_INSTALL_PHASES.has(state.phase);

/**
 * Whether the `started` install left a usable runtime; `undefined` until settled. The stream can
 * still carry the previous operation's state when start returns, so only a state with the same
 * operation id settles a running install.
 */
export function settleProviderInstall(
  started: AgentsInstallState,
  current: AgentsInstallState | null,
): boolean | undefined {
  const state = RUNNING_INSTALL_PHASES.has(started.phase)
    ? current?.operationId === started.operationId
      ? current
      : null
    : started;
  if (state === null || RUNNING_INSTALL_PHASES.has(state.phase)) return undefined;
  return state.phase !== "failed" && state.phase !== "cancelled" && state.installedVersion !== null;
}

/**
 * The authorization page for a sign-in flow: a URL once the flow waits on the browser, `null`
 * once it ends without one, `undefined` while it is still starting. A `flowId` limits this to
 * one flow, because auth state is shared per instance and another client can start its own.
 */
export function settleAuthorizationPage(
  state: AgentsAuthState | null,
  flowId: string | null,
): string | null | undefined {
  if (state === null || state.flowId === null) return undefined;
  if (flowId !== null && state.flowId !== flowId) return undefined;
  if (state.phase === "succeeded" || state.phase === "failed" || state.phase === "cancelled") {
    return null;
  }
  if (state.phase !== "waiting") return undefined;
  return state.url ?? undefined;
}

/** A saved ChatGPT profile the account picker lists. */
export const isSavedProfile = (methodId: string) => methodId.startsWith("chatgpt-profile:");

/** apps/web's ChatGptAccountPicker selection: the picked profile, else the first, else a new one. */
export function pickerSelection(
  methods: ReadonlyArray<{ readonly id: string }>,
  selection: string | null,
): string {
  const profiles = methods.filter((method) => isSavedProfile(method.id));
  return selection === "chatgpt-change-account"
    ? selection
    : (profiles.find((profile) => profile.id === selection)?.id ??
        profiles[0]?.id ??
        "chatgpt-change-account");
}
