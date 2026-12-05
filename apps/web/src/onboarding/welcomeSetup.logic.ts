import {
  isProviderAvailable,
  type ProviderAuthState,
  type ProviderInstallState,
  type ProviderInstanceConfig,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";

import { readCodexSetupMode } from "../components/settings/CodexSetupSection.logic";
import { isBrokenVersion, turnedOnInstance, welcomeAgentState } from "./welcomePage.logic";

type ComputerSettings = Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">;

const INSTALL_RUNNING = new Set<ProviderInstallState["phase"]>([
  "downloading",
  "extracting",
  "verifying",
]);
const AUTH_RUNNING = new Set<ProviderAuthState["phase"]>(["starting", "waiting", "verifying"]);

const isInstallRunning = (state: ProviderInstallState | null | undefined) =>
  state != null && INSTALL_RUNNING.has(state.phase);
export const isAuthRunning = (state: ProviderAuthState | null | undefined) =>
  state != null && AUTH_RUNNING.has(state.phase);

/** What a first-class agent's row on the Welcome page shows. */
export type WelcomeSetupRow =
  | { readonly kind: "checking" }
  | { readonly kind: "off" }
  | { readonly kind: "notInstalled" }
  | {
      readonly kind: "installing";
      readonly downloadedBytes: number;
      readonly totalBytes: number | null;
    }
  | { readonly kind: "signIn" }
  | { readonly kind: "waitingForSignIn" }
  | { readonly kind: "ready"; readonly label: string | null }
  | { readonly kind: "broken"; readonly message: string | null }
  | { readonly kind: "attention"; readonly message: string | null }
  | {
      readonly kind: "failed";
      readonly step: "install" | "signIn";
      readonly message: string | null;
    };

/**
 * A row's state from the agent's status and its live install and sign-in. A running install or
 * sign-in wins over the status, which only catches up once the step ends.
 */
export function welcomeSetupRow(input: {
  readonly provider: ServerProvider;
  readonly settings: ComputerSettings | null | undefined;
  readonly install: ProviderInstallState | null;
  readonly auth: ProviderAuthState | null;
}): WelcomeSetupRow {
  const { provider, install, auth } = input;
  if (install !== null && isInstallRunning(install)) {
    return {
      kind: "installing",
      downloadedBytes: install.downloadedBytes,
      totalBytes: install.totalBytes,
    };
  }
  if (isAuthRunning(auth)) return { kind: "waitingForSignIn" };
  const state = welcomeAgentState(provider, input.settings);
  if (isBrokenVersion(provider)) {
    return { kind: "broken", message: provider.compatibilityAdvisory?.message ?? null };
  }
  switch (state) {
    case "ready":
      return { kind: "ready", label: provider.auth.label ?? null };
    case "disabled":
      return { kind: "off" };
    case "checking":
      return { kind: "checking" };
    case "install":
      return install?.phase === "failed"
        ? { kind: "failed", step: "install", message: install.message }
        : { kind: "notInstalled" };
    case "signIn":
      return auth?.phase === "failed"
        ? { kind: "failed", step: "signIn", message: auth.message }
        : { kind: "signIn" };
    case "attention":
      return {
        kind: "attention",
        message: provider.unavailableReason ?? provider.message ?? null,
      };
  }
}

/**
 * The next thing Set up does for an agent. Install and sign-in run in the app when the agent
 * reports it can, and fall back to a terminal on servers that cannot. `wait` means the agent's
 * status is still being checked.
 */
export type WelcomeSetupStep =
  | "wait"
  | "turnOn"
  | "install"
  | "terminalInstall"
  | "signIn"
  | "terminalSignIn"
  | "done";

export function welcomeSetupStep(
  provider: ServerProvider,
  settings: ComputerSettings | null | undefined,
  setupModeLocked: boolean,
): WelcomeSetupStep {
  const state = welcomeAgentState(provider, settings);
  if (state === "disabled" || leavesManagedMode(provider, settings, setupModeLocked)) {
    return "turnOn";
  }
  if (state === "checking") return "wait";
  if (isBrokenVersion(provider)) return "done";
  if (state === "install") return provider.setup?.canInstall ? "install" : "terminalInstall";
  // An installed agent whose check failed can still be fixed by signing in.
  const needsSignIn =
    state === "signIn" ||
    (state === "attention" &&
      isProviderAvailable(provider) &&
      provider.auth.status !== "authenticated");
  if (needsSignIn) return provider.setup?.canAuthenticate ? "signIn" : "terminalSignIn";
  return "done";
}

/** A Codex instance set to sign in with a ChatGPT account and not ready moves to the CLI. */
function leavesManagedMode(
  provider: ServerProvider,
  settings: ComputerSettings | null | undefined,
  setupModeLocked: boolean,
) {
  if (setupModeLocked) return false;
  const config = settings?.providerInstances[provider.instanceId]?.config;
  return (
    readCodexSetupMode(config) === "managed" && welcomeAgentState(provider, settings) !== "ready"
  );
}

/** The instance Set up saves: turned on, and out of ChatGPT account mode unless policy holds it. */
export function setUpInstance(
  instance: ProviderInstanceConfig,
  setupModeLocked: boolean,
): ProviderInstanceConfig {
  const on = turnedOnInstance(instance);
  if (setupModeLocked || readCodexSetupMode(on.config) !== "managed") return on;
  const config = typeof on.config === "object" && on.config !== null ? on.config : {};
  return { ...on, config: { ...config, setupMode: "existing" } };
}

/**
 * Runs Set up for agents. Turning on and installing start for every agent at once. Sign-ins run
 * one at a time, in the order they were asked for, because each one opens a browser tab. One
 * queue serves every Set up on the page, so a row's Set up waits behind Set up all.
 */
export function createWelcomeSetupQueue() {
  let signIns: Promise<unknown> = Promise.resolve();
  return {
    run<Id>(
      ids: ReadonlyArray<Id>,
      steps: {
        // Resolves true when the agent is installed and needs a sign-in next.
        readonly prepare: (id: Id) => Promise<boolean>;
        readonly signIn: (id: Id) => Promise<unknown>;
      },
    ) {
      const prepared = ids.map((id) => steps.prepare(id).catch(() => false));
      // One promise per agent, settled once that agent's own setup is over.
      return ids.map((id, index) => {
        const done = signIns.then(async () => {
          if (await prepared[index]) await steps.signIn(id).catch(() => undefined);
        });
        signIns = done;
        return done;
      });
    },
  };
}

/**
 * Whether the install that `started` describes ended with the agent installed; `undefined` while
 * it runs. The subscription can still hold the previous operation when start returns, so only a
 * state with the same operation id settles a running install.
 */
export function installOutcome(
  started: ProviderInstallState,
  current: ProviderInstallState | null,
): boolean | undefined {
  const state = isInstallRunning(started)
    ? current?.operationId === started.operationId
      ? current
      : null
    : started;
  if (state === null || isInstallRunning(state)) return undefined;
  return state.phase === "succeeded" || state.phase === "idle";
}

/** The host a sign-in page lives on, such as `claude.ai`, which the row names. */
export function signInHost(url: string | null | undefined) {
  if (!url) return null;
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

/**
 * The page to open for the user once a sign-in starts: a browser link the flow waits on, `null`
 * when there is none to open (a code to type, a form, or a link that asks for consent first),
 * and `undefined` while the flow is still starting.
 */
export function signInPageToOpen(
  state: ProviderAuthState | null,
  flowId: string | null,
): string | null | undefined {
  if (state === null || flowId === null || state.flowId !== flowId) return undefined;
  if (!isAuthRunning(state)) return null;
  const interaction = state.interaction;
  if (interaction?.type === "browser") return interaction.requiresConsent ? null : interaction.url;
  if (interaction?.type === "deviceCode" || interaction?.type === "terminal") return null;
  // A form can come with a page to read its code from, as Antigravity's does.
  if (state.phase === "waiting" && state.authorizationUrl) return state.authorizationUrl;
  return interaction != null || state.phase === "waiting" ? null : undefined;
}
