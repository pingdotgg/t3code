import type { ServerConfig } from "@t3tools/contracts/server";
import { shortReleaseVersion } from "@t3tools/shared/cliRelease";
import { mSource, msg, type M } from "gt-i18n";
import { managedUpdatesDenial } from "./contractLabels.ts";
import {
  refusedUpdateReason,
  serverUpdateFailureText,
  type ServerUpdateState,
} from "./state/server.ts";
import { managedMachineUpdateDenial, supportsServerUpdate } from "./updateServers.ts";

export type EnvironmentTone = "good" | "danger" | "warning" | "muted";

export interface EnvironmentStatusLine {
  readonly text: string;
  readonly tone: EnvironmentTone;
}

export type EnvironmentAction =
  | "pin"
  | "unpin"
  | "rename"
  | "reconnect"
  | "turn-off"
  | "turn-on"
  | "copy-mcp-url"
  | "copy-diagnostics"
  | "remove";

export interface EnvironmentUpdateCheck {
  readonly fromVersion: string;
  readonly targetVersion: string | null;
}

/** Longer text behind a tap. */
export interface EnvironmentNote {
  readonly title: string;
  readonly text: string;
  readonly link?: { readonly title: string; readonly url: string };
}

export interface EnvironmentUpdateView {
  /** The T3 Code row's value, or null before the server said its version. */
  readonly version: string | null;
  readonly note: EnvironmentNote | null;
  /** The update section, only when there is something to do or to know about one. */
  readonly offer: {
    readonly kind: "install" | "running" | "blocked" | "required";
    readonly title: string;
    readonly line: string | null;
    readonly footer: string | null;
    /** Why it can't be or was not installed, behind a tap. */
    readonly problem: string | null;
    readonly targetVersion: string | null;
  } | null;
}

/** What an environment's page says and offers about its T3 Code version. */
export function environmentUpdateView(
  input: {
    readonly config: Pick<ServerConfig, "environment" | "managedPolicy" | "refusedUpdates"> | null;
    readonly connected: boolean;
    /** A server too old for this app: it only answers for an update. */
    readonly outdated: boolean;
    readonly check: EnvironmentUpdateCheck | null;
    readonly checking: boolean;
    readonly checkError: string | null;
    readonly update: ServerUpdateState;
    /** Why this device can't maintain the environment, or null. */
    readonly accessNote: string | null;
  },
  resolve: M = mSource,
): EnvironmentUpdateView {
  const { config, outdated, update } = input;
  const version = (outdated ? null : config?.environment.serverVersion) ?? input.check?.fromVersion;
  const release = input.check !== null && input.check.fromVersion === version ? input.check : null;
  const policy = config?.managedPolicy;
  const denial = managedUpdatesDenial(policy, resolve) ?? null;
  const target = denial === null ? (release?.targetVersion ?? null) : null;
  const upToDate = release !== null && release.targetVersion === null && input.checkError === null;

  const shortVersion = version === undefined ? null : shortReleaseVersion(version);
  const shortTarget = target === null ? null : shortReleaseVersion(target);

  const problemNote = ((): EnvironmentNote | null => {
    if (policy !== undefined) {
      const { organization, supportUrl } = policy;
      return {
        title: resolve(msg`Managed by ${{ organization }}`),
        text: [denial, input.accessNote, input.checkError].filter(Boolean).join("\n\n"),
        ...(supportUrl === undefined
          ? {}
          : { link: { title: resolve(msg`Get help from ${{ organization }}`), url: supportUrl } }),
      };
    }
    if (input.accessNote !== null)
      return { title: resolve(msg("Can't be updated from here")), text: input.accessNote };
    return input.checkError === null
      ? null
      : { title: resolve(msg("Could not check for updates")), text: input.checkError };
  })();
  // The row shows a nightly's short name, so a tap shows the rest of it.
  const note: EnvironmentNote | null =
    version === undefined || version === shortVersion
      ? problemNote
      : {
          ...problemNote,
          title: problemNote?.title ?? "T3 Code",
          text: [version, problemNote?.text].filter(Boolean).join("\n\n"),
        };

  const suffix =
    denial !== null
      ? resolve(msg({ context: "an organization controls this server" })`Managed`)
      : input.checking
        ? resolve(msg("Checking…"))
        : upToDate
          ? resolve(msg("Up to date"))
          : input.checkError !== null
            ? resolve(msg("Not checked"))
            : null;

  const offer = ((): EnvironmentUpdateView["offer"] => {
    const base = { line: null, footer: null, problem: null, targetVersion: target };
    if (update.status === "running") {
      const title =
        update.stage === "resuming"
          ? resolve(msg("Restarting and reconnecting…"))
          : update.stage === "installing"
            ? resolve(msg("Installing update…"))
            : resolve(msg("Downloading update…"));
      return { ...base, kind: "running", title };
    }
    if (!input.connected && !outdated) return null;
    if (target === null || shortTarget === null) {
      if (!outdated) return null;
      return {
        ...base,
        kind: "required",
        title: resolve(msg("Update required")),
        line: input.checking
          ? resolve(msg("Checking for updates…"))
          : upToDate
            ? resolve(msg("No newer version is available yet."))
            : resolve(msg("This app needs a newer T3 Code there.")),
        problem: input.checkError,
      };
    }
    const now =
      shortVersion === null
        ? null
        : shortVersion === shortTarget
          ? resolve(msg("A newer build of this version"))
          : resolve(msg`Now on ${{ version: shortVersion }}`);
    const capabilities = config?.environment.capabilities;
    const refusal =
      (config === null
        ? undefined
        : managedMachineUpdateDenial(
            config,
            capabilities?.serverSelfUpdate === "desktop-managed" ? undefined : target,
            resolve,
          )) ?? refusedUpdateReason(config, target);
    const blocked =
      refusal ??
      (outdated ? null : input.accessNote) ??
      (outdated || (capabilities !== undefined && supportsServerUpdate(capabilities))
        ? null
        : capabilities?.serverSelfUpdate === "desktop-managed"
          ? resolve(msg("Update the desktop app on this machine."))
          : resolve(msg`Update and restart ${{ product: "T3 Code" }} on this machine.`));
    if (blocked !== null) {
      return {
        ...base,
        kind: "blocked",
        title: resolve(msg`Version ${{ version: shortTarget }} is available`),
        line: resolve(msg("Can't be updated from here")),
        problem: blocked,
      };
    }
    const failure = update.status === "failed" ? serverUpdateFailureText(update, resolve) : null;
    return {
      ...base,
      kind: "install",
      title: resolve(msg`Update to ${{ version: shortTarget }}`),
      line: failure === null ? now : resolve(msg("The last try failed")),
      footer:
        capabilities?.serverSelfUpdate === "desktop-managed" && !outdated
          ? resolve(msg("The desktop app on this machine closes and relaunches to update."))
          : resolve(msg("Restarts T3 Code. Running threads may be interrupted.")),
      problem: failure,
    };
  })();

  return {
    version:
      shortVersion === null || suffix === null ? shortVersion : `${shortVersion} · ${suffix}`,
    note,
    offer,
  };
}
