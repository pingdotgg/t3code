import type {
  ProviderAuthInteraction,
  ProviderAuthState,
  ProviderInstallState,
} from "@t3tools/contracts/providerSetup";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";

import { isProviderInstallActive } from "./providerInstall.ts";
import { readCodexSetupMode } from "./providerInstanceSettings.ts";
import { isProviderSignInActive } from "./providerSignIn.ts";
import { isProviderCheckPending } from "./state/providerInstanceDisplay.ts";

type ComputerSettings = Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">;

const REPORTS_SIGNED_OUT = new Set<string>(["claudeAgent", "codex"]);
const ACP_REGISTRY_DRIVER = ProviderDriverKind.make("acpRegistry");

export function getOnboardingProviderState(provider: ServerProvider | undefined) {
  if (provider === undefined) return "checking";
  if (!provider.enabled || provider.status === "disabled") return "disabled";
  if (isProviderCheckPending(provider)) return "checking";
  if (!provider.installed) return "install";
  if (provider.auth.status === "unauthenticated") return "signIn";
  if (provider.status === "ready") return "ready";
  return "attention";
}

/**
 * An agent's state for new threads on this computer. The server also lists agents that only some
 * projects turn on, lists an agent it could not load as off, which Turn on cannot fix, and can pass
 * a CLI whose version it knows is broken.
 */
export function welcomeAgentState(
  provider: ServerProvider,
  settings: ComputerSettings | null | undefined,
) {
  if (!isProviderAvailable(provider)) return "attention";
  if (settings && !resolveProjectProviderInstanceEnabled(settings, null, provider.instanceId)) {
    return "disabled";
  }
  const state = getOnboardingProviderState(provider);
  if (state === "ready" && provider.compatibilityAdvisory?.status === "broken") return "attention";
  // An ACP agent that is not prepared reports the same fields as one still being checked.
  return state === "checking" && provider.driver === ACP_REGISTRY_DRIVER ? "attention" : state;
}

/** A CLI the server knows is too old or otherwise broken for T3 Code; Settings updates it. */
export function isBrokenVersion(provider: ServerProvider) {
  return provider.installed && provider.compatibilityAdvisory?.status === "broken";
}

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
  if (state === "disabled") return "turnOn";
  if (state === "checking") return "wait";
  // A ChatGPT account instance that is not ready and not signed in moves to the CLI unless something
  // holds its mode, such as a policy. A signed-in one whose check failed, or one that could not load, keeps its
  // mode for Settings to fix.
  const managed =
    state !== "ready" &&
    isProviderAvailable(provider) &&
    provider.auth.status !== "authenticated" &&
    readCodexSetupMode(settings?.providerInstances[provider.instanceId]?.config) === "managed";
  if (managed && !setupModeLocked) return "turnOn";
  if (isBrokenVersion(provider)) return "done";
  if (state === "install") {
    // An older server sends no `setup`. One that cannot install this instance, such as one with a
    // custom binary path, leaves it to Settings: the terminal would install the default CLI.
    if (provider.setup === undefined) return "terminalInstall";
    return provider.setup.canInstall ? "install" : "done";
  }
  // A delayed model list does not mean OpenCode needs a sign-in.
  if (provider.driver === "opencode") return "done";
  // Claude Code and Codex report a missing sign-in, so a failed check there may be an API key or
  // endpoint that works; it shows its message instead. Other agents, such as Antigravity, verify
  // credentials only on first use, so an unverified install still gets a sign-in.
  const needsSignIn =
    state === "signIn" ||
    (state === "attention" &&
      isProviderAvailable(provider) &&
      provider.auth.status !== "authenticated" &&
      !REPORTS_SIGNED_OUT.has(provider.driver));
  // Welcome never offers the ChatGPT account sign-in; Settings has it.
  if (needsSignIn && managed) return "done";
  if (needsSignIn) return provider.setup?.canAuthenticate ? "signIn" : "terminalSignIn";
  return "done";
}

/**
 * The install a row shows: the one this page's latest start began. Every instance of a driver
 * shares one install stream, and right after a start it can still hold the previous operation.
 */
export const ownInstallState = (
  started: ProviderInstallState,
  current: ProviderInstallState | null,
) => (current?.operationId === started.operationId ? current : started);

/** Whether the install that `started` describes ended with the agent installed; `undefined` while it runs. */
export function installOutcome(
  started: ProviderInstallState,
  current: ProviderInstallState | null,
): boolean | undefined {
  const state = ownInstallState(started, current);
  if (isProviderInstallActive(state)) return undefined;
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
  // A vendor page the user opens.
  | { readonly kind: "openPage"; readonly url: string; readonly host: string | null }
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
    }
  // No keychain on the computer: the user decides whether the login may go in a plain file.
  | { readonly kind: "plaintextStorage"; readonly interactionId: string };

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
  // OpenCode's free models need no account, so its setup ends once it is installed.
  readonly installOnly?: boolean;
}): { readonly steps: ReadonlyArray<AgentSetupStep>; readonly current: number } {
  const { phase, auth, marks } = input;
  const installing =
    phase === "wait" || phase === "turnOn" || phase === "install" || phase === "terminalInstall";
  const install: AgentSetupStep = {
    kind: phase === "terminalInstall" ? "terminalInstall" : "install",
  };
  if (input.installOnly && installing) {
    return { steps: [install], current: 0 };
  }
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
  if (auth === null || !isProviderSignInActive(auth)) {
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
      const open = { kind: "openPage", url: interaction.url, host } as const;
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
        { kind: "openPage", url: auth.authorizationUrl, host },
        {
          kind: "pasteCode",
          host,
          via: { type: "respond", interactionId: interaction.id, fields: interaction.fields },
        },
      ];
    }
    case "plaintextStorage":
      return [{ kind: "plaintextStorage", interactionId: interaction.id }];
    case "terminal":
      return [{ kind: "terminalSignIn" }];
    default:
      return [
        {
          kind: "signIn",
          status: auth.phase === "verifying" ? "verifying" : "starting",
          message: auth.message,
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
