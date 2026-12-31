import type {
  ExecutionEnvironmentCapabilities,
  ExecutionEnvironmentPlatformOs,
} from "@t3tools/contracts/environment";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import type { PreparedConnection } from "./connection/model.ts";
import { reachesAnotherMachine } from "./connection/routes.ts";

/** The view's name on every client: its tab, its menu entry and its command. */
export const remoteDesktopViewLabel = msg({
  context: "name of a view that shows a remote machine's screen",
})`Desktop`;

/** Why an environment's desktop cannot be opened from this client, or `available`. */
export type RemoteDesktopAvailability =
  | "available"
  /** Not connected, or the server has not described itself yet. */
  | "disconnected"
  /** The server is from before remote desktop. */
  | "outdated"
  /** The host cannot stream its desktop; today macOS, Windows and Linux with an X11 session can. */
  | "unsupported"
  /** The environment's Labs switch is off. */
  | "off"
  /** This session may not operate terminals, which the host requires. */
  | "forbidden"
  /** This client runs on the host, whose desktop is already in front of the user. */
  | "local";

export interface RemoteDesktopInput {
  readonly connection: Pick<PreparedConnection, "target" | "httpBaseUrl"> | null;
  readonly config:
    | {
        readonly environment: {
          readonly capabilities: Pick<ExecutionEnvironmentCapabilities, "remoteDesktop">;
        };
        readonly settings: Pick<ServerSettings, "remoteDesktop">;
      }
    | null
    | undefined;
  /** Whether this session holds `terminal:operate`. */
  readonly canOperateTerminal: boolean;
}

/**
 * What a client offers. The host checks its own switch, support and the session's access again;
 * only the client can tell that it runs on the host, so `local` is its decision alone.
 */
export function remoteDesktopAvailability(input: RemoteDesktopInput): RemoteDesktopAvailability {
  const { connection, config } = input;
  if (connection === null || !config) return "disconnected";
  const supported = config.environment.capabilities.remoteDesktop;
  if (supported === undefined) return "outdated";
  if (!supported) return "unsupported";
  if (!config.settings.remoteDesktop) return "off";
  if (!input.canOperateTerminal) return "forbidden";
  return reachesAnotherMachine(connection) ? "available" : "local";
}

export const canUseRemoteDesktop = (input: RemoteDesktopInput): boolean =>
  remoteDesktopAvailability(input) === "available";

/** What a Desktop view says in place of the desktop it cannot open. */
export function remoteDesktopUnavailableText(
  availability: Exclude<RemoteDesktopAvailability, "available">,
  resolve: M = mSource,
): string {
  switch (availability) {
    case "disconnected":
      return resolve(msg("Connect to this environment to see its desktop."));
    case "outdated":
      return resolve(msg("Update T3 Code on this machine to use remote desktop."));
    case "unsupported":
      return resolve(
        msg(
          "This machine cannot share its desktop yet. Remote desktop works on macOS, Windows and Linux with X11.",
        ),
      );
    case "off":
      return resolve(msg("Remote desktop is off for this environment. Turn it on in Labs."));
    case "forbidden":
      return resolve(msg("This device needs terminal access to control this machine's desktop."));
    case "local":
      return resolve(msg("You are on this machine. Remote desktop opens from your other devices."));
  }
}

/**
 * What a host's system keeps from remote desktop, said where it is turned on and before
 * connecting: macOS asks for two permissions, and Windows hides its secure desktop from a
 * user's session. Null for hosts with nothing to add.
 */
export function remoteDesktopHostNote(
  os: ExecutionEnvironmentPlatformOs | undefined,
  resolve: M = mSource,
): string | null {
  switch (os) {
    case "darwin":
      return resolve(
        msg(
          "This Mac must allow Screen Recording and Accessibility for T3 Code in System Settings.",
        ),
      );
    case "windows":
      return resolve(
        msg("Windows sign-in, lock and administrator prompts cannot be seen or controlled."),
      );
    default:
      return null;
  }
}

/** The Labs switch's description: turning it on hands over the whole machine, so it says so. */
export const remoteDesktopDescription = msg(
  "Let paired devices with terminal access see this machine's screen and control its keyboard and mouse. They can do anything you can at this machine.",
);
