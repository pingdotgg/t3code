import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * Where a new Linear chat runs: the pure rules for picking one of the machines that take Linear
 * work, and for finding or placing the repository there. No effects, so they are tested alone.
 */

/** The config key of the environments that take Linear work, a JSON array in setting order. */
export const WORKERS_CONFIG = "worker_environment_ids";

const WorkerIds = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeWorkerIds = Schema.decodeUnknownOption(WorkerIds);
export const encodeWorkerIds = Schema.encodeSync(WorkerIds);

/** The stored setting: ids in order, without blanks or repeats. */
export const parseWorkerIds = (value: string | null): ReadonlyArray<string> =>
  value === null
    ? []
    : [...new Set(Option.getOrElse(decodeWorkerIds(value), () => []).filter((id) => id !== ""))];

/** A linked environment that may take Linear work. This machine is not one: it is the default. */
export interface Machine {
  readonly environmentId: string;
  readonly label: string;
}

/** What a candidate link needs: reachable now, not expired, and a link that may do anything. */
export const isCandidateLink = (link: {
  readonly status: "reachable" | "unreachable" | "expired";
  readonly access: string;
}): boolean => link.status === "reachable" && link.access === "full-access";

/**
 * The machine with the fewest active sessions, or null for this one. Ties go to this machine,
 * then to the earlier machine in `machines`, which is in the order of the setting.
 */
export const pickMachine = (input: {
  readonly machines: ReadonlyArray<Machine>;
  /** Active sessions per environment id; this machine is the null key. */
  readonly counts: ReadonlyMap<string | null, number>;
}): Machine | null => {
  let best: Machine | null = null;
  let bestCount = input.counts.get(null) ?? 0;
  for (const machine of input.machines) {
    const count = input.counts.get(machine.environmentId) ?? 0;
    if (count < bestCount) {
      best = machine;
      bestCount = count;
    }
  }
  return best;
};

/** The host of a git remote, from an https/ssh URL or the `git@host:owner/name` form. */
export const hostOfRemote = (remoteUrl: string): string | null => {
  if (URL.canParse(remoteUrl)) return new URL(remoteUrl).hostname || null;
  const scp = /^(?:[^@/]+@)?([^:/]+):/u.exec(remoteUrl);
  return scp?.[1] ?? null;
};

/** One repository's identity across machines, ignoring case: `host/owner/name`. */
export const repositoryKey = (hostname: string, repository: string): string =>
  `${hostname}/${repository}`.toLowerCase();

/** The key of a project as `t3_project_list` reports it, or null without a repository. */
export const projectRepositoryKey = (project: {
  readonly repositoryIdentity?:
    | {
        readonly owner?: string | undefined;
        readonly name?: string | undefined;
        readonly webUrl?: string | undefined;
        readonly locator: { readonly remoteUrl: string };
      }
    | null
    | undefined;
}): string | null => {
  const identity = project.repositoryIdentity;
  if (identity?.owner === undefined || identity.name === undefined) return null;
  const web = identity.webUrl;
  const hostname =
    web !== undefined && URL.canParse(web)
      ? new URL(web).hostname
      : hostOfRemote(identity.locator.remoteUrl);
  return hostname === null ? null : repositoryKey(hostname, `${identity.owner}/${identity.name}`);
};

/**
 * Where to clone on the other machine: the main project's folder relative to the main machine's
 * home when it lives there, so both machines lay projects out alike, else `~/<repository name>`.
 */
export const cloneDestination = (input: {
  readonly folder: string;
  readonly home: string;
  readonly repository: string;
}): string => {
  const slash = (path: string) => path.replaceAll("\\", "/").replace(/\/+$/u, "");
  const folder = slash(input.folder);
  const home = slash(input.home);
  if (home !== "" && folder.startsWith(`${home}/`)) return `~/${folder.slice(home.length + 1)}`;
  return `~/${input.repository.split("/").at(-1) ?? input.repository}`;
};
