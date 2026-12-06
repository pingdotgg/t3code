import { isTransportConnectionErrorMessage } from "@t3tools/client-runtime/errors";
import type { BootServiceStatus, ExecutionEnvironmentPlatformOs } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../../../i18n/messages";

export type BootServiceView =
  | { readonly kind: "loading" }
  | { readonly kind: "unknown"; readonly reason: "server-too-old" | "disconnected" | "error" }
  | { readonly kind: "ready"; readonly status: BootServiceStatus };

/**
 * A disconnected machine has no capability to read, so it is checked first: an old server
 * that is offline is hidden rather than told to update.
 */
export function bootServiceView(input: {
  readonly connected: boolean;
  readonly supported: boolean;
  readonly status: BootServiceStatus | null;
  readonly failed: boolean;
}): BootServiceView {
  if (!input.connected) return { kind: "unknown", reason: "disconnected" };
  if (!input.supported) return { kind: "unknown", reason: "server-too-old" };
  if (input.status !== null) return { kind: "ready", status: input.status };
  if (input.failed) return { kind: "unknown", reason: "error" };
  return { kind: "loading" };
}

type BootServiceRowControl =
  | { readonly kind: "switch"; readonly checked: boolean; readonly disabled: boolean }
  | { readonly kind: "retry" };

export interface BootServiceRowModel {
  readonly title: string;
  readonly description: string;
  readonly status: {
    readonly text: string;
    readonly tone: "muted" | "destructive";
    /** The server's English diagnostic, shown as is. */
    readonly detail: string | null;
    readonly howToFix: boolean;
  } | null;
  readonly control: BootServiceRowControl | null;
  readonly linger: { readonly instruction: string; readonly command: string } | null;
}

type StartTrigger = "boot" | "login";

const muted = (text: string) => ({ text, tone: "muted" as const, detail: null, howToFix: false });

function failureSentence(
  reason: Exclude<
    Extract<BootServiceStatus, { _tag: "failed" }>["reason"],
    "another-server-running"
  >,
  machine: string,
  resolve: MessageResolver,
): string {
  switch (reason) {
    case "user-manager-unavailable":
      return resolve(msg("{machine} has no systemd user manager for your account.", { machine }));
    case "linger-unavailable":
      return resolve(
        msg("{machine} can't report whether your services keep running after you sign out.", {
          machine,
        }),
      );
    case "runtime-download-failed":
      return resolve(msg("The RuCode runtime for this version couldn't be downloaded."));
    case "other-home-installed":
      return resolve(
        msg("The service on {machine} already runs a different RuCode home.", { machine }),
      );
    case "update-pending":
      return resolve(msg("A service update is still in progress. Try again once it finishes."));
    case "command-failed":
      return resolve(msg("A service manager command failed."));
  }
}

function unavailableSentence(
  reason: Extract<BootServiceStatus, { _tag: "unavailable" }>["reason"],
  machine: string,
  resolve: MessageResolver,
): string {
  switch (reason) {
    case "desktop-app-hosted":
      return resolve(
        msg(
          "The RuCode app on this computer runs RuCode here, so it can't also run as a background service.",
        ),
      );
    case "dev-server":
      return resolve(
        msg("This is a development server, so it never installs a background service."),
      );
    case "unsupported-platform":
      return resolve(
        msg("RuCode can't run as a background service on {machine} yet.", { machine }),
      );
    case "no-service-manager":
      return resolve(
        msg("{machine} has no service manager RuCode can use, such as systemd or launchd.", {
          machine,
        }),
      );
  }
}

/** The status says when the service starts; before there is one, a Mac starts it at login. */
function startTrigger(
  view: BootServiceView,
  platform: ExecutionEnvironmentPlatformOs | null,
): StartTrigger {
  if (view.kind === "ready" && "startsAt" in view.status) return view.status.startsAt;
  return platform === "darwin" ? "login" : "boot";
}

/** What the boot-service row shows, or null when the row is hidden. */
export function bootServiceRowModel(
  view: BootServiceView,
  machine: string,
  platform: ExecutionEnvironmentPlatformOs | null,
  resolve: MessageResolver = m,
): BootServiceRowModel | null {
  if (view.kind === "unknown" && view.reason === "disconnected") return null;
  const login = startTrigger(view, platform) === "login";
  const base = {
    title: login
      ? resolve(msg("Start RuCode when you log in to {machine}", { machine }))
      : resolve(msg("Start RuCode when {machine} boots", { machine })),
    description: resolve(
      msg(
        "Installs RuCode on {machine} as a background service, so agents there keep working after a reboot and with no app connected.",
        { machine },
      ),
    ),
    linger: null,
  };
  const toggle = (checked: boolean, disabled = false) =>
    ({ kind: "switch", checked, disabled }) as const;
  switch (view.kind) {
    case "loading":
      return { ...base, status: null, control: null };
    case "unknown":
      return view.reason === "error"
        ? {
            ...base,
            status: {
              text: resolve(msg("Couldn't check the service")),
              tone: "destructive",
              detail: null,
              howToFix: false,
            },
            control: { kind: "retry" },
          }
        : {
            ...base,
            status: muted(resolve(msg("Needs a newer RuCode on {machine}", { machine }))),
            control: null,
          };
    case "ready":
      break;
  }
  const status = view.status;
  switch (status._tag) {
    case "off":
      return {
        ...base,
        status: muted(
          status.turnOnRestartsServer
            ? resolve(msg("Not installed · agents here stop if {machine} restarts", { machine }))
            : login
              ? resolve(msg("Doesn't start at login · service running until it stops"))
              : resolve(msg("Doesn't start at boot · service running until it stops")),
        ),
        control: toggle(false),
      };
    case "installing":
      return {
        ...base,
        status: muted(resolve(msg("Installing the service…"))),
        control: toggle(true, true),
      };
    case "on":
      return {
        ...base,
        status: muted(
          login
            ? resolve(msg("Starts at login · service running"))
            : resolve(msg("Starts at boot · service running")),
        ),
        control: toggle(true),
      };
    case "needs-lingering":
      return {
        ...base,
        status: muted(
          resolve(msg("Service running · stops when you sign out of {machine}", { machine })),
        ),
        control: toggle(true),
        linger: {
          instruction: resolve(
            msg("Run this once on {machine} so it keeps running after you sign out:", { machine }),
          ),
          command: status.lingerCommand,
        },
      };
    case "failed":
      return {
        ...base,
        status: {
          text:
            status.reason === "another-server-running"
              ? resolve(
                  msg("Another RuCode server is running on {machine}, so the service is waiting", {
                    machine,
                  }),
                )
              : resolve(
                  msg("Couldn't install the service: {reason}", {
                    reason: failureSentence(status.reason, machine, resolve),
                  }),
                ),
          tone: "destructive",
          detail: status.detail,
          howToFix: true,
        },
        control: toggle(false),
      };
    case "unavailable":
      return {
        ...base,
        status: muted(unavailableSentence(status.reason, machine, resolve)),
        control: toggle(false, true),
      };
  }
}

/**
 * Turning on restarts the server, so the reply can be lost with the connection. Such a failure
 * says nothing about the outcome; the status read after reconnecting does.
 */
export function bootServiceCommandOutcomeUnknown(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const tag = "_tag" in error ? error._tag : undefined;
  if (tag === "RpcClientError" || tag === "EnvironmentRpcUnavailableError") return true;
  return error instanceof Error && isTransportConnectionErrorMessage(error.message);
}

/** Whether turning on waits for the user to confirm a server restart. */
export function bootServiceTurnOnRestarts(view: BootServiceView): boolean {
  if (view.kind !== "ready") return false;
  const { status } = view;
  return (status._tag === "off" || status._tag === "failed") && status.turnOnRestartsServer;
}
