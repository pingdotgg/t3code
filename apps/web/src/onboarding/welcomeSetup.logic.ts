import {
  isProviderAvailable,
  type ProviderAuthInteraction,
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

export const isInstallRunning = (state: ProviderInstallState | null | undefined) =>
  state != null && INSTALL_RUNNING.has(state.phase);
export const isAuthRunning = (state: ProviderAuthState | null | undefined) =>
  state != null && AUTH_RUNNING.has(state.phase);

/**
 * The next thing Set up does for an agent. Install and sign-in run in the app when the agent
 * reports it can, and fall back to a terminal on servers that cannot. `wait` means the agent's
 * status is still being checked; `done` means Welcome has nothing left to do, and Settings
 * handles anything that remains.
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
  if (state === "install") {
    // An older server sends no `setup`. One that cannot install this instance, such as one with a
    // custom binary path, leaves it to Settings: the terminal would install the default CLI.
    if (provider.setup === undefined) return "terminalInstall";
    return provider.setup.canInstall ? "install" : "done";
  }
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
function signInHost(url: string | null | undefined) {
  if (!url) return null;
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

type CredentialFields = Extract<ProviderAuthInteraction, { type: "credentials" }>["fields"];

/**
 * One numbered step in an open agent's setup list. Install always comes first; the sign-in steps
 * follow the interaction the server sends once the sign-in starts.
 */
export type AgentSetupStep =
  | { readonly kind: "install" }
  // An older server that cannot install for the user: the step opens a terminal.
  | { readonly kind: "terminalInstall" }
  | { readonly kind: "terminalSignIn" }
  // A sign-in that has not started, is starting, is being checked, failed, or was cancelled.
  | {
      readonly kind: "signIn";
      readonly status: "idle" | "starting" | "verifying" | "failed" | "stopped";
      readonly message: string | null;
    }
  // A vendor page the user opens; `awaitsCode` when the next step pastes a code from it.
  | {
      readonly kind: "openPage";
      readonly url: string;
      readonly host: string | null;
      readonly awaitsCode: boolean;
    }
  | {
      readonly kind: "pasteCode";
      readonly host: string | null;
      // Claude's page gives a code for the auth `complete` RPC; Antigravity's form takes it as a response.
      readonly via:
        | { readonly type: "complete" }
        | {
            readonly type: "respond";
            readonly interactionId: string;
            readonly fields: CredentialFields;
          };
    }
  | { readonly kind: "copyCode"; readonly code: string }
  | { readonly kind: "enterCode"; readonly url: string; readonly host: string | null }
  | {
      readonly kind: "credentials";
      readonly interactionId: string;
      readonly fields: CredentialFields;
    };

/** What the user did on this sign-in that the server cannot see. */
export interface AgentSetupMarks {
  readonly opened: boolean;
  readonly copied: boolean;
}

export const NO_SETUP_MARKS: AgentSetupMarks = { opened: false, copied: false };

/**
 * An open agent's numbered steps and the index of the current one (`steps.length` once all are
 * done). `phase` is `welcomeSetupStep` for the agent; `auth` is its live sign-in.
 */
export function agentSetupSteps(input: {
  readonly phase: WelcomeSetupStep;
  readonly auth: ProviderAuthState | null;
  readonly marks: AgentSetupMarks;
  readonly canAuthenticate: boolean;
}): { readonly steps: ReadonlyArray<AgentSetupStep>; readonly current: number } {
  const { phase, auth, marks } = input;
  const installing =
    phase === "wait" || phase === "turnOn" || phase === "install" || phase === "terminalInstall";
  const install: AgentSetupStep = {
    kind: phase === "terminalInstall" ? "terminalInstall" : "install",
  };
  const signIn =
    phase === "terminalSignIn" || (installing && !input.canAuthenticate)
      ? [{ kind: "terminalSignIn" } as const]
      : signInSteps(auth);
  const steps = [install, ...signIn];
  if (phase === "done") return { steps, current: steps.length };
  if (installing) return { steps, current: 0 };
  const [first, second] = signIn;
  const advanced =
    second !== undefined &&
    ((first?.kind === "openPage" && marks.opened) || (first?.kind === "copyCode" && marks.copied));
  return { steps, current: advanced ? 2 : 1 };
}

function signInSteps(auth: ProviderAuthState | null): ReadonlyArray<AgentSetupStep> {
  if (auth === null || !isAuthRunning(auth)) {
    return [
      auth?.phase === "failed"
        ? { kind: "signIn", status: "failed", message: auth.message }
        : {
            kind: "signIn",
            status: auth?.phase === "cancelled" ? "stopped" : "idle",
            message: null,
          },
    ];
  }
  const interaction = auth.interaction;
  switch (interaction?.type) {
    case "browser": {
      const host = signInHost(interaction.url);
      const awaitsCode = interaction.acceptsCallback === true;
      const open = { kind: "openPage", url: interaction.url, host, awaitsCode } as const;
      return awaitsCode ? [open, { kind: "pasteCode", host, via: { type: "complete" } }] : [open];
    }
    case "deviceCode":
      return [
        { kind: "copyCode", code: interaction.userCode },
        { kind: "enterCode", url: interaction.url, host: signInHost(interaction.url) },
      ];
    case "credentials": {
      if (auth.authorizationUrl === null) {
        return [{ kind: "credentials", interactionId: interaction.id, fields: interaction.fields }];
      }
      const host = signInHost(auth.authorizationUrl);
      return [
        { kind: "openPage", url: auth.authorizationUrl, host, awaitsCode: true },
        {
          kind: "pasteCode",
          host,
          via: { type: "respond", interactionId: interaction.id, fields: interaction.fields },
        },
      ];
    }
    case "terminal":
      return [{ kind: "terminalSignIn" }];
    default:
      return [
        {
          kind: "signIn",
          status: auth.phase === "verifying" ? "verifying" : "starting",
          message: null,
        },
      ];
  }
}

/** Adds agents to the Set up queue in the order given, keeping the ones already there first. */
export const enqueueSetup = <Id>(queue: ReadonlyArray<Id>, ids: ReadonlyArray<Id>) => [
  ...queue,
  ...ids.filter((id) => !queue.includes(id)),
];

/**
 * The agent open on the page: the first one queued that still needs work. The queue holds the
 * agents Set up and Set up all asked for; a ready or cancelled one drops out, which opens the next.
 */
export const openSetupAgent = <Id>(queue: ReadonlyArray<Id>, needsWork: (id: Id) => boolean) =>
  queue.find(needsWork) ?? null;
