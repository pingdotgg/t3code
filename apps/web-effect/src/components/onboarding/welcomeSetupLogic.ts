import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import {
  type ProviderAuthInteraction,
  type ProviderAuthState,
  type ProviderInstallState,
} from "@t3tools/contracts/providerSetup";

import { welcomeAgentState } from "./welcomeLogic.ts";
import { isProviderCheckPending } from "@t3tools/client-runtime/state/provider-instance-display";

const INSTALL_RUNNING = new Set<ProviderInstallState["phase"]>([
  "downloading",
  "extracting",
  "verifying",
]);
const AUTH_RUNNING = new Set<ProviderAuthState["phase"]>(["starting", "waiting", "verifying"]);
const REPORTS_SIGNED_OUT = new Set<string>(["claudeAgent", "codex"]);

export const isInstallRunning = (state: ProviderInstallState | null | undefined) =>
  state != null && INSTALL_RUNNING.has(state.phase);
export const isAuthRunning = (state: ProviderAuthState | null | undefined) =>
  state != null && AUTH_RUNNING.has(state.phase);

/**
 * apps/web's welcomeSetupStep: the next thing Set up does for an agent. Install and sign-in run in
 * the app when the agent reports it can, and fall back to a terminal on servers that cannot.
 * `wait` means the status is still being checked; `done` leaves anything that remains to Settings.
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
  codexMode: string | undefined,
  setupModeLocked: boolean,
): WelcomeSetupStep {
  const state = welcomeAgentState(provider);
  if (state === "disabled") return "turnOn";
  if (state === "checking") return "wait";
  // A ChatGPT account instance that is not signed in moves to the CLI unless policy holds its mode.
  const managed =
    state !== "ready" &&
    isProviderAvailable(provider) &&
    provider.auth.status !== "authenticated" &&
    codexMode === "managed";
  if (managed && !setupModeLocked) return "turnOn";
  if (provider.installed && provider.compatibilityAdvisory?.status === "broken") return "done";
  if (state === "install") {
    // An older server sends no `setup`; one that cannot install this instance leaves it to Settings.
    if (provider.setup === undefined) return "terminalInstall";
    return provider.setup.canInstall ? "install" : "done";
  }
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

/** The install a row shows: the one this page's latest start began. */
export const ownInstallState = (
  started: ProviderInstallState,
  current: ProviderInstallState | null | undefined,
) => (current?.operationId === started.operationId ? current : started);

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

/** apps/web's AgentSetupStep: one numbered step in an open agent's setup list. */
export type AgentSetupStep =
  | { readonly kind: "install" }
  | { readonly kind: "terminalInstall" }
  | { readonly kind: "terminalSignIn" }
  | {
      readonly kind: "signIn";
      readonly status: "idle" | "starting" | "verifying" | "failed" | "stopped";
      readonly message: string | null;
    }
  | { readonly kind: "openPage"; readonly url: string; readonly host: string | null }
  | {
      readonly kind: "pasteCode";
      readonly host: string | null;
      // Claude's page gives a code for the `complete` RPC; Antigravity's form takes it as a response.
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

/** An open agent's numbered steps and the current one's index (`steps.length` once all are done). */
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
  const signIn: ReadonlyArray<AgentSetupStep> =
    phase === "terminalSignIn" || (installing && !input.canAuthenticate)
      ? [{ kind: "terminalSignIn" }]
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
      const open: AgentSetupStep = { kind: "openPage", url: interaction.url, host };
      return interaction.acceptsCallback === true
        ? [open, { kind: "pasteCode", host, via: { type: "complete" } }]
        : [open];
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

/** The agent open on the page: the first one queued that still needs work. */
export const openSetupAgent = <Id>(queue: ReadonlyArray<Id>, needsWork: (id: Id) => boolean) =>
  queue.find(needsWork) ?? null;

/**
 * apps/web's welcomeSetupFor, for the chat banner: what Welcome can do for a provider the server
 * can set up. Null for every other state, which keeps its usual banner.
 */
export function welcomeSetupFor(status: ServerProvider): "install" | "signIn" | null {
  if (isProviderCheckPending(status)) return null;
  if (!status.installed) return status.setup?.canInstall === true ? "install" : null;
  return status.auth.status === "unauthenticated" && status.setup?.canAuthenticate === true
    ? "signIn"
    : null;
}
