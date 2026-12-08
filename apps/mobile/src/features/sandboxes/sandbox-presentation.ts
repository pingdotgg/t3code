import type { ConnectionCatalogEntry } from "@t3tools/client-runtime/connection";
import {
  isSandboxCatalogEntry,
  sandboxNameProblem,
} from "@t3tools/client-runtime/state/sandbox-logic";
import type {
  EnvironmentId,
  SandboxEnsureInput,
  SandboxEntry,
  SandboxStatusResult,
} from "@t3tools/contracts";
import { msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";
import { CONTROL_PLANE_SANDBOX_HOST, controlPlaneHostLabel } from "../../state/sandbox-host";

export type SandboxStatusFilter = "all" | "awake" | "asleep";

export interface SandboxHostCandidate {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly entry: ConnectionCatalogEntry;
  readonly connection: { readonly phase: string };
}

/** Where sandbox requests go: an environment's server, or the control plane itself. */
export interface SandboxHost {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly displayUrl: string | null;
}

/** This device asking the control plane itself, in place of an environment. */
export interface ControlPlaneSandboxHost extends SandboxHost {
  readonly environmentId: typeof CONTROL_PLANE_SANDBOX_HOST;
  readonly controlPlane: true;
}

export function controlPlaneSandboxHost(url: string): ControlPlaneSandboxHost {
  return {
    environmentId: CONTROL_PLANE_SANDBOX_HOST,
    label: controlPlaneHostLabel(url),
    displayUrl: url,
    controlPlane: true,
  };
}

/**
 * Where sandbox requests go, and every connected environment in the order they are tried: the
 * one the person chose, then machines, then sandboxes. One that failed a sandbox request is
 * passed over, since a sandbox's own server has no sandbox API. With a control plane set, this
 * device asks it directly, and no environment is needed.
 */
export function resolveSandboxHost<Candidate extends SandboxHostCandidate>(input: {
  readonly environments: ReadonlyArray<Candidate>;
  readonly preferredEnvironmentId: string | undefined;
  readonly sandboxEnvironments: Readonly<Record<string, string>>;
  readonly failed?: ReadonlyArray<EnvironmentId>;
  /** The control plane set in Settings, normalized; null or absent when there is none. */
  readonly controlPlaneUrl?: string | null;
}): {
  readonly host: Candidate | ControlPlaneSandboxHost | null;
  readonly candidates: ReadonlyArray<Candidate>;
} {
  const rank = (environment: Candidate) =>
    environment.environmentId === input.preferredEnvironmentId
      ? 0
      : environment.environmentId in input.sandboxEnvironments ||
          isSandboxCatalogEntry(environment.entry)
        ? 2
        : 1;
  const candidates = input.environments
    .filter((environment) => environment.connection.phase === "connected")
    .sort((left, right) => rank(left) - rank(right));
  return {
    candidates,
    host: input.controlPlaneUrl
      ? controlPlaneSandboxHost(input.controlPlaneUrl)
      : (candidates.find((environment) => !input.failed?.includes(environment.environmentId)) ??
        candidates[0] ??
        null),
  };
}

/** Sandboxes matching the status filter and every word of the search, awake ones first. */
export function filterSandboxes(input: {
  readonly sandboxes: ReadonlyArray<SandboxEntry>;
  readonly filter: SandboxStatusFilter;
  readonly query: string;
}): ReadonlyArray<SandboxEntry> {
  const words = input.query.toLowerCase().split(/\s+/).filter(Boolean);
  const matching = input.sandboxes
    .filter((sandbox) => input.filter === "all" || sandbox.status === input.filter)
    .filter((sandbox) => {
      const haystack = [sandbox.name, sandbox.profile, sandbox.repo, sandbox.branch, sandbox.owner]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return words.every((word) => haystack.includes(word));
    });
  return matching.sort(
    (left, right) =>
      Number(right.status === "awake") - Number(left.status === "awake") ||
      left.name.localeCompare(right.name),
  );
}

/** A repository as people name it: `owner/repo`, without the host or `.git`. */
export function sandboxRepoLabel(repo: string): string {
  return repo.replace(/^https?:\/\/[^/]+\//, "").replace(/\.git$/, "");
}

/** Where a sandbox's code comes from, for the line under its name. */
export function sandboxSourceLabel(
  sandbox: Pick<SandboxEntry, "profile" | "repo" | "branch">,
): string {
  return [sandbox.profile, sandbox.repo ? sandboxRepoLabel(sandbox.repo) : null, sandbox.branch]
    .filter(Boolean)
    .join(" · ");
}

export function sandboxStatusLabel(
  sandbox: Pick<SandboxEntry, "status" | "since">,
  resolve: MessageResolver,
): string {
  const status = sandbox.status === "awake" ? resolve(msg("Awake")) : resolve(msg("Asleep"));
  return sandbox.since ? `${status} · ${sandbox.since}` : status;
}

export function sandboxNameError(name: string, resolve: MessageResolver): string | null {
  const problem = sandboxNameProblem(name);
  if (problem === "too-long") return resolve(msg("Sandbox name must be 63 characters or fewer."));
  if (problem === "invalid") {
    return resolve(
      msg("Use lowercase letters, numbers, and hyphens (start and end with a letter or number)."),
    );
  }
  return null;
}

export interface NewSandboxDraft {
  readonly profile: string | null;
  /** The provider chosen under "Runs on", or null for the profile's own. */
  readonly provider: string | null;
  readonly name: string;
  readonly repo: string;
  readonly branch: string;
  readonly baseImage: string;
}

export const EMPTY_NEW_SANDBOX_DRAFT: NewSandboxDraft = {
  profile: null,
  provider: null,
  name: "",
  repo: "",
  branch: "",
  baseImage: "",
};

/** The request that creates the sandbox a form describes, leaving out what was left blank. */
export function newSandboxEnsureInput(
  draft: NewSandboxDraft,
  profile: string | null,
  providers: ReadonlyArray<{ readonly name: string }> = [],
): SandboxEnsureInput {
  const text = (value: string) => {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  };
  const name = text(draft.name);
  const repo = text(draft.repo);
  const branch = text(draft.branch);
  const baseImage = text(draft.baseImage);
  // Only a provider the profile offers, and not its own: `sbx up` picks that one anyway.
  const provider =
    draft.provider && providers.slice(1).some((offered) => offered.name === draft.provider)
      ? draft.provider
      : undefined;
  return {
    mode: "new",
    ...(profile ? { profile } : {}),
    ...(provider ? { provider } : {}),
    ...(name ? { name } : {}),
    ...(repo ? { repo } : {}),
    ...(branch ? { branch } : {}),
    ...(baseImage ? { baseImage } : {}),
  };
}

/** Why sandboxes cannot be listed on this host, or null when they can. */
export function sandboxStatusProblem(status: SandboxStatusResult): "unavailable" | "error" | null {
  if (!status.available) return "unavailable";
  return status.error ? "error" : null;
}

/**
 * What a new sandbox takes from a project's sandbox settings: its base image, and the build
 * commands unless that image is already built.
 */
export function projectSandboxImageInput(
  settings: {
    readonly sandboxBaseImage?: string | null | undefined;
    readonly sandboxBaseImagePrebuilt?: boolean | undefined;
    readonly sandboxImageCommands?: ReadonlyArray<string> | undefined;
  } | null,
): Pick<SandboxEnsureInput, "baseImage" | "baseImagePrebuilt" | "imageCommands"> {
  const baseImage = settings?.sandboxBaseImage?.trim() || "";
  const prebuilt = Boolean(baseImage && settings?.sandboxBaseImagePrebuilt);
  const imageCommands = prebuilt
    ? []
    : (settings?.sandboxImageCommands ?? [])
        .map((command) => command.trim())
        .filter((command) => command.length > 0);
  return {
    ...(baseImage ? { baseImage } : {}),
    ...(prebuilt ? { baseImagePrebuilt: true } : {}),
    ...(imageCommands.length > 0 ? { imageCommands } : {}),
  };
}
