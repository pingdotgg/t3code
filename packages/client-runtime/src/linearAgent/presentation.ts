import {
  type LinearAgentOverallState,
  type LinearAgentSessionState,
  type LinearAgentStatus,
  type LinearAgentWizardStep,
  type ServerPublicAccess,
} from "@t3tools/contracts";
import { mFallback, msg, type M } from "gt-i18n";

import { publicAccessTunnelStatusText } from "../state/publicAccess.ts";

/** Search param the install callback returns the browser with, so the wizard reopens on Install. */
export const LINEAR_AGENT_RETURN_PARAM = "linearAgent";
export const LINEAR_AGENT_RETURN_INSTALLED = "installed";

export const LINEAR_AGENT_WIZARD_STEPS: ReadonlyArray<LinearAgentWizardStep> = [
  "public-url",
  "create-app",
  "install",
  "route",
  "test",
];

export function linearAgentStateLabel(
  status: Pick<LinearAgentStatus, "state" | "blockedBy">,
  resolve: M = mFallback,
): string {
  switch (status.state) {
    case "off":
      return resolve(msg("Off"));
    case "setup-needed":
      return resolve(msg("Set up needed"));
    case "ready":
      return resolve(msg("Ready"));
    case "needs-reconnect":
      return resolve(msg("Needs reconnect"));
    case "blocked":
      return status.blockedBy === null
        ? resolve(msg("Blocked by policy"))
        : resolve(msg`Blocked by ${{ organization: status.blockedBy }} policy`);
  }
}

/** Why the agent is blocked, worded from the policy limit; the chip already names the organization's block. */
export function linearAgentBlockedText(
  status: Pick<LinearAgentStatus, "blockedBy" | "blockedReasonCode">,
  resolve: M = mFallback,
): string {
  const organization = status.blockedBy;
  switch (status.blockedReasonCode) {
    case "linear-agent":
      return organization === null
        ? resolve(msg("An administrator's policy turns off the Linear agent."))
        : resolve(msg`${{ organization }}'s policy turns off the Linear agent.`);
    case "public-access":
      return organization === null
        ? resolve(
            msg("An administrator's policy turns off public access, which the Linear agent needs."),
          )
        : resolve(
            msg`${{ organization }}'s policy turns off public access, which the Linear agent needs.`,
          );
    case "webhook-tasks":
      return organization === null
        ? resolve(
            msg("An administrator's policy turns off webhook tasks, which the Linear agent needs."),
          )
        : resolve(
            msg`${{ organization }}'s policy turns off webhook tasks, which the Linear agent needs.`,
          );
    case null:
      return organization === null
        ? resolve(msg("An administrator's policy does not allow the Linear agent."))
        : resolve(msg`${{ organization }}'s policy does not allow the Linear agent.`);
  }
}

/** Where a chip in this state takes the user: a reconnect starts at Install, not the resume step. */
export function linearAgentChipStep(
  state: LinearAgentOverallState,
): LinearAgentWizardStep | undefined {
  return state === "needs-reconnect" ? "install" : undefined;
}

export type LinearAgentChipTone = "neutral" | "success" | "warning" | "danger";

/** A ready agent Linear cannot reach (no public URL, or a URL the Linear app does not use) warns. */
export function linearAgentStateTone(
  state: LinearAgentOverallState,
  publicUrlState: LinearAgentPublicUrlState | null = null,
): LinearAgentChipTone {
  if (state === "ready" && publicUrlState !== null && publicUrlState !== "starting") {
    return "warning";
  }
  switch (state) {
    case "ready":
      return "success";
    case "setup-needed":
    case "needs-reconnect":
      return "warning";
    case "blocked":
      return "danger";
    case "off":
      return "neutral";
  }
}

/** A chip in this state asks the user to do something, so it opens the wizard. */
export function linearAgentNeedsAction(state: LinearAgentOverallState): boolean {
  return state === "setup-needed" || state === "needs-reconnect";
}

export type LinearAgentIndicatorState = "working" | "awaiting-input" | "done" | "error" | "stopped";

/** What a thread or run badge shows; a session Linear has closed reads as stopped. */
export function linearAgentIndicatorState(
  state: LinearAgentSessionState,
): LinearAgentIndicatorState {
  return state === "ended" ? "stopped" : state;
}

export function linearAgentIndicatorLabel(
  state: LinearAgentSessionState,
  resolve: M = mFallback,
): string {
  switch (linearAgentIndicatorState(state)) {
    case "working":
      return resolve(msg("Working in Linear"));
    case "awaiting-input":
      return resolve(msg("Waiting for input in Linear"));
    case "done":
      return resolve(msg("Done in Linear"));
    case "error":
      return resolve(msg("Failed in Linear"));
    case "stopped":
      return resolve(msg("Stopped in Linear"));
  }
}

/** The state alone, for places that already say the session is in Linear. */
export function linearAgentIndicatorShortLabel(
  state: LinearAgentSessionState,
  resolve: M = mFallback,
): string {
  switch (linearAgentIndicatorState(state)) {
    case "working":
      return resolve(msg({ context: "Linear agent session state" })`Working`);
    case "awaiting-input":
      return resolve(msg({ context: "Linear agent session state" })`Waiting for input`);
    case "done":
      return resolve(msg({ context: "Linear agent session state" })`Done`);
    case "error":
      return resolve(msg({ context: "Linear agent session state" })`Failed`);
    case "stopped":
      return resolve(msg({ context: "Linear agent session state" })`Stopped`);
  }
}

export function linearAgentWizardStepLabel(
  step: LinearAgentWizardStep,
  resolve: M = mFallback,
): string {
  switch (step) {
    case "public-url":
      return resolve(msg("Public URL"));
    case "create-app":
      return resolve(msg("Linear app"));
    case "install":
      return resolve(msg("Install"));
    case "route":
      return resolve(msg("Teams"));
    case "test":
      return resolve(msg("Test"));
  }
}

/** Whether a step's result is already on the server, so the stepper can tick it. */
export function linearAgentWizardStepDone(
  status: LinearAgentStatus,
  step: LinearAgentWizardStep,
): boolean {
  switch (step) {
    case "public-url":
      return status.publicUrl !== null && status.publicUrlCheck?.ok === true;
    case "create-app":
      return (
        status.clientId !== null &&
        status.clientSecretHint !== null &&
        status.webhookSecretHint !== null
      );
    case "install":
      return status.installs.some((install) => install.status === "connected");
    case "route":
      // A route without a project uses the issue tracker binding, so any allowed team counts.
      return status.routes.some((route) => route.enabled);
    case "test":
      return status.test.workLaunched;
  }
}

/** The browser reaches the server directly, so the loopback callback works; otherwise use the public one. */
export function linearAgentInstallCallback(hostname: string): "public" | "loopback" {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]"
    ? "loopback"
    : "public";
}

/** Slow answers still work but make Linear's webhook retries likelier. */
export const LINEAR_AGENT_SLOW_LATENCY_MS = 2_000;

export type LinearAgentPublicUrlState = "starting" | "failed" | "missing" | "changed";

/**
 * Why Linear may not reach the app set up for `appUrl`: the tunnel is starting, failed or not
 * installed, there is no public URL, or the public URL differs from the one the app uses.
 */
export function linearAgentPublicUrlState(
  status: Pick<LinearAgentStatus, "appUrl" | "clientId" | "publicUrl" | "publicUrlChanged">,
  publicAccess: Pick<ServerPublicAccess, "tunnel">,
): LinearAgentPublicUrlState | null {
  // An app saved while there was no public URL has no `appUrl` yet, and still needs one.
  if (status.appUrl === null && status.clientId === null) return null;
  if (status.publicUrl === null) {
    switch (publicAccess.tunnel.state) {
      case "starting":
        return "starting";
      case "failed":
      case "cli-missing":
        return "failed";
      case "off":
      case "running":
        return "missing";
    }
  }
  return status.publicUrlChanged ? "changed" : null;
}

/** The public URL state as one line for the mobile settings footer, which has no Public access screen. */
export function linearAgentPublicUrlWarning(
  status: Pick<LinearAgentStatus, "appUrl" | "clientId" | "publicUrl" | "publicUrlChanged">,
  publicAccess: Pick<ServerPublicAccess, "tunnel">,
  resolve: M = mFallback,
): string | null {
  switch (linearAgentPublicUrlState(status, publicAccess)) {
    case null:
      return null;
    case "starting":
      return resolve(
        msg("The tunnel is starting. The Linear agent receives events again once it is up."),
      );
    case "failed":
      return resolve(
        msg`${{ reason: publicAccessTunnelStatusText(publicAccess.tunnel, resolve) ?? "" }} Linear cannot reach this host. Fix the tunnel in Settings → Sharing & access on desktop or web.`,
      );
    case "missing":
      return resolve(
        msg(
          "This host has no public URL, so Linear cannot reach it. Set it in Settings → Sharing & access on desktop or web.",
        ),
      );
    case "changed":
      return resolve(
        msg(
          "The public URL changed. Update the webhook URL and redirect URIs in your Linear OAuth app; J4 Code on desktop or web shows the new ones.",
        ),
      );
  }
}
