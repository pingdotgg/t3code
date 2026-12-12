// oxlint-disable effecttsgo/node-builtin-import -- private configuration is loaded at the Promise-based SDK boundary.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { EnvironmentId, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export function canonicalRepository(repository: string): string {
  const cleaned = repository
    .trim()
    .replace(/^https?:\/\/(?:www\.)?github\.com\//i, "")
    .replace(/\.git$/i, "");
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(cleaned))
    throw new Error("Repository must look like owner/name");
  return cleaned.toLowerCase();
}

export const RelativeFilePath = TrimmedNonEmptyString.check(
  Schema.makeFilter(
    (path) =>
      !NodePath.posix.isAbsolute(path) &&
      !path.includes("\\") &&
      !path.includes("\0") &&
      path.split("/").every((part) => part !== "..") &&
      NodePath.posix.normalize(path) !== ".",
  ),
);
const WorkspaceFile = Schema.Struct({
  source: TrimmedNonEmptyString,
  destination: RelativeFilePath,
});
/**
 * A repository prepare command. `background: true` marks one that starts a service for the chat,
 * such as a dev server. Write it to start the service and exit once it is up, nonzero on failure:
 * a chat starts it without waiting, a copy runs it to its end first (see WorkerForks.ts), and an
 * instance-engine template builder skips it.
 */
export const PrepareCommand = Schema.Union([
  TrimmedNonEmptyString,
  Schema.Struct({ command: TrimmedNonEmptyString, background: Schema.optional(Schema.Boolean) }),
]);
export type PrepareCommand = typeof PrepareCommand.Type;
const Commands = {
  prepareCommands: Schema.optional(Schema.Array(PrepareCommand)),
  verifyCommands: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
};
export const isBackground = (entry: PrepareCommand) =>
  typeof entry !== "string" && entry.background === true;
/** The shell line a chat's preparation runs for an entry: a background one detached, into T3 home. */
export const commandLine = (entry: PrepareCommand) =>
  typeof entry === "string"
    ? entry
    : isBackground(entry)
      ? `{ ${entry.command}\n} >> "$T3CODE_HOME/background-commands.log" 2>&1 < /dev/null &`
      : entry.command;

const E2bIdentity = Schema.Struct({
  sandboxId: TrimmedNonEmptyString,
  metadata: Schema.Record(Schema.String, Schema.String),
});
const Target = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  hostId: TrimmedNonEmptyString,
  operatorToken: TrimmedNonEmptyString,
  machine: Schema.Union([
    Schema.Struct({ provider: Schema.Literal("e2b"), ...E2bIdentity.fields }),
    Schema.Struct({
      provider: Schema.Literal("namespace"),
      name: TrimmedNonEmptyString,
      devboxId: TrimmedNonEmptyString,
      volumeName: TrimmedNonEmptyString,
      region: TrimmedNonEmptyString,
    }),
  ]),
});
export const NamespaceArtifact = Schema.Struct({
  path: TrimmedNonEmptyString,
  destination: TrimmedNonEmptyString,
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
});
export type NamespaceArtifact = typeof NamespaceArtifact.Type;
/**
 * What an install needs to create environments on demand, as opposed to
 * controlling ones it already declares. Absent on a machine that only manages
 * named targets, which is why provisioning refuses with `unconfigured` rather
 * than failing.
 */
export const ProvisionRuntimeArtifact = Schema.Struct({
  path: TrimmedNonEmptyString,
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  revision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/)),
  entrypoint: TrimmedNonEmptyString,
  runtimeExecutable: TrimmedNonEmptyString,
  /**
   * Install package dependencies on the target platform before starting T3.
   * Linux/E2B artifacts should omit this and ship `node_modules`; sandboxes
   * often cannot reach nodejs.org to compile native addons.
   */
  install: Schema.optional(Schema.Literal("npm")),
});
export type ProvisionRuntimeArtifact = typeof ProvisionRuntimeArtifact.Type;
const Provisioning = Schema.Struct({
  templateId: Schema.optional(TrimmedNonEmptyString),
  runtimeArtifacts: Schema.optional(
    Schema.Struct({
      linux: Schema.optional(ProvisionRuntimeArtifact),
      macos: Schema.optional(ProvisionRuntimeArtifact),
    }),
  ),
  /** Required only for cloning private repositories into a new environment. */
  githubToken: Schema.optional(TrimmedNonEmptyString),
  /**
   * `claude setup-token` values by Claude provider instance id, installed only in cloud environments.
   * A keychain login cannot be copied: Claude Code rotates its refresh token, so two machines holding
   * one login sign each other out. A setup-token does not rotate.
   */
  claudeOAuthTokens: Schema.optional(Schema.Record(Schema.String, TrimmedNonEmptyString)),
  /**
   * Hosts a new environment may reach; everything else is denied. Absent, the environment reaches the
   * whole internet (E2B's default). Host rules cover HTTP and HTTPS; other protocols, such as a
   * database wire protocol, need their address listed as a CIDR instead.
   */
  egressAllow: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  /**
   * Environment variables an environment's agents and its repository's prepare commands run with,
   * minus any agent login. Prepare commands see the values configured when they run, so a change
   * reaches existing environments on their next preparation. Some agents read their credential from
   * the environment, and a sandbox command inherits nothing from the template.
   */
  shellEnvironment: Schema.optional(
    Schema.Array(Schema.Struct({ name: TrimmedNonEmptyString, source: TrimmedNonEmptyString })),
  ),
  /**
   * Files placed in a new environment's home directory, by path within it. Agent CLIs keep their
   * sign-in in different places; copying those files makes an environment usable by agents whose
   * credentials provisioning does not know how to install.
   */
  homeFiles: Schema.optional(
    Schema.Array(
      Schema.Struct({
        /** Absolute path on the machine running the server. */
        source: TrimmedNonEmptyString,
        /** Path relative to the environment's home directory. */
        destination: TrimmedNonEmptyString,
      }),
    ),
  ),
  /** Files copied into the checkout unless its repository entry overrides them. */
  workspaceFiles: Schema.optional(Schema.Array(WorkspaceFile)),
  repositories: Schema.optional(
    Schema.Array(
      Schema.Struct({
        repository: TrimmedNonEmptyString,
        workspaceFiles: Schema.optional(Schema.Array(WorkspaceFile)),
        e2b: Schema.optional(
          Schema.Struct({
            ...Commands,
            /**
             * Keep a warm E2B snapshot of this repository, prepared once, for
             * new chats to start from. Opt in only when the prepare commands
             * are safe to rerun on a tree they already prepared.
             */
            warm: Schema.optional(Schema.Boolean),
          }),
        ),
        namespace: Schema.optional(
          Schema.Struct({
            ...Commands,
            artifacts: Schema.optional(Schema.Array(NamespaceArtifact)),
            /**
             * Keep one prepared, stopped Mac of this repository for the next
             * chat to claim. Opt in only when the prepare commands are safe
             * to rerun on a tree they already prepared.
             */
            spare: Schema.optional(Schema.Boolean),
            /**
             * `instance` runs new chats of this repository on per-chat compute
             * instances with a shared cache volume; `devbox` (the default) on
             * Devboxes. A chat keeps the engine it was frozen with.
             */
            engine: Schema.optional(Schema.Literals(["devbox", "instance"])),
            /**
             * Home-relative paths this repository's prepare commands rebuild, such as a
             * toolchain they install. Instance-engine snapshots leave them out and templates
             * keep them, so a chat's snapshot carries only its own state.
             */
            derivedHomePaths: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
          }),
        ),
      }),
    ).check(
      Schema.makeFilter((entries) => {
        try {
          return (
            new Set(entries.map(({ repository }) => canonicalRepository(repository))).size ===
            entries.length
          );
        } catch {
          return false;
        }
      }),
    ),
  ),
  /**
   * Skill bundles copied into a new environment, by directory. Each CLI reads skills from a different
   * place, so a bundle is named once here and the selected driver decides where it lands.
   */
  skills: Schema.optional(
    Schema.Array(
      Schema.Struct({
        /** Absolute directory on the machine running the server. */
        source: TrimmedNonEmptyString,
        /**
         * Directory name within the environment's skill root, for a source that is one skill. Omitted, the
         * source is read as a directory of skills whose children land in the root directly. Every supported
         * CLI resolves `<root>/<directory>/SKILL.md` and looks no deeper, so a plugin holding many skills
         * needs the flat form.
         */
        name: Schema.optional(TrimmedNonEmptyString),
        /**
         * An `https:` URL of a gzipped tarball whose root holds skill
         * directories. A manager that runs no agents itself owns `source` and
         * refreshes it from `url` at startup and hourly, so there `source` must
         * be a path nothing else writes. Elsewhere `source` is used as is.
         */
        url: Schema.optional(TrimmedNonEmptyString),
        /**
         * Drivers that receive this bundle. Omitted, every driver does. Two
         * bundles holding the same skill name collide in any root they share,
         * so ports of one bundle for different CLIs each name their drivers.
         */
        agents: Schema.optional(
          Schema.NonEmptyArray(Schema.Literals(["codex", "cursor", "claudeAgent"])),
        ),
      }),
    ),
  ),
  /**
   * How often, in hours, a repository's warm E2B base or Namespace spare is
   * rebuilt from its default branch. A repository gets one once its `e2b`
   * entry sets `warm` (or its `namespace` entry `spare`) and has prepare
   * commands, and a chat was created for it. Default 12; `0` disables both.
   */
  warmBaseRefreshHours: Schema.optional(Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))),
  /** Limits on t3_fork_run, which runs a cloud chat's jobs in throwaway copies of its machine. */
  workerForks: Schema.optional(
    Schema.Struct({
      /** Copies one chat may run at once. Default 8. */
      maxPerChat: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
      /** Copies this host runs at once, across chats, whatever room E2B has. Default 20. */
      maxPerHost: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
      /**
       * Sandboxes the E2B account may run at once, chats and copies together; paused ones do
       * not count. Default 100.
       */
      e2bConcurrency: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
      /**
       * Of those, how many E2B copies always leave free, so a chat can start or wake while
       * copies fill the rest. Default 5.
       */
      e2bChatReserve: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      /** Longest a job may run. Default 120. */
      maxJobMinutes: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
      /** Largest compressed outputs one job copies back into its chat's machine. Default 100. */
      maxCopyBackMiB: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      /**
       * Where each job uploads its logs and outputs, as `s3://bucket/prefix`, under
       * `<environmentId>/<batchId>/<job>/`. The copy uploads with the AWS credentials its chat's
       * agent has. Without it, outputs come back only with copyBack.
       */
      outputsUri: Schema.optional(TrimmedNonEmptyString.check(Schema.isPattern(/^s3:\/\/[^/]+/))),
    }),
  ),
  /**
   * Modal box defaults. Present, with Modal credentials, only when on-demand Modal provisioning
   * is enabled. A box reserves `cpu` and `memoryMiB` and bursts to the limits; Modal bills the
   * larger of the reservation and the use, and may evict a box using more memory than it
   * reserved. A chat keeps the values it was frozen with.
   */
  modal: Schema.optional(
    Schema.Struct({
      /** From `scripts/cloud/build-modal-image.mjs`, built in `app`. */
      imageId: TrimmedNonEmptyString,
      /** Default `t3-cloud-chats`. */
      app: Schema.optional(TrimmedNonEmptyString),
      /** The Modal environment the app lives in, apart from other apps. Default the workspace's. */
      environment: Schema.optional(TrimmedNonEmptyString),
      /**
       * CIDRs allowed to reach a box's tunnel: the manager's egress. Absent, any address can,
       * and the box's bearer token is the only gate.
       */
      inboundCidrs: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
      /**
       * Default `gvisor`. A `vm` box can run Docker, but a vm box that can be snapshotted has only
       * its `memoryMiB` reservation as RAM, so it needs the memory it will use reserved.
       */
      runtime: Schema.optional(Schema.Literals(["gvisor", "vm"])),
      /** Default 0.125. */
      cpu: Schema.optional(Schema.Number.check(Schema.isGreaterThan(0))),
      /** Default 8. */
      cpuLimit: Schema.optional(Schema.Number.check(Schema.isGreaterThan(0))),
      /** Default 2048, about what a box running its T3 server and an agent uses, since memory above the reservation risks eviction. */
      memoryMiB: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
      /** Default 32768. */
      memoryLimitMiB: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
    }),
  ),
  /** Namespace Devbox defaults. Present only when on-demand Mac provisioning is enabled. */
  namespace: Schema.optional(
    Schema.Struct({
      size: TrimmedNonEmptyString,
      region: Schema.optional(TrimmedNonEmptyString),
      idleTimeoutMinutes: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
      ...Commands,
      artifacts: Schema.optional(Schema.Array(NamespaceArtifact)),
    }),
  ),
});
export type Provisioning = typeof Provisioning.Type;

export const EnvironmentControlConfig = Schema.Struct({
  e2bApiKey: TrimmedNonEmptyString,
  provisioning: Schema.optional(Provisioning),
  namespaceToken: Schema.optional(TrimmedNonEmptyString),
  modalTokenId: Schema.optional(TrimmedNonEmptyString),
  modalTokenSecret: Schema.optional(TrimmedNonEmptyString),
  broker: Schema.Struct({
    ...E2bIdentity.fields,
    url: TrimmedNonEmptyString,
    ingressKey: TrimmedNonEmptyString,
  }),
  targets: Schema.Array(Target),
});
export type EnvironmentControlConfig = typeof EnvironmentControlConfig.Type;
export type ManagedTarget = typeof Target.Type;
const decodeConfig = Schema.decodeUnknownSync(EnvironmentControlConfig);

export async function readConfig(path: string): Promise<EnvironmentControlConfig> {
  const config = decodeConfig(JSON.parse(await NodeFSP.readFile(path, "utf8")));
  const url = new URL(config.broker.url);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
    throw new Error("Controller requires a private HTTPS endpoint");
  if (
    new Set(config.targets.map((target) => target.environmentId)).size !== config.targets.length ||
    new Set(config.targets.map((target) => target.hostId)).size !== config.targets.length
  )
    throw new Error("Duplicate managed environment");
  for (const target of config.targets) {
    if (!/^[a-zA-Z0-9_-]+$/.test(target.hostId) || target.operatorToken.length < 32)
      throw new Error("Invalid controller identity");
  }
  for (const bundle of config.provisioning?.skills ?? []) {
    if (bundle.url !== undefined && (new URL(bundle.url).protocol !== "https:" || bundle.name))
      throw new Error("A skill bundle url must be HTTPS and publish a directory of skills");
  }
  for (const identity of [
    config.broker,
    ...config.targets.flatMap((target) =>
      target.machine.provider === "e2b" ? [target.machine] : [],
    ),
  ]) {
    if (!Object.keys(identity.metadata).length)
      throw new Error("Sandbox ownership metadata required");
  }
  return config;
}

const CONTROL_CONFIG_FILENAME = "environment-control.json";

const onDisk = async (path: string) => {
  try {
    await NodeFSP.access(path);
    return true;
  } catch {
    return false;
  }
};

/**
 * Where to read cloud control configuration, or `null` when it is not set up. Prefers the file
 * beside `settings.json`, then the owning T3 home, then the machine-level `~/.t3` file. An explicit
 * override is returned even when the file is missing: naming a path that does not exist is a
 * misconfiguration and has to fail loudly.
 */
function controlConfigCandidates(input: {
  readonly stateDir: string;
  readonly fallback?: string | undefined;
}): string[] {
  const fallback =
    input.fallback ?? NodePath.join(NodeOS.homedir(), ".t3", CONTROL_CONFIG_FILENAME);
  const paths = [NodePath.join(input.stateDir, CONTROL_CONFIG_FILENAME)];
  // `--home-dir ~/.t3/dev` stores sqlite in userdata/ but operators put the
  // pin next to the home, not inside userdata. Skipping this step made Dev
  // silently use Alpha's ~/.t3/environment-control.json.
  if (NodePath.basename(input.stateDir) === "userdata")
    paths.push(NodePath.join(NodePath.dirname(input.stateDir), CONTROL_CONFIG_FILENAME));
  paths.push(fallback);
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const path of paths) {
    const key = NodePath.normalize(path);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(path);
  }
  return unique;
}

export async function resolveControlConfigPath(input: {
  readonly explicit?: string | undefined;
  readonly stateDir: string;
  readonly fallback?: string | undefined;
  readonly exists?: (path: string) => Promise<boolean>;
}): Promise<string | null> {
  const explicit = input.explicit?.trim();
  if (explicit) return explicit;
  const exists = input.exists ?? onDisk;
  for (const path of controlConfigCandidates(input)) {
    if (await exists(path)) return path;
  }
  return null;
}
