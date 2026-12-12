// oxlint-disable effecttsgo/node-builtin-import -- immutable private inputs are captured at the filesystem and provider boundary.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import {
  DEFAULT_SERVER_SETTINGS,
  DurableProvisionRequest,
  defaultInstanceIdForDriver,
  EnvironmentProvisionInput,
  ProviderDriverKind,
  ProvisionFirstTurn,
  ProvisionProvider,
  ProvisionRequestConflict,
  ProvisionRequestId,
  type ServerSettings,
} from "@t3tools/contracts";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as Schema from "effect/Schema";
import { resolveNamespaceIdentity, namespaceMacImage } from "./namespaceAllocation.ts";
import {
  canonicalRepository,
  commandLine,
  isBackground,
  ProvisionRuntimeArtifact,
  type EnvironmentControlConfig,
  type PrepareCommand,
} from "./config.ts";
import { repositoryUrl } from "./driver.ts";
import { credentialDestinations } from "./credentialDestinations.ts";
import { BUILT_IN_DRIVERS } from "../provider/builtInDrivers.ts";
import { stripCodexRefreshToken } from "../provider/codexLoginCopy.ts";
import {
  credentialVariables,
  isForeignCredentialVariable,
  ProvisionRefused,
  type ProvisioningProviderProfile,
  type ProvisioningProviderProfiles,
} from "./ProvisioningProviderProfile.ts";
import { guestProviderInstallCommand } from "./guestProviderInstall.ts";
import { brokerTokenTtl } from "./remotePreparation.ts";

export const Sha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
export const GitRevision = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/));
const File = Schema.Struct({
  scope: Schema.Literals(["home", "workspace"]),
  destination: Schema.String,
  sha256: Sha256,
  contentsBase64: Schema.String,
});
const Preparation = Schema.Struct({
  requestId: EnvironmentProvisionInput.fields.requestId,
  root: Schema.String,
  repository: Schema.NullOr(
    Schema.Struct({
      url: Schema.String,
      revision: GitRevision,
      accessToken: Schema.optional(Schema.String),
    }),
  ),
  artifact: Schema.Struct({
    archivePath: Schema.String,
    sha256: Sha256,
    revision: GitRevision,
    entrypoint: Schema.String,
    install: Schema.optional(Schema.Literal("npm")),
  }),
  runtimeExecutable: Schema.String,
  port: Schema.Int,
  readinessTimeoutSeconds: Schema.Int,
  brokerTtl: Schema.String,
  prepareCommands: Schema.optional(Schema.Array(Schema.String)),
  prepareEnvironment: Schema.optional(
    Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })),
  ),
  providerInstall: Schema.optional(Schema.String),
  artifacts: Schema.optional(
    Schema.Array(
      Schema.Struct({ path: Schema.String, destination: Schema.String, sha256: Sha256 }),
    ),
  ),
  files: Schema.Array(File),
});
export const ProvisionPreparationManifest = Schema.Struct({
  input: EnvironmentProvisionInput,
  request: DurableProvisionRequest,
  preparation: Preparation,
  localArtifact: ProvisionRuntimeArtifact,
  egressAllow: Schema.Array(Schema.String),
  /**
   * The repository's warm base key at freeze time (`warmBaseKey`, or `spareKey`
   * on Namespace), for a request whose repository keeps one. Outside
   * `preparation`, so it is not part of the preparation's identity.
   */
  warmKey: Schema.optional(Sha256),
  /**
   * Home paths the instance engine leaves out of snapshots on top of its own table, from the
   * repository's `namespace.derivedHomePaths`. Outside `preparation`, like `warmKey`.
   */
  derivedHomePaths: Schema.optional(Schema.Array(Schema.String)),
  /**
   * The prepare commands an instance-engine template builder runs, when the repository marks some
   * `background`. Absent, it runs them all. Outside `preparation`: chats run every command.
   */
  buildPrepareCommands: Schema.optional(Schema.Array(Schema.String)),
  /**
   * Never stored: `withCurrentSetup` attaches it each time the manager prepares a chat. The guest
   * runs these in place of the frozen `prepareCommands` and `prepareEnvironment`, so a setup
   * change reaches chats that already exist without touching their identity.
   */
  setup: Schema.optional(
    Schema.Struct({
      commands: Schema.Array(Schema.String),
      environment: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })),
      unreadable: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
});
export type ProvisionPreparationManifest = typeof ProvisionPreparationManifest.Type;
const decodeManifest = Schema.decodeUnknownSync(
  Schema.fromJsonString(ProvisionPreparationManifest),
);
const decodeRuntime = Schema.decodeUnknownSync(Schema.fromJsonString(ProvisionRuntimeArtifact));
/**
 * The build a guest converges to: the runtime record when one was set, else
 * the identity artifact the manifest pins. `local` is what the manager stages,
 * `guest` is the same build as the guest script wants it, on the guest volume
 * under the manifest's naming scheme.
 */
export function desiredRuntime(
  manifest: ProvisionPreparationManifest,
  runtime: ProvisionRuntimeArtifact | null,
): {
  local: ProvisionRuntimeArtifact;
  guest: ProvisionPreparationManifest["preparation"]["artifact"];
} {
  const identity = manifest.preparation.artifact;
  if (!runtime) return { local: manifest.localArtifact, guest: identity };
  return {
    local: runtime,
    guest: {
      archivePath: `${NodePath.posix.dirname(identity.archivePath)}/t3-runtime-${runtime.sha256}.tar`,
      sha256: runtime.sha256,
      revision: runtime.revision,
      entrypoint: runtime.entrypoint,
      ...(runtime.install ? { install: runtime.install } : {}),
    },
  };
}
/**
 * What an instance-engine template is built from: the commands a builder runs, the artifacts
 * they consume, and the runtime it stages. Agent CLIs are left out, since every chat installs
 * its own. A chat adopts a template whatever its identity; only the current one is rebuilt.
 */
export interface MacTemplateIdentity {
  readonly key: string;
  readonly runtimeSha256: string;
}
const macTemplateKey = (
  commands: ReadonlyArray<string>,
  artifacts: ReadonlyArray<{ path: string; destination: string; sha256: string }>,
) =>
  provisionDigest(
    stableStringify({
      commands,
      artifacts: artifacts.map(({ path, destination, sha256 }) => ({ path, destination, sha256 })),
    }),
  );

/** The template a chat was frozen for, on the runtime it runs now. */
export function frozenMacTemplate(
  manifest: ProvisionPreparationManifest,
  runtime: ProvisionRuntimeArtifact | null,
): MacTemplateIdentity {
  return {
    key: macTemplateKey(
      manifest.buildPrepareCommands ?? manifest.preparation.prepareCommands ?? [],
      manifest.preparation.artifacts ?? [],
    ),
    runtimeSha256: desiredRuntime(manifest, runtime).local.sha256,
  };
}

/** The template a chat frozen now would get, or null when Macs cannot be provisioned. */
export function currentMacTemplate(
  config: EnvironmentControlConfig,
  repository: string | null,
): MacTemplateIdentity | null {
  const provisioning = config.provisioning;
  const runtime = configuredRuntimeArtifact(config, "namespace");
  if (!provisioning?.namespace || !runtime) return null;
  const setup = repository
    ? provisioning.repositories?.find(
        (entry) => canonicalRepository(entry.repository) === canonicalRepository(repository),
      )?.namespace
    : undefined;
  const commands: ReadonlyArray<PrepareCommand> =
    setup?.prepareCommands ?? provisioning.namespace.prepareCommands ?? [];
  return {
    key: macTemplateKey(
      commands.filter((entry) => !isBackground(entry)).map(commandLine),
      setup?.artifacts ?? provisioning.namespace.artifacts ?? [],
    ),
    runtimeSha256: runtime.sha256,
  };
}

type ProvisioningSettings = NonNullable<EnvironmentControlConfig["provisioning"]>;

/**
 * What an operator configured for a repository on a platform: a repository
 * entry replaces the platform default rather than adding to it.
 */
function configuredPrepareCommands(
  provisioning: ProvisioningSettings,
  repository: string | undefined,
  provider: EnvironmentProvisionInput["provider"],
): ReadonlyArray<PrepareCommand> {
  const entry = repository
    ? provisioning.repositories?.find(
        (candidate) =>
          canonicalRepository(candidate.repository) === canonicalRepository(repository),
      )
    : undefined;
  // A Modal box runs the E2B box's image, so it runs the repository's E2B setup too.
  return (
    entry?.[provider === "modal" ? "e2b" : provider]?.prepareCommands ??
    (provider === "namespace" ? provisioning.namespace?.prepareCommands : undefined) ??
    []
  );
}

/**
 * The commands that start `repository`'s services on a fresh boot of an E2B chat's disk, as
 * written: its background prepare commands. A copy of the chat's machine boots with no process
 * of the chat's running, and its checkout is already prepared, so it runs only these.
 */
export function serviceCommands(
  config: EnvironmentControlConfig,
  repository: string | null,
): ReadonlyArray<string> {
  if (!config.provisioning || repository === null) return [];
  return configuredPrepareCommands(config.provisioning, repository, "e2b").flatMap((entry) =>
    typeof entry !== "string" && entry.background === true ? [entry.command] : [],
  );
}

/** The files a checkout of `repository` receives: its entry's own list, else the global one. */
function configuredWorkspaceFiles(
  provisioning: ProvisioningSettings,
  repository: string | undefined,
) {
  const entry = repository
    ? provisioning.repositories?.find(
        (candidate) =>
          canonicalRepository(candidate.repository) === canonicalRepository(repository),
      )
    : undefined;
  return entry?.workspaceFiles ?? provisioning.workspaceFiles ?? [];
}

/**
 * The `shellEnvironment` variables `keep` accepts, read from their sources. A
 * source that cannot be read throws, or goes to `onUnreadable` when given.
 */
async function shellVariables(
  provisioning: ProvisioningSettings,
  keep: (name: string) => boolean,
  onUnreadable?: (name: string) => void,
) {
  const variables: Array<{ name: string; value: string }> = [];
  for (const variable of provisioning.shellEnvironment ?? []) {
    if (
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable.name) ||
      ["HOME", "T3CODE_HOME"].includes(variable.name)
    )
      throw new ProvisionRefused({
        reason: "unconfigured",
        message: "A configured environment variable would change the isolated home.",
      });
    if (!keep(variable.name)) continue;
    const read = NodeFSP.readFile(variable.source, "utf8");
    const value = onUnreadable
      ? await read.catch(() => {
          onUnreadable(variable.name);
          return undefined;
        })
      : await read;
    if (value !== undefined) variables.push({ name: variable.name, value: value.trim() });
  }
  return variables;
}

/**
 * A chat's manifest with the setup this manager is configured with now: its
 * repository's prepare commands, and the `shellEnvironment` without any agent
 * login, since setup is the project's and each agent gets its login through
 * its provider settings.
 */
export async function withCurrentSetup(
  config: EnvironmentControlConfig,
  manifest: ProvisionPreparationManifest,
): Promise<ProvisionPreparationManifest> {
  const provisioning = config.provisioning;
  if (!provisioning) return manifest;
  const { repository, provider } = manifest.input;
  // A source gone since the chat was made leaves its setup short one value, not its update stuck.
  const unreadable: Array<string> = [];
  const variables = await shellVariables(
    provisioning,
    (name) => !isForeignCredentialVariable([], name),
    (name) => void unreadable.push(name),
  );
  return {
    ...manifest,
    setup: {
      commands: configuredPrepareCommands(provisioning, repository, provider).map(commandLine),
      environment: variables,
      ...(unreadable.length ? { unreadable } : {}),
    },
  };
}

/**
 * The branch a box's checkout follows each time it opens: the requested one, or
 * `HEAD` for the default. A request that pinned an exact revision follows none.
 */
export function followedBranch(manifest: ProvisionPreparationManifest): string | undefined {
  const { repository, branch, sourceRevision } = manifest.input;
  return repository && !sourceRevision ? (branch ?? "HEAD") : undefined;
}
/** The build this manager currently pins for a provider's guests, or null when none is configured. */
export function configuredRuntimeArtifact(
  config: EnvironmentControlConfig,
  provider: ProvisionProvider,
): ProvisionRuntimeArtifact | null {
  return (
    config.provisioning?.runtimeArtifacts?.[provider === "namespace" ? "macos" : "linux"] ?? null
  );
}
/**
 * The cloud environments this configuration can provision. Each needs its pinned runtime; E2B also
 * needs its template and a Mac its Namespace defaults. Namespace credentials are checked when a
 * provision starts, since `nsc login` can supply them outside this file.
 */
export function provisionProviders(
  config: EnvironmentControlConfig,
): ReadonlyArray<ProvisionProvider> {
  return ProvisionProvider.literals.filter(
    (provider) =>
      configuredRuntimeArtifact(config, provider) !== null &&
      (provider === "e2b"
        ? Boolean(config.provisioning?.templateId)
        : provider === "modal"
          ? Boolean(config.modalTokenId && config.modalTokenSecret && config.provisioning?.modal)
          : config.provisioning?.namespace !== undefined),
  );
}
const decodeSettingsRecord = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown));
const decodeSettings = Schema.decodeUnknownSync(
  Schema.Struct({
    providerInstances: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)),
  }),
);
const decodeInput = Schema.decodeUnknownSync(EnvironmentProvisionInput);
/**
 * Where a guest keeps the runtime archive it uploads. Everything else lives under the preparation root.
 * A Namespace Mac wipes /tmp and the runner home on shutdown but keeps its Devbox volume, so only a
 * root on that volume lets a paused Mac resume. Every E2B box prepares at one fixed root, because a
 * warm snapshot's checkout carries absolute paths; the root is under home since E2B clears /tmp on cold boot.
 */
const guestVolume = { e2b: "/tmp", modal: "/tmp", namespace: "/Volumes/devbox" } as const;
/**
 * The instance engine's cache volume and its one root. Every Mac mounts the
 * repository's cache volume here and every chat prepares at the same root, so a
 * template a builder Mac sealed there is valid for every chat.
 */
const NAMESPACE_INSTANCE_MOUNT = "/Volumes/t3";
const E2B_ROOT = "/home/user/.t3-provision";
export const provisionDigest = (value: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");
/**
 * Hashes a file a chunk at a time. A runtime archive is about 150 MB, and
 * reading it whole held that much per concurrent provision and hashed it in
 * one synchronous call.
 */
export async function fileDigest(path: string) {
  const hash = NodeCrypto.createHash("sha256");
  for await (const chunk of NodeFS.createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}
const provisionInputLimit = 64 * 1024 * 1024;

/**
 * Where an agent CLI reads skills inside a provisioned environment, relative to its home directory.
 * Skills land in the home rather than the checkout, since a skill bundle committed by accident is
 * worse than a missing one.
 */
function skillRoot(kind: ProvisioningProviderProfile["kind"]): string {
  if (kind === "cursor") return ".cursor/skills";
  if (kind === "claudeAgent") return ".claude/skills";
  return ".codex/skills";
}

/**
 * The host settings a box's own server must follow, copied when the host prepares it. Only keys
 * that decide how the box starts or continues a turn belong here (`continuationPrompt`,
 * `startNewChatsInPotetoMode`); account choice and `autoResumeLimitedThreads` stay the host's, or a turn could
 * continue twice.
 */
const INHERITED_HOST_SETTING_KEYS = [
  "continuationPrompt",
  "startNewChatsInPotetoMode",
  "autoApproveFullAccessPrompts",
] as const satisfies ReadonlyArray<keyof ServerSettings>;

type InheritedHostSettings = Partial<
  Pick<ServerSettings, (typeof INHERITED_HOST_SETTING_KEYS)[number]>
>;

/** The inherited settings the host changed from their defaults; a box is born with the defaults anyway. */
export function inheritedHostSettings(host: ServerSettings): InheritedHostSettings {
  return Object.fromEntries(
    INHERITED_HOST_SETTING_KEYS.filter((key) => host[key] !== DEFAULT_SERVER_SETTINGS[key]).map(
      (key) => [key, host[key]],
    ),
  );
}

type ChildSettings = {
  providerInstances?: Record<string, ChildProviderInstanceSettings>;
  [key: string]: unknown;
};
type ChildProviderInstanceSettings = Record<string, unknown> & {
  config?: Record<string, unknown>;
  environment?: Array<{ name: string; value: string; sensitive?: boolean }>;
};

/**
 * The instance id a provisioned environment keys a driver's account by. An enabled driver already
 * contributes an implicit instance under this id, so an account keyed by the manager's slug would
 * leave that instance enabled with no credentials. The account takes the id the guest would have used.
 */
const guestInstanceId = (agentDriver: string) =>
  defaultInstanceIdForDriver(ProviderDriverKind.make(agentDriver));

function enableChildProvider(
  existing: string,
  profiles: ProvisioningProviderProfiles,
  homePath = "/home/user",
  devices = false,
  inherited: InheritedHostSettings = {},
): string {
  let settings: ChildSettings = {};
  try {
    const parsed = JSON.parse(existing);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      settings = parsed as ChildSettings;
    }
  } catch {}
  const providerInstances = settings.providerInstances ?? {};
  const accounts = profiles.map(({ kind: agentDriver, displayName, accountEmail }) => {
    const instanceId = guestInstanceId(agentDriver);
    const existingInstance = providerInstances[instanceId] ?? {};
    const environment =
      agentDriver === "cursor"
        ? [
            ...(existingInstance.environment ?? []).filter(
              (variable) =>
                !["AGENT_CLI_CREDENTIAL_STORE", "CURSOR_CONFIG_DIR", "HOME"].includes(
                  variable.name,
                ),
            ),
            { name: "AGENT_CLI_CREDENTIAL_STORE", value: "file", sensitive: false },
            { name: "CURSOR_CONFIG_DIR", value: `${homePath}/.config/cursor`, sensitive: false },
            { name: "HOME", value: homePath, sensitive: false },
          ]
        : existingInstance.environment;
    return [
      instanceId,
      {
        ...existingInstance,
        driver: agentDriver,
        enabled: true,
        // Carried from the manager rather than left for the guest to discover:
        // a Claude guest authenticates with a bare OAuth token, which carries
        // no account profile, so no on-box probe could ever recover this name.
        ...(displayName ? { displayName } : {}),
        // Driver settings live under `config`; the contract drops them anywhere else.
        ...(agentDriver === "codex"
          ? {
              config: {
                ...existingInstance.config,
                homePath: `${homePath}/.codex`,
                shadowHomePath: "",
              },
            }
          : {}),
        // The guest's setup token cannot name its account either, and Limits
        // keys one account across machines by email.
        ...(accountEmail ? { config: { ...existingInstance.config, accountEmail } } : {}),
        ...(environment ? { environment } : {}),
      },
    ] as const;
  });
  const provisioned = new Set<string>(profiles.map(({ kind }) => kind));
  // Only the provisioned drivers' CLIs are installed here, so every other
  // driver's default instance offers an account no turn can run on.
  const unprovisioned = BUILT_IN_DRIVERS.flatMap(({ driverKind, metadata }) => {
    if (metadata.hasDefaultInstance === false || provisioned.has(driverKind)) return [];
    const instanceId = defaultInstanceIdForDriver(driverKind);
    return [[instanceId, { ...providerInstances[instanceId], driver: driverKind, enabled: false }]];
  });
  return `${JSON.stringify({
    ...settings,
    // Namespace children are macOS Macs used for iOS work; nobody opens
    // settings on a cloud Mac to flip device access on by hand.
    ...(devices ? { enableDeviceSupport: true, enableAgentDeviceAccess: true } : {}),
    ...inherited,
    // An upgrade restarts the guest's server; nobody is there to resume its runs by hand.
    continueThreadsAfterServerUpdate: true,
    providerInstances: {
      ...providerInstances,
      ...Object.fromEntries(unprovisioned),
      ...Object.fromEntries(accounts),
    },
  })}\n`;
}

function relativePath(path: string) {
  if (
    !path ||
    path.includes("\\") ||
    path.includes("\0") ||
    NodePath.posix.isAbsolute(path) ||
    path.split("/").some((part) => part === ".." || part === "." || !part)
  )
    throw new ProvisionRefused({
      reason: "unconfigured",
      message: "Provisioned files require a relative path within their destination.",
    });
  return path;
}
function file(scope: "home" | "workspace", destination: string, data: Uint8Array) {
  return {
    scope,
    destination: relativePath(destination),
    sha256: provisionDigest(data),
    contentsBase64: Buffer.from(data).toString("base64"),
  };
}
/**
 * Reads a file a home receives. Every Codex login goes out unable to refresh
 * (`stripCodexRefreshToken`). Codex rewrites `auth.json` in place, so a read
 * that catches it mid-write is retried, and a login that still cannot be
 * parsed is refused rather than handed on raw.
 */
export async function homeFileData(destination: string, read: () => Promise<Buffer>) {
  if (!credentialDestinations.codex.includes(relativePath(destination))) return await read();
  for (let attempt = 0; attempt < CODEX_LOGIN_READ_ATTEMPTS; attempt++) {
    if (attempt > 0) await NodeTimersPromises.setTimeout(CODEX_LOGIN_READ_RETRY_MS);
    const stripped = stripCodexRefreshToken((await read()).toString("utf8"));
    if (stripped !== undefined) return Buffer.from(stripped);
  }
  throw new ProvisionRefused({
    reason: "credentials",
    message: "A Codex login on this manager could not be read, so it was not copied. Try again.",
  });
}
const CODEX_LOGIN_READ_ATTEMPTS = 3;
const CODEX_LOGIN_READ_RETRY_MS = 100;
function submittedFiles(input: EnvironmentProvisionInput) {
  let size = 0;
  return (input.workspaceFiles ?? []).map((item) => {
    if (item.contentsBase64.length > Math.ceil(provisionInputLimit / 3) * 4)
      throw new ProvisionRefused({
        reason: "unsupported",
        message: "Provisioning input exceeds the 64 MiB file limit.",
      });
    const data = Buffer.from(item.contentsBase64, "base64");
    size += data.length;
    if (size > provisionInputLimit)
      throw new ProvisionRefused({
        reason: "unsupported",
        message: "Provisioning input exceeds the 64 MiB file limit.",
      });
    if (data.toString("base64") !== item.contentsBase64 || provisionDigest(data) !== item.sha256)
      throw new ProvisionRefused({
        reason: "unsupported",
        message: "A submitted provisioning file failed its content hash check.",
      });
    return file("workspace", item.destination, data);
  });
}

/**
 * Every file in a skill bundle, by path within it. A bundle lands in an environment that then holds
 * whatever it names, so a link out of the bundle is refused rather than resolved. A link that stays
 * inside it is carried as an ordinary file, the shape npm leaves behind in a skill with scripts.
 */
async function skillFiles(source: string, limit: { remaining: number }) {
  const collected: Array<{ path: string; data: Uint8Array }> = [];
  const root = await NodeFSP.realpath(source);
  const inside = (resolved: string) =>
    resolved === root || resolved.startsWith(`${root}${NodePath.sep}`);
  const add = async (absolute: string, relative: string) => {
    const data = await NodeFSP.readFile(absolute);
    limit.remaining -= data.length;
    if (limit.remaining < 0)
      throw new ProvisionRefused({
        reason: "unsupported",
        message: "Configured skill bundles exceed the 64 MiB file limit.",
      });
    collected.push({ path: relative, data });
  };
  const walk = async (directory: string, prefix: string) => {
    for (const entry of await NodeFSP.readdir(directory, { withFileTypes: true })) {
      const absolute = NodePath.join(directory, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        const resolved = await NodeFSP.realpath(absolute).catch(() => undefined);
        // A dangling link names nothing that could land in the environment.
        if (resolved === undefined) continue;
        if (!inside(resolved))
          throw new ProvisionRefused({
            reason: "unconfigured",
            message: `A configured skill bundle links outside itself at ${relative}.`,
          });
        // A link to a directory inside the bundle only repeats files this walk
        // already reaches, and can cycle.
        if ((await NodeFSP.stat(resolved)).isFile()) await add(resolved, relative);
        continue;
      }
      if (entry.isDirectory()) {
        // A skill is its prompts and scripts. Installed dependencies and Git
        // history are host-shaped and enormous next to that: one checked-in
        // node_modules turned a 850 KiB bundle into a 37 MiB one that every
        // cold start re-encoded, shipped, and wrote out file by file.
        if (entry.name === "node_modules" || entry.name === ".git") continue;
        await walk(absolute, relative);
        continue;
      }
      if (!entry.isFile()) continue;
      await add(absolute, relative);
    }
  };
  await walk(root, "");
  return collected;
}

async function privateDirectory(path: string) {
  await NodeFSP.mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await NodeFSP.lstat(path);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (stat.mode & 0o077) !== 0 ||
    stat.uid !== process.getuid?.()
  )
    throw new Error("Provisioning state directory must be private.");
}
async function privateRead(path: string) {
  const stat = await NodeFSP.lstat(path);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    (stat.mode & 0o077) !== 0 ||
    stat.uid !== process.getuid?.()
  )
    throw new Error("Provisioning state file must be private.");
  return await NodeFSP.readFile(path, "utf8");
}
/** `fill` creates the temporary file; the first complete, fsynced one wins `path`. */
export async function writeOnce(path: string, fill: (temporary: string) => Promise<void>) {
  const temporary = `${path}.${NodeCrypto.randomUUID()}.tmp`;
  try {
    await fill(temporary);
    const handle = await NodeFSP.open(temporary, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    await NodeFSP.link(temporary, path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    const directory = await NodeFSP.open(NodePath.dirname(path), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    await NodeFSP.rm(temporary, { force: true });
  }
}

/** Atomic replace for a mutable private record. */
export async function writeReplace(path: string, data: string) {
  const temporary = `${path}.${NodeCrypto.randomUUID()}.tmp`;
  const handle = await NodeFSP.open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await NodeFSP.rename(temporary, path);
  const directory = await NodeFSP.open(NodePath.dirname(path), "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

export interface ProvisionPreparationResolver {
  readonly template: (configured: string) => Promise<string>;
  readonly revision: (repository: string, branch?: string) => Promise<string>;
}

/** Digests of the files a repository's checkouts receive, which a prepared tree may have consumed. */
async function workspaceFileDigests(provisioning: ProvisioningSettings, repository: string) {
  const digests = [];
  for (const configured of configuredWorkspaceFiles(provisioning, repository))
    digests.push({
      destination: configured.destination,
      sha256: provisionDigest(await NodeFSP.readFile(configured.source)),
    });
  return digests;
}

/**
 * What a repository's warm E2B snapshot has on disk, or null when it keeps no warm base. Chat
 * freezes and warm base upkeep both key on this, so they cannot disagree about whether a base fits.
 * Home files are left out (credentials rotate, and sealing removes them), as are the revision and
 * branch and the provider CLI install, which each chat refetches or reruns.
 */
export async function warmBaseKey(
  config: EnvironmentControlConfig,
  repository: string,
  resolver: Pick<ProvisionPreparationResolver, "template">,
): Promise<string | null> {
  const provisioning = config.provisioning;
  const runtime = configuredRuntimeArtifact(config, "e2b");
  if (!provisioning?.templateId || !runtime || provisioning.warmBaseRefreshHours === 0) return null;
  const setup = provisioning.repositories?.find(
    (entry) => canonicalRepository(entry.repository) === canonicalRepository(repository),
  )?.e2b;
  const prepareCommands = setup?.prepareCommands ?? [];
  if (setup?.warm !== true || prepareCommands.length === 0) return null;
  return provisionDigest(
    stableStringify({
      version: 1,
      repository: repositoryUrl(repository),
      templateId: await resolver.template(provisioning.templateId),
      runtime: runtime.sha256,
      root: E2B_ROOT,
      prepareCommands,
      egressAllow: provisioning.egressAllow ?? [],
      workspaceFiles: await workspaceFileDigests(provisioning, repository),
    }),
  );
}

/** What a Namespace request asks the provider for, which a spare's Devbox must already be. */
async function namespaceMachine(config: EnvironmentControlConfig) {
  const namespace = config.provisioning?.namespace;
  if (!namespace)
    throw new ProvisionRefused({
      reason: "unconfigured",
      message: "Configure Namespace before provisioning.",
    });
  return {
    ...(await resolveNamespaceIdentity(config.namespaceToken)),
    size: namespace.size,
    region: namespace.region ?? "iad",
    image: namespaceMacImage,
    idleTimeoutMinutes: namespace.idleTimeoutMinutes ?? 360,
  };
}

/**
 * What a repository's Namespace spare is and has on disk, or null when the
 * repository keeps no spare. The counterpart of `warmBaseKey`, leaving out the
 * same things. It adds the machine, because a chat adopts the spare's Devbox
 * as created, and the artifacts its prepare commands consume.
 */
export async function spareKey(
  config: EnvironmentControlConfig,
  repository: string,
): Promise<string | null> {
  const provisioning = config.provisioning;
  const runtime = configuredRuntimeArtifact(config, "namespace");
  if (!provisioning?.namespace || !runtime || provisioning.warmBaseRefreshHours === 0) return null;
  const setup = provisioning.repositories?.find(
    (entry) => canonicalRepository(entry.repository) === canonicalRepository(repository),
  )?.namespace;
  const prepareCommands = (
    setup?.prepareCommands ??
    provisioning.namespace.prepareCommands ??
    []
  ).map(commandLine);
  if (setup?.spare !== true || prepareCommands.length === 0) return null;
  return provisionDigest(
    stableStringify({
      version: 1,
      repository: repositoryUrl(repository),
      machine: await namespaceMachine(config),
      runtime: runtime.sha256,
      prepareCommands,
      artifacts: setup.artifacts ?? provisioning.namespace.artifacts ?? [],
      workspaceFiles: await workspaceFileDigests(provisioning, repository),
    }),
  );
}

/** The first complete, fsynced manifest wins across manager processes. Retries never reread mutable config. */
const FIRST_TURN_SUFFIX = ".first-turn.json";
const isProvisionRequestId = Schema.is(ProvisionRequestId);
const decodeFirstTurn = Schema.decodeUnknownSync(Schema.fromJsonString(ProvisionFirstTurn));

/**
 * Takes the chat's first message out of a request. The frozen request and manifest keep only its
 * digest, so the message can be deleted once it is settled without changing the request.
 */
function splitFirstTurn(decoded: EnvironmentProvisionInput) {
  const chat = decoded.chat;
  if (chat?.firstTurn === undefined)
    return { input: decoded, firstTurn: undefined, firstTurnSha256: undefined };
  return {
    input: { ...decoded, chat: { threadId: chat.threadId } },
    firstTurn: chat.firstTurn,
    firstTurnSha256: provisionDigest(stableStringify(chat.firstTurn)),
  };
}

export function makeProvisionPreparationStore(stateDir: string) {
  const directory = NodePath.join(stateDir, "provisioning");
  const manifestPath = (id: ProvisionRequestId) => NodePath.join(directory, `${id}.json`);
  const runtimePath = (id: ProvisionRequestId) => NodePath.join(directory, `${id}.runtime.json`);
  const firstTurnPath = (id: ProvisionRequestId) =>
    NodePath.join(directory, `${id}${FIRST_TURN_SUFFIX}`);
  /** Copies a configured artifact into the store so a later config edit cannot change what a guest receives. */
  const storeArtifact = async (artifact: ProvisionRuntimeArtifact) => {
    relativePath(artifact.entrypoint);
    const artifactPath = NodePath.join(directory, `${artifact.sha256}.tar`);
    const stored = await fileDigest(artifactPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (stored === null)
      await writeOnce(artifactPath, async (temporary) => {
        await NodeFSP.copyFile(artifact.path, temporary, NodeFSP.constants.COPYFILE_EXCL);
        await NodeFSP.chmod(temporary, 0o600);
        if ((await fileDigest(temporary)) !== artifact.sha256)
          throw new ProvisionRefused({
            reason: "unconfigured",
            message: "The configured runtime artifact failed its content hash check.",
          });
      });
    else if (stored !== artifact.sha256) throw new Error("Stored runtime artifact changed.");
    return { ...artifact, path: artifactPath };
  };
  const load = async (id: ProvisionRequestId): Promise<ProvisionPreparationManifest> => {
    const manifest = decodeManifest(await privateRead(manifestPath(id)));
    if (
      manifest.request.preparationHash !==
      provisionDigest(
        stableStringify({ preparation: manifest.preparation, egressAllow: manifest.egressAllow }),
      )
    )
      throw new Error("Stored preparation manifest changed.");
    return manifest;
  };
  return {
    load,
    /** The chat's first message, while the host still owes it to the box; null once settled. */
    readFirstTurn: async (manifest: ProvisionPreparationManifest) => {
      const sha256 = manifest.request.chat?.firstTurnSha256;
      if (sha256 === undefined) return null;
      const raw = await privateRead(firstTurnPath(manifest.request.requestId)).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        },
      );
      if (raw === null) return null;
      const turn = decodeFirstTurn(raw);
      return provisionDigest(stableStringify(turn)) === sha256 ? turn : null;
    },
    /** Deletes the first message once the host has started or given up on it. */
    forgetFirstTurn: (id: ProvisionRequestId) => NodeFSP.rm(firstTurnPath(id), { force: true }),
    listFirstTurns: async (): Promise<ReadonlyArray<ProvisionRequestId>> => {
      const names = await NodeFSP.readdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      return names.flatMap((name) => {
        const id = name.endsWith(FIRST_TURN_SUFFIX)
          ? name.slice(0, -FIRST_TURN_SUFFIX.length)
          : null;
        return id !== null && isProvisionRequestId(id) ? [id] : [];
      });
    },
    readRuntime: async (id: ProvisionRequestId): Promise<ProvisionRuntimeArtifact | null> => {
      const raw = await privateRead(runtimePath(id)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      return raw === null ? null : decodeRuntime(raw);
    },
    setRuntime: async (
      id: ProvisionRequestId,
      artifact: ProvisionRuntimeArtifact,
    ): Promise<ProvisionRuntimeArtifact> => {
      await load(id);
      const stored = await storeArtifact(artifact);
      await writeReplace(runtimePath(id), stableStringify(stored));
      return stored;
    },
    freeze: async (
      rawInput: EnvironmentProvisionInput,
      config: EnvironmentControlConfig,
      resolver: ProvisionPreparationResolver,
      /**
       * The accounts a new request runs. A function is called only when the request is new: a
       * retry of an accepted request keeps the accounts it froze, whatever routing says now.
       */
      profilesFor: ProvisioningProviderProfiles | (() => Promise<ProvisioningProviderProfiles>),
      /**
       * The warm snapshot a new E2B chat starts from, by canonical repository and
       * warm key, or null to start cold. A warm base's own build passes none.
       */
      warmTemplate?: (repository: string, key: string) => Promise<string | null>,
      /**
       * The spare a new Namespace chat may claim, by canonical repository and
       * spare key, and the claim itself, which only one chat wins. A spare's
       * own build passes none.
       */
      spares?: {
        readonly select: (repository: string, key: string) => Promise<ProvisionRequestId | null>;
        readonly claim: (spare: ProvisionRequestId, chat: ProvisionRequestId) => Promise<boolean>;
      },
      /** The host's chat settings the box's server follows, frozen into its `settings.json`. */
      inherited?: InheritedHostSettings,
    ): Promise<ProvisionPreparationManifest> => {
      const { input, firstTurn, firstTurnSha256 } = splitFirstTurn(decodeInput(rawInput));
      const sameRequest = (saved: ProvisionPreparationManifest) =>
        stableStringify(saved.input) === stableStringify(input) &&
        saved.request.chat?.firstTurnSha256 === firstTurnSha256;
      const submitted = submittedFiles(input);
      await privateDirectory(directory);
      const existing = await load(input.requestId).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (existing) {
        if (!sameRequest(existing))
          throw new ProvisionRequestConflict({ requestId: input.requestId });
        return existing;
      }
      if (firstTurn !== undefined && firstTurnSha256 !== undefined)
        await writeReplace(firstTurnPath(input.requestId), stableStringify(firstTurn));
      const profiles = typeof profilesFor === "function" ? await profilesFor() : profilesFor;
      const provisioning = config.provisioning;
      const artifact = configuredRuntimeArtifact(config, input.provider);
      if (!provisioning || !artifact)
        throw new ProvisionRefused({
          reason: "unconfigured",
          message:
            "Configure a pinned runtime artifact for this cloud platform before provisioning.",
        });
      if (input.sourceRevision && !input.repository)
        throw new ProvisionRefused({
          reason: "unsupported",
          message: "An exact source revision requires a repository.",
        });
      const repository = input.repository
        ? {
            url: repositoryUrl(input.repository),
            revision:
              input.sourceRevision ?? (await resolver.revision(input.repository, input.branch)),
            ...(provisioning.githubToken ? { accessToken: provisioning.githubToken } : {}),
          }
        : null;
      const repositoryEngine = input.repository
        ? provisioning.repositories?.find(
            (entry) =>
              canonicalRepository(entry.repository) === canonicalRepository(input.repository!),
          )?.namespace?.engine
        : undefined;
      const instanceEngine = input.provider === "namespace" && repositoryEngine === "instance";
      const volume = instanceEngine ? NAMESPACE_INSTANCE_MOUNT : guestVolume[input.provider];
      let warmKey: string | null = null;
      // A chat that claims a spare becomes the owner of its Devbox and prepares where the spare was built,
      // since its tree carries absolute paths. Claimed before anything is derived from the root; a freeze
      // that fails after this leaves the claim to the upkeep, which disposes a spare whose chat never starts.
      let spare: ProvisionRequestId | null = null;
      if (input.provider === "namespace" && input.repository && !instanceEngine) {
        warmKey = await spareKey(config, input.repository);
        const candidate =
          warmKey && spares
            ? await spares.select(canonicalRepository(input.repository), warmKey)
            : null;
        if (candidate && spares && (await spares.claim(candidate, input.requestId)))
          spare = candidate;
      }
      // A Modal box is built from the E2B template's image, home and all.
      const root =
        input.provider === "e2b" || input.provider === "modal"
          ? E2B_ROOT
          : instanceEngine
            ? `${volume}/root`
            : `${volume}/t3-provision/${spare ?? input.requestId}`;
      const localArtifact = await storeArtifact(artifact);
      let files: Array<typeof File.Type> = [...submitted];
      for (const scope of ["home", "workspace"] as const) {
        for (const configured of scope === "home"
          ? (provisioning.homeFiles ?? [])
          : configuredWorkspaceFiles(provisioning, input.repository)) {
          const read = () => NodeFSP.readFile(configured.source);
          files.push(
            file(
              scope,
              configured.destination,
              scope === "home" ? await homeFileData(configured.destination, read) : await read(),
            ),
          );
        }
      }
      const skillLimit = { remaining: provisionInputLimit };
      for (const skill of provisioning.skills ?? []) {
        const skillRoots = new Set(
          profiles
            .filter(({ kind }) => !skill.agents || skill.agents.includes(kind))
            .map(({ kind }) => skillRoot(kind)),
        );
        if (skillRoots.size === 0) continue;
        // A url bundle exists once the manager first downloads it; until then
        // a chat starts without it rather than failing.
        if (skill.url && !(await NodeFSP.stat(skill.source).catch(() => undefined))) continue;
        const prefix = skill.name ? `${relativePath(skill.name)}/` : "";
        for (const entry of await skillFiles(skill.source, skillLimit)) {
          for (const root of skillRoots)
            files.push(file("home", `${root}/${prefix}${entry.path}`, entry.data));
        }
      }
      // A configured home file never decides which login a provisioned account uses. A CLI handed a stale
      // credentials file prefers it over the token and fails the turn, so the resolved credential replaces
      // every copy of it, including ones a file credential does not itself write, which a guest on
      // another platform would read first.
      const replaced = new Set(profiles.flatMap(({ kind }) => credentialDestinations[kind]));
      files = files.filter((item) => !(item.scope === "home" && replaced.has(item.destination)));
      for (const profile of profiles) {
        if (profile.credential.kind !== "file") continue;
        const { source } = profile.credential;
        const destination = profile.credential.destination;
        const credential = await homeFileData(destination, () =>
          NodeFSP.readFile(source).catch(() => {
            throw new ProvisionRefused({
              reason: "credentials",
              message: "The selected provider account has no credentials on this manager.",
            });
          }),
        );
        files.push(file("home", destination, credential));
      }
      const settingsPath = ".t3/userdata/settings.json";
      const settingsIndex = files.findIndex(
        (item) => item.scope === "home" && item.destination === settingsPath,
      );
      const settings =
        settingsIndex === -1
          ? "{}"
          : Buffer.from(files[settingsIndex]!.contentsBase64, "base64").toString();
      if (settingsIndex !== -1) files.splice(settingsIndex, 1);
      // Environment entries reach the provider's child process without shell interpolation.
      const configuredSettings: unknown = JSON.parse(
        enableChildProvider(
          settings,
          profiles,
          `${root}/home`,
          input.provider === "namespace",
          inherited,
        ),
      );
      const parsedSettings = decodeSettings(configuredSettings);
      const kinds = profiles.map(({ kind }) => kind);
      const environment = (
        await shellVariables(provisioning, (name) => !isForeignCredentialVariable(kinds, name))
      ).map((variable) => ({ ...variable, sensitive: true }));
      const accounts = profiles.map((profile) => {
        const credentials =
          profile.credential.kind === "environment"
            ? profile.environment
                .filter(
                  (variable): variable is typeof variable & { readonly value: string } =>
                    credentialVariables[profile.kind].includes(variable.name) &&
                    typeof variable.value === "string" &&
                    variable.value.trim() !== "",
                )
                // The guest cannot resolve references to the manager's secret store.
                .map(({ name, value, sensitive }) => ({ name, value, sensitive }))
            : [];
        const instanceId = guestInstanceId(profile.kind);
        return [
          instanceId,
          {
            ...parsedSettings.providerInstances[instanceId],
            environment: [
              ...environment.filter(
                ({ name }) =>
                  !isForeignCredentialVariable([profile.kind], name) &&
                  !credentials.some((c) => c.name === name),
              ),
              ...credentials,
              ...(profile.kind === "cursor"
                ? [{ name: "AGENT_CLI_CREDENTIAL_STORE", value: "file", sensitive: false }]
                : []),
            ],
          },
        ] as const;
      });
      const resultSettings = {
        ...decodeSettingsRecord(configuredSettings),
        ...parsedSettings,
        providerInstances: {
          ...parsedSettings.providerInstances,
          ...Object.fromEntries(accounts),
        },
      };
      files.push(file("home", settingsPath, Buffer.from(JSON.stringify(resultSettings))));
      if (provisioning.githubToken) {
        files.push(
          file(
            "home",
            ".config/gh/hosts.yml",
            Buffer.from(
              `github.com:\n    oauth_token: ${provisioning.githubToken}\n    git_protocol: https\n`,
            ),
          ),
        );
        files.push(
          file(
            "home",
            ".git-credentials",
            Buffer.from(
              `https://x-access-token:${encodeURIComponent(provisioning.githubToken)}@github.com\n`,
            ),
          ),
        );
        files.push(
          file(
            "home",
            ".gitconfig",
            Buffer.from(
              "[credential]\n\thelper = store\n[user]\n\tname = T3\n\temail = agent@t3.local\n" +
                '[url "https://github.com/"]\n\tinsteadOf = git@github.com:\n\tinsteadOf = ssh://git@github.com/\n',
            ),
          ),
        );
      }
      const destinations = new Set<string>();
      for (const item of files) {
        const destination = `${item.scope}:${item.destination}`;
        if (destinations.has(destination))
          throw new ProvisionRefused({
            reason: "unconfigured",
            message: "Provisioning files contain duplicate destinations.",
          });
        destinations.add(destination);
      }
      // A prepared environment has two halves. `build` is what the disk contains for anyone asking the
      // same thing (repository revision, runtime artifact, how it is started), so it is the identity a
      // prepared parent, snapshot or base image can be keyed on. The overlay below is what only this
      // request wants; it is why every request currently hashes differently and nothing can be shared yet.
      const repositoryEntry = input.repository
        ? provisioning.repositories?.find(
            (entry) =>
              canonicalRepository(entry.repository) === canonicalRepository(input.repository!),
          )
        : undefined;
      const configuredCommands = configuredPrepareCommands(
        provisioning,
        input.repository,
        input.provider,
      );
      const prepareCommands = configuredCommands.map(commandLine);
      // What a template builder runs: no chat, so none of the services one would use.
      const buildPrepareCommands = configuredCommands
        .filter((entry) => !isBackground(entry))
        .map(commandLine);
      // Identity only. The download URL Namespace signs for an artifact
      // expires long before this manifest stops being replayed, so each
      // convergence resolves one afresh.
      const artifacts =
        input.provider === "namespace"
          ? (repositoryEntry?.namespace?.artifacts ?? provisioning.namespace?.artifacts ?? [])
          : [];
      const providerInstall = profiles
        .flatMap(({ kind }) => guestProviderInstallCommand(kind) ?? [])
        .join(" && ");
      const build = {
        repository,
        artifact: {
          archivePath: `${volume}/t3-runtime-${artifact.sha256}.tar`,
          sha256: artifact.sha256,
          revision: artifact.revision,
          entrypoint: artifact.entrypoint,
          ...(artifact.install ? { install: artifact.install } : {}),
        },
        runtimeExecutable: artifact.runtimeExecutable,
        port: 3773,
        readinessTimeoutSeconds: 180,
        brokerTtl: brokerTokenTtl,
        // Part of `build`: a checkout nobody prepared is a different machine
        // from one that was, so two requests only match when these match.
        ...(prepareCommands.length ? { prepareCommands } : {}),
        ...(artifacts.length ? { artifacts } : {}),
        // Frozen with the accounts it installs CLIs for. A manifest from before
        // this field has none, and its runtime keeps deriving the one command
        // from the request's driver so its preparation identity never moves.
        ...(providerInstall ? { providerInstall } : {}),
      };
      const preparation = {
        ...build,
        requestId: input.requestId,
        root,
        files,
        // The same values the providers get. Outside `build`: secrets are this
        // request's, not the machine's.
        ...(prepareCommands.length && environment.length
          ? { prepareEnvironment: environment.map(({ name, value }) => ({ name, value })) }
          : {}),
      };
      const common = {
        requestId: input.requestId,
        ...(input.retentionDeadline ? { retentionDeadline: input.retentionDeadline } : {}),
        // The account routing chose, which the input only hinted at. The
        // lease, the sandbox's metadata, and discovery all read it from here.
        providerInstanceId: profiles[0].instanceId,
        companionInstanceIds: profiles.slice(1).map(({ instanceId }) => instanceId),
        ...(input.agentDriver ? { agentDriver: input.agentDriver } : {}),
        ...(input.repository ? { repository: input.repository } : {}),
        ...(input.branch ? { branch: input.branch } : {}),
        ...(input.chat
          ? {
              chat: {
                threadId: input.chat.threadId,
                ...(firstTurnSha256 === undefined ? {} : { firstTurnSha256 }),
              },
            }
          : {}),
        sourceRevision: repository?.revision ?? null,
        preparationHash: provisionDigest(
          stableStringify({ preparation, egressAllow: provisioning.egressAllow ?? [] }),
        ),
        // Reusing a prepared environment means recognising that two requests
        // describe the same machine. Recorded now so that identity exists and
        // is observable; nothing keys off it yet.
        buildHash: provisionDigest(
          stableStringify({ build, egressAllow: provisioning.egressAllow ?? [] }),
        ),
      };
      let request: DurableProvisionRequest;
      if (input.provider === "e2b") {
        const configuredTemplate = provisioning.templateId;
        if (!configuredTemplate)
          throw new ProvisionRefused({
            reason: "unconfigured",
            message: "Configure an E2B template before provisioning.",
          });
        let resolved: Promise<string> | undefined;
        const template = () => (resolved ??= resolver.template(configuredTemplate));
        let warm: string | null = null;
        if (input.repository) {
          warmKey = await warmBaseKey(config, input.repository, { template });
          if (warmKey && warmTemplate)
            warm = await warmTemplate(canonicalRepository(input.repository), warmKey);
        }
        request = {
          ...common,
          provider: "e2b",
          ...(warm
            ? { templateId: warm, strategy: "direct" as const }
            : { templateId: await template(), strategy: "fork" as const }),
        };
      } else if (input.provider === "modal") {
        const modal = provisioning.modal;
        if (!modal || !config.modalTokenId || !config.modalTokenSecret)
          throw new ProvisionRefused({
            reason: "unconfigured",
            message: "Configure Modal credentials and a Modal image before provisioning.",
          });
        request = {
          ...common,
          provider: "modal",
          app: modal.app ?? "t3-cloud-chats",
          ...(modal.environment ? { environment: modal.environment } : {}),
          ...(modal.inboundCidrs?.length ? { inboundCidrs: modal.inboundCidrs } : {}),
          imageId: modal.imageId,
          ...(modal.runtime === "vm" ? { runtime: "vm" as const } : {}),
          sizing: {
            cpu: modal.cpu ?? 0.125,
            cpuLimit: modal.cpuLimit ?? 8,
            memoryMiB: modal.memoryMiB ?? 2048,
            memoryLimitMiB: modal.memoryLimitMiB ?? 32_768,
          },
        };
      } else {
        request = {
          ...common,
          provider: "namespace",
          ...(await namespaceMachine(config)),
          ...(spare ? { devboxName: `t3-${spare}` } : {}),
          ...(instanceEngine ? { engine: "instance" as const } : {}),
        };
      }
      const manifest: ProvisionPreparationManifest = {
        input,
        request,
        preparation,
        localArtifact,
        egressAllow: provisioning.egressAllow ?? [],
        ...(warmKey ? { warmKey } : {}),
        ...(instanceEngine && repositoryEntry?.namespace?.derivedHomePaths?.length
          ? { derivedHomePaths: repositoryEntry.namespace.derivedHomePaths }
          : {}),
        ...(instanceEngine && buildPrepareCommands.length !== prepareCommands.length
          ? { buildPrepareCommands }
          : {}),
      };
      await writeOnce(manifestPath(input.requestId), (temporary) =>
        NodeFSP.writeFile(temporary, stableStringify(manifest), { flag: "wx", mode: 0o600 }),
      );
      const saved = await load(input.requestId);
      if (!sameRequest(saved)) throw new ProvisionRequestConflict({ requestId: input.requestId });
      return saved;
    },
  };
}
