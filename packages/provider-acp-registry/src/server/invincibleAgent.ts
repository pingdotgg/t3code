/**
 * Invincible-Agent beside the ACP Registry's agents (FORK.md, 11.): npm installs the version and
 * tarball a release pins into a folder of its own. Its page updates it to npm's newest version,
 * which the server then runs until a release moves the pin. Its keys are its environment's.
 */
import {
  ProviderDriverKind,
  type AcpRegistrySearchAgent,
  type AcpRegistrySearchResult,
  type ServerProvider,
} from "@t3tools/contracts";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import {
  createProviderVersionAdvisory,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { resolveSpawnCommand, SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { AcpRegistrySettings } from "../settings.ts";
// Types alone: AcpRegistrySupport builds its catalog with this file, and passes its error in.
import type * as AcpRegistrySupport from "./AcpRegistrySupport.ts";

export const INVINCIBLE_AGENT_ID = "invincible-agent";
const PACKAGE_NAME = "invincible-agent";
/** The npm version every server of a release installs; only a reviewed change moves it. */
export const INVINCIBLE_AGENT_VERSION = "0.4.0";
/**
 * That version's tarball as the npm registry gives it (`dist.integrity`): npm checks the tarball
 * against the registry's, and the install against this.
 */
export const INVINCIBLE_AGENT_INTEGRITY =
  "sha512-UWkKTUzsXL6c7mIk5mLSqJ4MQ+acuGeAClNEHiYU9FLHBZw2Y/YPqMrLiNk6juHQXnJ5MsVYUB1MJw2xviIg4Q==";
const DRIVER_KIND = ProviderDriverKind.make("acpRegistry");
// The public registry's, whatever registry the server's npm uses: a mirror that hasn't the newest
// version yet fails its Update with npm's error, which is accepted (the owner's, 8 Dec).
const NPM_LATEST_URL = `https://registry.npmjs.org/${PACKAGE_NAME}/latest`;
const LATEST_TIMEOUT = "4 seconds";
// As the server keeps other agents' latest versions: an hour once found, a minute after a miss.
const LATEST_FOUND_TTL_MS = 60 * 60 * 1_000;
const LATEST_MISSING_TTL_MS = 60 * 1_000;
/** The version a server runs in place of its release's pin, in the agent's folder. */
const CHOICE_FILE = "chosen.json";
/** The version a server ran before its last switch, which no clean-up removes until the next. */
const PREVIOUS_FILE = "previous.json";
// A version also names its folder and npm's spec, so the registry's answer must be a plain one.
const PLAIN_VERSION = /^\d+\.\d+\.\d+$/u;
const REPOSITORY = "https://github.com/amiriteorg/invincible-agent";
const NAME = "Invincible-Agent";
const AUTHORS = ["amiriteorg"];
const DESCRIPTION =
  "Invincible's own coding agent: it plans, edits, runs and checks its work until the task is done. API keys only, on any OpenAI- or Anthropic-compatible endpoint.";
const MODEL_VARIABLE = "INVINCIBLE_AGENT_MODEL";
const INSTALL_TIMEOUT = "20 minutes";
const VERSION_TIMEOUT = "30 seconds";
const INITIALIZE_TIMEOUT = "30 seconds";
// npm prints the actionable error last.
const MAX_ERROR_TAIL_CHARS = 1_000;
// Older clients omit the limit and check a reply against 20 agents, as the catalog's search does.
const DEFAULT_SEARCH_LIMIT = 20;

const SEARCH_AGENT: AcpRegistrySearchAgent = {
  id: INVINCIBLE_AGENT_ID,
  name: NAME,
  version: INVINCIBLE_AGENT_VERSION,
  description: DESCRIPTION,
  authors: AUTHORS,
  license: "Apache-2.0",
  website: null,
  repository: REPOSITORY,
  icon: null,
  // npm installs it, at the exact version and tarball the release pins.
  distribution: "npx",
  integrity: "registry",
};

interface Release {
  readonly version: string;
  readonly integrity: string;
}
const PIN: Release = { version: INVINCIBLE_AGENT_VERSION, integrity: INVINCIBLE_AGENT_INTEGRITY };
const isPlainRelease = (release: Release) =>
  PLAIN_VERSION.test(release.version) && release.integrity.startsWith("sha512-");
// A choice outlives the pin it was made under only while it is ahead: a release never downgrades it.
const isAheadOfPin = (release: Release) =>
  isPlainRelease(release) && compareSemverVersions(release.version, PIN.version) > 0;

const Receipt = Schema.Struct({ version: Schema.String, integrity: Schema.String });
const decodeReceipt = Schema.decodeUnknownOption(Schema.fromJsonString(Receipt));
const encodeReceipt = Schema.encodeSync(Schema.fromJsonString(Receipt));
// The version a server chose over its release's pin, kept as a receipt is.
const decodeChoice = decodeReceipt;
const encodeChoice = encodeReceipt;
const Previous = Schema.fromJsonString(Schema.Struct({ version: Schema.String }));
const decodePrevious = Schema.decodeUnknownOption(Previous);
const encodePrevious = Schema.encodeSync(Previous);
const NpmLatest = Schema.Struct({
  version: Schema.String,
  dist: Schema.Struct({ integrity: Schema.String }),
});
const encodeLaunchIdentity = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({ version: Schema.String, commandOverride: Schema.optionalKey(Schema.String) }),
  ),
);
const decodeManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ name: Schema.String, version: Schema.String })),
);
// What an install sends the copy before it counts: ACP's first request.
const INITIALIZE = new TextEncoder().encode(
  `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } })}\n`,
);
const decodeInitializeReply = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.Literal(1),
      result: Schema.Struct({
        agentInfo: Schema.Struct({ name: Schema.String, version: Schema.String }),
      }),
    }),
  ),
);
// npm writes the tarball it installed, and its integrity, in the prefix's hidden lockfile, also
// with package-lock off.
const decodeHiddenLockfile = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      packages: Schema.Record(
        Schema.String,
        Schema.Struct({ integrity: Schema.optionalKey(Schema.String) }),
      ),
    }),
  ),
);

function matches(query: string): boolean {
  const text = [INVINCIBLE_AGENT_ID, NAME, ...AUTHORS, DESCRIPTION].join(" ").toLowerCase();
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .filter((term) => term.length > 0)
    .every((term) => text.includes(term));
}

const isInvincibleAgent = (settings: AcpRegistrySettings) =>
  settings.source !== "local" && settings.agentId.trim() === INVINCIBLE_AGENT_ID;

/** What the driver takes from the catalog for an agent whose version the catalog manages. */
export interface ManagedAgentVersion {
  readonly maintenance: (options?: {
    readonly fresh?: boolean;
  }) => Effect.Effect<ProviderMaintenanceCapabilities>;
  readonly withVersionAdvisory: (provider: ServerProvider) => Effect.Effect<ServerProvider>;
}

export interface InvincibleAgentOptions {
  readonly toolsDir: string;
  readonly fail: (
    reason: AcpRegistrySupport.AcpRegistryErrorReason,
    detail: string,
    cause?: unknown,
  ) => AcpRegistrySupport.AcpRegistryError;
}

/** The catalog, with Invincible-Agent's id answered here and every other one left to it. */
export const withInvincibleAgent = Effect.fn("withInvincibleAgent")(function* (
  catalog: AcpRegistrySupport.AcpRegistryCatalog["Service"],
  options: InvincibleAgentOptions,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const hostEnvironment = yield* HostProcess.Environment;
  const executableResolver = yield* SpawnExecutableResolution;
  const { settings: hostSettings } = yield* ProviderHost.ProviderHost;
  const httpClient = yield* HttpClient.HttpClient;
  const installPermit = yield* Semaphore.make(1);
  // The versions running sessions started on, which no clean-up removes.
  const leases = yield* Ref.make<ReadonlyArray<string>>([]);
  const latestCache = yield* Ref.make<
    { readonly at: number; readonly release: Option.Option<Release> } | undefined
  >(undefined);
  // What the last lookup found, which a fresh maintenance read leaves: shown while checks are off.
  const lastFound = yield* Ref.make<
    { readonly at: number; readonly release: Option.Option<Release> } | undefined
  >(undefined);
  const { fail } = options;

  const agentDirectory = path.join(options.toolsDir, INVINCIBLE_AGENT_ID);
  const choicePath = path.join(agentDirectory, CHOICE_FILE);
  const previousPath = path.join(agentDirectory, PREVIOUS_FILE);
  const installRoot = (release: Release) => path.join(agentDirectory, release.version);
  const packageRoot = (prefix: string) => path.join(prefix, "node_modules", PACKAGE_NAME);
  const cliPath = (prefix: string) => path.join(packageRoot(prefix), "dist", "cli.js");

  const resolveExecutable = (command: string, environment: NodeJS.ProcessEnv) =>
    Effect.promise(async () => executableResolver(command, platform, environment));

  const requireModel = (environment: NodeJS.ProcessEnv) =>
    environment[MODEL_VARIABLE]?.trim()
      ? Effect.void
      : Effect.fail(
          fail(
            "agent_not_configured",
            `Invincible-Agent needs a model: set ${MODEL_VARIABLE} in this agent's environment variables. Add its endpoint's API key as a secret: DEEPSEEK_API_KEY, ANTHROPIC_API_KEY or GEMINI_API_KEY, or INVINCIBLE_AGENT_API_KEY with INVINCIBLE_AGENT_BASE_URL for any OpenAI-compatible endpoint.`,
          ),
        );

  // npm installs it: an agent whose settings choose another distribution never runs, nor installs.
  const requireNpx = (settings: AcpRegistrySettings) =>
    settings.distribution === "auto" || settings.distribution === "npx"
      ? Effect.void
      : Effect.fail(
          fail(
            "agent_not_configured",
            `Invincible-Agent is installed with npm, so it can't use the ${settings.distribution} distribution this agent's settings choose: set it to auto or npx.`,
          ),
        );

  const run = Effect.fn("InvincibleAgent.run")(function* (
    command: string,
    args: ReadonlyArray<string>,
    env: NodeJS.ProcessEnv,
    timeout: Duration.Input,
  ) {
    const resolved = yield* resolveSpawnCommand(command, args, { env });
    return yield* Effect.gen(function* () {
      const child = yield* spawner.spawn(
        // In the agent's own folder: never a project's .npmrc.
        ChildProcess.make(resolved.command, resolved.args, {
          cwd: agentDirectory,
          env,
          shell: resolved.shell,
        }),
      );
      yield* Effect.addFinalizer(() => child.kill().pipe(Effect.ignore));
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          collectUint8StreamText({ stream: child.stdout, maxBytes: 64 * 1_024 }),
          child.stderr.pipe(
            Stream.decodeText(),
            Stream.runFold(
              () => "",
              (tail, text) => `${tail}${text}`.slice(-MAX_ERROR_TAIL_CHARS),
            ),
          ),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { stdout: stdout.text.trim(), stderr: stderr.trim(), exitCode: Number(exitCode) };
    }).pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () => Effect.fail(fail("install_failed", `Timed out running '${command}'.`)),
      }),
    );
  });

  // The copy started as the agent its sessions run, asked who it is; none if it doesn't answer.
  const initialize = Effect.fn("InvincibleAgent.initialize")(function* (
    node: string,
    cli: string,
    env: NodeJS.ProcessEnv,
  ) {
    const resolved = yield* resolveSpawnCommand(node, [cli, "acp"], { env });
    const reply = yield* Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(resolved.command, resolved.args, {
          cwd: agentDirectory,
          env,
          shell: resolved.shell,
          // Left open: an agent may end at its input's end before it answers.
          stdin: { stream: Stream.make(INITIALIZE), endOnDone: false },
        }),
      );
      yield* Effect.addFinalizer(() => child.kill().pipe(Effect.ignore));
      yield* Stream.runDrain(child.stderr).pipe(Effect.ignore, Effect.forkScoped);
      return yield* child.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.map((line) => decodeInitializeReply(line)),
        Stream.filter(Option.isSome),
        Stream.runHead,
      );
    }).pipe(Effect.scoped, Effect.timeoutOption(INITIALIZE_TIMEOUT));
    return Option.flatten(Option.flatten(reply)).pipe(Option.map(({ result }) => result.agentInfo));
  });

  const isInstalled = Effect.fn("InvincibleAgent.isInstalled")(function* (release: Release) {
    const receipt = yield* fileSystem
      .readFileString(path.join(installRoot(release), "installed.json"))
      .pipe(
        Effect.map(decodeReceipt),
        Effect.orElseSucceed(() => Option.none()),
      );
    if (
      Option.isNone(receipt) ||
      receipt.value.version !== release.version ||
      receipt.value.integrity !== release.integrity
    ) {
      return false;
    }
    return yield* fileSystem
      .exists(cliPath(installRoot(release)))
      .pipe(Effect.orElseSucceed(() => false));
  });

  /** The version this server runs: one its agent's page chose over this release's pin, or the pin. */
  const running = Effect.gen(function* () {
    const choice = yield* fileSystem.readFileString(choicePath).pipe(
      Effect.map(decodeChoice),
      Effect.orElseSucceed(() => Option.none()),
    );
    return Option.isSome(choice) && isAheadOfPin(choice.value)
      ? { version: choice.value.version, integrity: choice.value.integrity }
      : PIN;
  });

  // Each of these runs under the install permit.
  const write = (target: string, text: string) =>
    fileSystem
      .writeFileString(`${target}.tmp`, `${text}\n`)
      .pipe(Effect.andThen(fileSystem.rename(`${target}.tmp`, target)));
  const choose = Effect.fn("InvincibleAgent.choose")(function* (release: Release) {
    const before = yield* running;
    const ahead = isAheadOfPin(release);
    // What ran before stays a switch longer, should what replaced it not run as it did at install.
    // Recorded first: a switch stopped between the two writes then leaves only a record of the
    // version still running, never a switch nothing recorded.
    if (before.version !== (ahead ? release.version : PIN.version)) {
      yield* write(previousPath, encodePrevious({ version: before.version }));
    }
    yield* ahead
      ? write(choicePath, encodeChoice(release))
      : fileSystem.remove(choicePath, { force: true });
  });
  // What neither the pin, the version the server runs, the one it ran before nor a running session
  // needs: earlier releases' versions, older updates, and a choice a release's pin caught up with.
  const removeUnused = Effect.gen(function* () {
    const current = yield* running;
    const previous = yield* fileSystem.readFileString(previousPath).pipe(
      Effect.map(decodePrevious),
      Effect.orElseSucceed(() => Option.none()),
    );
    const kept = new Set([
      PIN.version,
      current.version,
      ...(yield* Ref.get(leases)),
      PREVIOUS_FILE,
    ]);
    if (Option.isSome(previous) && PLAIN_VERSION.test(previous.value.version)) {
      kept.add(previous.value.version);
    }
    if (current.version !== PIN.version) kept.add(CHOICE_FILE);
    const entries = yield* fileSystem
      .readDirectory(agentDirectory)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const entry of entries) {
      // A dot entry is an install still in its staging folder, or a choice being written.
      if (entry.startsWith(".") || entry.endsWith(".tmp") || kept.has(entry)) continue;
      yield* fileSystem
        .remove(path.join(agentDirectory, entry), { recursive: true, force: true })
        .pipe(Effect.ignore);
    }
  });

  // Installed in a folder of its own and moved into place whole, so a stopped install never looks
  // installed; the tarball must be the one expected, and its own --version must name its version.
  const install = Effect.fn("InvincibleAgent.install")(function* (
    release: Release,
    environment: NodeJS.ProcessEnv,
  ) {
    if (yield* isInstalled(release)) return;
    const npm = yield* resolveExecutable("npm", environment);
    if (npm === undefined) {
      return yield* fail(
        "runner_unavailable",
        "Invincible-Agent is installed with npm, which isn't on this server's PATH.",
      );
    }
    const node = yield* resolveExecutable("node", environment);
    if (node === undefined) {
      return yield* fail(
        "runner_unavailable",
        "Invincible-Agent runs on Node.js, which isn't on this server's PATH.",
      );
    }
    yield* fileSystem.makeDirectory(agentDirectory, { recursive: true });
    yield* Effect.acquireUseRelease(
      fileSystem.makeTempDirectory({ directory: agentDirectory, prefix: ".install-" }),
      (staging) =>
        Effect.gen(function* () {
          // A project install into the folder. A server started by npm has npm_config_* variables
          // that would point it elsewhere.
          const npmEnvironment = Object.fromEntries(
            Object.entries(environment).filter(
              ([key]) => !/^npm_config_(?:prefix|global|location)$/iu.test(key),
            ),
          );
          // npm keys its lockfile from a prefix's real path, so one reached through a symlink (as
          // macOS's temporary folders are) names the package by a path that climbs to the root.
          const prefix = yield* fileSystem.realPath(staging);
          // The published package carries its build, so no script of it or its dependencies runs.
          const installed = yield* run(
            npm,
            [
              "install",
              "--ignore-scripts",
              "--no-audit",
              "--no-fund",
              "--prefix",
              prefix,
              `${PACKAGE_NAME}@${release.version}`,
            ],
            npmEnvironment,
            INSTALL_TIMEOUT,
          );
          if (installed.exitCode !== 0) {
            // What npm printed goes in the cause only (docs/internals/02_effect-services.md, "Safe values").
            return yield* fail(
              "install_failed",
              `npm could not install Invincible-Agent ${release.version} (exit code ${installed.exitCode}).`,
              new Error(`npm install: ${installed.stderr}`),
            );
          }
          const manifest = yield* fileSystem
            .readFileString(path.join(packageRoot(staging), "package.json"))
            .pipe(
              Effect.map(decodeManifest),
              Effect.orElseSucceed(() => Option.none()),
            );
          if (
            Option.isNone(manifest) ||
            manifest.value.name !== PACKAGE_NAME ||
            manifest.value.version !== release.version
          ) {
            const found = Option.isSome(manifest)
              ? `${manifest.value.name} ${manifest.value.version}`
              : "no package";
            return yield* fail(
              "install_failed",
              `npm didn't install ${PACKAGE_NAME} ${release.version}.`,
              new Error(`npm installed ${found}`),
            );
          }
          const lockfile = yield* fileSystem
            .readFileString(path.join(staging, "node_modules", ".package-lock.json"))
            .pipe(
              Effect.map(decodeHiddenLockfile),
              Effect.orElseSucceed(() => Option.none()),
            );
          const integrity = Option.isSome(lockfile)
            ? lockfile.value.packages[`node_modules/${PACKAGE_NAME}`]?.integrity
            : undefined;
          if (integrity !== release.integrity) {
            return yield* fail(
              "install_failed",
              `npm installed ${PACKAGE_NAME} ${release.version} from a tarball other than the one expected.`,
              new Error(
                `npm's lockfile names integrity ${integrity ?? "none"}, expected ${release.integrity}`,
              ),
            );
          }
          const reported = yield* run(
            node,
            [cliPath(staging), "--version"],
            environment,
            VERSION_TIMEOUT,
          );
          if (reported.exitCode !== 0 || reported.stdout !== release.version) {
            return yield* fail(
              "install_failed",
              `The installed Invincible-Agent doesn't report version ${release.version} (exit code ${reported.exitCode}).`,
              new Error(`--version printed "${reported.stdout}": ${reported.stderr}`),
            );
          }
          // Started as its sessions start it, before anything switches to it.
          const agent = yield* initialize(node, cliPath(staging), environment);
          if (
            Option.isNone(agent) ||
            agent.value.name !== PACKAGE_NAME ||
            agent.value.version !== release.version
          ) {
            return yield* fail(
              "install_failed",
              `The installed Invincible-Agent ${release.version} didn't answer ACP's initialize as ${PACKAGE_NAME} ${release.version}.`,
              new Error(
                Option.isSome(agent)
                  ? `initialize answered ${agent.value.name} ${agent.value.version}`
                  : "no answer to initialize",
              ),
            );
          }
          yield* fileSystem.writeFileString(
            path.join(staging, "installed.json"),
            `${encodeReceipt(release)}\n`,
          );
          // A copy without a valid receipt is an install that stopped part way.
          yield* fileSystem.remove(installRoot(release), { recursive: true, force: true });
          yield* fileSystem.rename(staging, installRoot(release));
        }),
      (staging) => fileSystem.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore),
    );
  });
  const underInstallPermit = <A>(
    effect: Effect.Effect<A, AcpRegistrySupport.AcpRegistryError | PlatformError.PlatformError>,
  ) =>
    installPermit
      .withPermits(1)(effect)
      .pipe(
        Effect.catchTags({
          PlatformError: (cause) =>
            Effect.fail(fail("install_failed", "Could not install Invincible-Agent.", cause)),
        }),
      );
  // Installed with the server's own variables: an agent's hold its keys.
  const ensureInstalled = (release: Release) =>
    underInstallPermit(install(release, hostEnvironment).pipe(Effect.andThen(removeUnused)));

  const fetchLatest = Effect.gen(function* () {
    const latest = yield* httpClient
      .execute(
        HttpClientRequest.get(NPM_LATEST_URL).pipe(
          HttpClientRequest.setHeader("accept", "application/json"),
        ),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(NpmLatest)),
        Effect.timeoutOption(LATEST_TIMEOUT),
        Effect.orElseSucceed(() => Option.none()),
      );
    if (Option.isNone(latest)) return Option.none<Release>();
    const release = { version: latest.value.version, integrity: latest.value.dist.integrity };
    return isPlainRelease(release) ? Option.some(release) : Option.none<Release>();
  });
  /** npm's newest version, as the public registry's `latest` names it. */
  const latest = Effect.fn("InvincibleAgent.latest")(function* (fresh: boolean) {
    const now = yield* Clock.currentTimeMillis;
    const cached = yield* Ref.get(latestCache);
    if (
      !fresh &&
      cached !== undefined &&
      now - cached.at <
        (Option.isSome(cached.release) ? LATEST_FOUND_TTL_MS : LATEST_MISSING_TTL_MS)
    ) {
      return cached;
    }
    const found = { at: now, release: yield* fetchLatest };
    yield* Ref.set(latestCache, found);
    if (Option.isSome(found.release)) yield* Ref.set(lastFound, found);
    return found;
  });

  // The Update button: npm's newest version, which this server then runs in place of the pin. It
  // only moves forward; going back to the pin is Back's.
  const updateToLatest = Effect.fn("InvincibleAgent.updateToLatest")(function* (
    onProgress: (message: string) => Effect.Effect<void>,
  ) {
    const found = (yield* latest(true)).release;
    if (Option.isNone(found)) {
      return yield* fail(
        "registry_unavailable",
        "Could not find Invincible-Agent's newest version on the npm registry. Check this server's network connection and try again.",
      );
    }
    const current = yield* running;
    if (
      compareSemverVersions(found.value.version, current.version) <= 0 ||
      compareSemverVersions(found.value.version, PIN.version) <= 0
    ) {
      return yield* fail(
        "install_failed",
        `Invincible-Agent ${current.version} is already on the newest version.`,
      );
    }
    yield* onProgress(`Installing Invincible-Agent ${found.value.version}`);
    yield* underInstallPermit(
      install(found.value, hostEnvironment).pipe(
        Effect.andThen(choose(found.value)),
        Effect.andThen(removeUnused),
      ),
    );
  });
  // Back to the release's version: the only version a client may name.
  const backToPin = Effect.fn("InvincibleAgent.backToPin")(function* (
    version: string,
    onProgress: (message: string) => Effect.Effect<void>,
  ) {
    if (version !== PIN.version) {
      return yield* fail(
        "install_failed",
        `Invincible-Agent goes back only to the version this server's release installs, ${PIN.version}.`,
      );
    }
    yield* onProgress(`Installing Invincible-Agent ${PIN.version}`);
    yield* underInstallPermit(
      install(PIN, hostEnvironment).pipe(Effect.andThen(choose(PIN)), Effect.andThen(removeUnused)),
    );
  });
  const maintenance: ProviderMaintenanceCapabilities = {
    provider: DRIVER_KIND,
    packageName: null,
    update: null,
    lookupLatestVersion: latest(false).pipe(
      Effect.map(({ release }) => (Option.isSome(release) ? release.value.version : null)),
    ),
    latestVersionCacheKey: NPM_LATEST_URL,
    managedUpdate: { lockKey: INVINCIBLE_AGENT_ID, run: updateToLatest, installVersion: backToPin },
  };
  const withVersionAdvisory = Effect.fn("InvincibleAgent.withVersionAdvisory")(function* (
    provider: ServerProvider,
  ) {
    if (!provider.installed || provider.version === null) return provider;
    const checks = yield* hostSettings.get.pipe(
      Effect.map((settings) => settings.enableProviderUpdateChecks),
      Effect.orElseSucceed(() => true),
    );
    const found = checks ? yield* latest(false) : yield* Ref.get(lastFound);
    const advisory = createProviderVersionAdvisory({
      driver: provider.driver,
      currentVersion: provider.version,
      latestVersion:
        found !== undefined && Option.isSome(found.release) ? found.release.value.version : null,
      checkedAt:
        found === undefined
          ? provider.checkedAt
          : DateTime.formatIso(DateTime.makeUnsafe(found.at)),
      maintenanceCapabilities: maintenance,
    });
    return {
      ...provider,
      versionAdvisory:
        provider.version === PIN.version ? advisory : { ...advisory, releaseVersion: PIN.version },
    };
  });
  const managedVersion: NonNullable<
    AcpRegistrySupport.AcpRegistryCatalog["Service"]["managedVersion"]
  > = (settings) =>
    // An executable override runs a copy of the user's own, which nothing here updates.
    isInvincibleAgent(settings) &&
    !settings.commandPath.trim() &&
    (settings.distribution === "auto" || settings.distribution === "npx")
      ? {
          maintenance: (options) =>
            (options?.fresh ? Ref.set(latestCache, undefined) : Effect.void).pipe(
              Effect.as(maintenance),
            ),
          withVersionAdvisory,
        }
      : catalog.managedVersion?.(settings);

  const search: AcpRegistrySupport.AcpRegistryCatalog["Service"]["search"] = Effect.fn(
    "InvincibleAgent.search",
  )(function* (input) {
    // The pinned agent stands for the id, should the registry list one by it too.
    const others = (result: AcpRegistrySearchResult) =>
      result.agents.filter((agent) => agent.id !== INVINCIBLE_AGENT_ID);
    if (!matches(input.query) || (yield* resolveExecutable("npm", hostEnvironment)) === undefined) {
      return { agents: others(yield* catalog.search(input)) };
    }
    // Offered even while the registry can't be reached: nothing of it comes from there.
    const listed = yield* catalog.search(input).pipe(
      Effect.map(others),
      Effect.orElseSucceed((): ReadonlyArray<AcpRegistrySearchAgent> => []),
    );
    const offered = { ...SEARCH_AGENT, version: (yield* running).version };
    return { agents: [offered, ...listed].slice(0, input.limit ?? DEFAULT_SEARCH_LIMIT) };
  });

  const prepare: AcpRegistrySupport.AcpRegistryCatalog["Service"]["prepare"] = Effect.fn(
    "InvincibleAgent.prepare",
  )(function* (input) {
    if (input.agentId.trim() !== INVINCIBLE_AGENT_ID) return yield* catalog.prepare(input);
    const release = yield* running;
    yield* ensureInstalled(release);
    return {
      agentId: INVINCIBLE_AGENT_ID,
      version: release.version,
      distribution: "npx" as const,
      prepared: true as const,
    };
  });

  const inspect: AcpRegistrySupport.AcpRegistryCatalog["Service"]["inspect"] = Effect.fn(
    "InvincibleAgent.inspect",
  )(function* (settings, environment) {
    if (!isInvincibleAgent(settings)) return yield* catalog.inspect(settings, environment);
    yield* requireNpx(settings);
    const env = environment ?? hostEnvironment;
    yield* requireModel(env);
    const override = settings.commandPath.trim();
    const release = yield* running;
    // The settings' executable override runs in place of the installed copy, as for any agent.
    // A copy not yet installed is installed with the server's own npm and node (as `resolve`
    // installs it), and runs on the agent's node.
    const runners: ReadonlyArray<readonly [string, NodeJS.ProcessEnv]> = override
      ? [[override, env]]
      : (yield* isInstalled(release))
        ? [["node", env]]
        : [
            ["npm", hostEnvironment],
            ["node", hostEnvironment],
            ["node", env],
          ];
    for (const [runner, from] of runners) {
      if ((yield* resolveExecutable(runner, from)) === undefined) {
        return {
          status: "missing_runner",
          agentId: INVINCIBLE_AGENT_ID,
          version: release.version,
          distribution: "npx",
          runner,
        } as const;
      }
    }
    return {
      status: "ready",
      agentId: INVINCIBLE_AGENT_ID,
      version: override ? null : release.version,
      distribution: "npx",
      launchIdentity: encodeLaunchIdentity({
        version: release.version,
        ...(override ? { commandOverride: override } : {}),
      }),
      documentationUrl: REPOSITORY,
    } as const;
  });

  const resolve: AcpRegistrySupport.AcpRegistryCatalog["Service"]["resolve"] = Effect.fn(
    "InvincibleAgent.resolve",
  )(function* (settings, cwd, environment) {
    if (!isInvincibleAgent(settings)) return yield* catalog.resolve(settings, cwd, environment);
    yield* requireNpx(settings);
    const env = environment ?? hostEnvironment;
    yield* requireModel(env);
    const override = settings.commandPath.trim();
    // The session holds the version it starts on, so no update's clean-up removes it under it. The
    // wait for the permit stays interruptible: only choosing and leasing are, beneath it.
    const release = override
      ? undefined
      : yield* installPermit.withPermits(1)(
          Effect.acquireRelease(
            running.pipe(Effect.tap((held) => Ref.update(leases, (all) => [...all, held.version]))),
            (held) =>
              Ref.update(leases, (all) => {
                const at = all.indexOf(held.version);
                return all.filter((_, index) => index !== at);
              }),
          ),
        );
    if (release) yield* ensureInstalled(release);
    const command = yield* resolveExecutable(override || "node", env);
    if (command === undefined) {
      return yield* fail(
        "runner_unavailable",
        override
          ? `Invincible-Agent's executable '${override}' isn't on this agent's PATH.`
          : "Invincible-Agent runs on Node.js, which isn't on this agent's PATH.",
      );
    }
    return {
      distribution: "npx" as const,
      spawn: {
        command,
        args: release ? [cliPath(installRoot(release)), "acp"] : ["acp"],
        // Its launch says it is Invincible-Agent, override or not: a project's microVM route takes it (vmScope.ts).
        agent: INVINCIBLE_AGENT_ID,
        cwd,
        env,
      },
    };
  });

  const uninstallManagedBinary: AcpRegistrySupport.AcpRegistryCatalog["Service"]["uninstallManagedBinary"] =
    (input) => {
      if (input.agentId.trim() !== INVINCIBLE_AGENT_ID) {
        return catalog.uninstallManagedBinary(input);
      }
      const kept = { agentId: INVINCIBLE_AGENT_ID, removed: false };
      return hostSettings
        .withSnapshot((settings) => {
          const referenced = Object.values(settings.providerInstances).some((instance) => {
            const config = instance.config;
            return (
              instance.driver === "acpRegistry" &&
              typeof config === "object" &&
              config !== null &&
              (config as Record<string, unknown>).source !== "local" &&
              String((config as Record<string, unknown>).agentId ?? "").trim() ===
                INVINCIBLE_AGENT_ID
            );
          });
          if (referenced) return Effect.succeed(kept);
          // An install under way is someone preparing it: left alone, so nothing here waits on npm
          // while it holds the server's settings.
          return installPermit
            .withPermitsIfAvailable(1)(
              Effect.gen(function* () {
                const existed = yield* fileSystem.exists(agentDirectory);
                if (existed) yield* fileSystem.remove(agentDirectory, { recursive: true });
                return { agentId: INVINCIBLE_AGENT_ID, removed: existed };
              }),
            )
            .pipe(Effect.map(Option.getOrElse(() => kept)));
        })
        .pipe(
          Effect.mapError((cause) =>
            fail("install_failed", "Could not remove Invincible-Agent's install.", cause),
          ),
        );
    };

  return {
    ...catalog,
    search,
    prepare,
    inspect,
    resolve,
    uninstallManagedBinary,
    managedVersion,
  } satisfies AcpRegistrySupport.AcpRegistryCatalog["Service"];
});
