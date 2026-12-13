// oxlint-disable effecttsgo/node-builtin-import -- Profiles run as detached app processes that outlive this one.
import * as NodeChildProcess from "node:child_process";

import {
  DESKTOP_DEFAULT_PROFILE_ID,
  type DesktopProfile,
  type DesktopProfileCopySection,
  type DesktopProfileCreateInput,
  DesktopProfileOpenModeSchema,
  type DesktopProfilePreferencesInput,
  type DesktopProfilesState,
  type DesktopProfileUpdateInput,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as DesktopHomeOwner from "../backend/DesktopHomeOwner.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import { readChromiumLocalStorage } from "./chromiumLocalStorage.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import {
  type JoinPath,
  resolveDesktopBaseDir,
  resolveDesktopProfilesHome,
  resolveDesktopStateDir,
} from "./DesktopStatePaths.ts";
import * as DesktopUserData from "./DesktopUserData.ts";

export const PROFILE_LOCAL_STORAGE_SEED_FILE_NAME = "profile-local-storage-seed.json";

const REGISTRY_FILE_NAME = "profiles.json";
const DEFAULT_PROFILE_NAME = "Personal";
const DEFAULT_PROFILE_COLOR = "#8b5cf6";

// Provider accounts are shared: every profile starts with them, whatever else it copies.
const SHARED_SETTINGS_KEYS = [
  "providerInstances",
  "providerDisplayNamesMigrated",
  "secretProviders",
  "textGenerators",
  "usageLimitSources",
  "cloudSpeechCredentials",
  "sourceControlHosts",
  "offeredSourceControlProviders",
];
const SECTION_SETTINGS_KEYS: Record<Exclude<DesktopProfileCopySection, "rules">, string[]> = {
  models: [
    "defaultModelSelection",
    "fallbackModelSelection",
    "favorites",
    "providerModelPreferences",
    "textGenerationModelSelection",
    "sourceControlWriterModelSelection",
    "reviewGuideModelSelection",
    "speechPostProcessingModelSelection",
    "speechModelId",
  ],
  mcp: ["mcpServers", "mcpGatewayEnabled"],
  keybindings: [],
  appearance: ["defaultTheme", "defaultThemeSetAt", "defaultAppearance", "defaultAppearanceSetAt"],
};
// Project ids and this machine's identity belong to the source profile's own database.
const NEVER_COPIED_SETTINGS_KEYS = new Set([
  "projectSettingsOverrides",
  "projectScriptOverrides",
  "projectAutoPullOverrides",
  "projectAgentBrowserAccessOverrides",
  "previousWorktreesDirectories",
  "environmentName",
  "environmentIcon",
]);
// The server names each stored secret after the setting that references it; settings.json keeps
// only a redacted reference, so a copied setting needs its secrets beside it.
const SETTINGS_SECRET_PREFIXES: Record<string, ReadonlyArray<string>> = {
  providerInstances: ["provider-env-", "provider-config-"],
  textGenerators: ["text-generator-"],
  usageLimitSources: ["usage-limit-source-"],
  cloudSpeechCredentials: ["voice-cloud-"],
  sourceControlHosts: ["source-control-"],
  mcpServers: ["mcp-env-"],
  easDeviceHosts: ["device-host-"],
  simlockDeviceHosts: ["simlock-device-host-"],
};
// Carried even from scratch so a new profile skips onboarding and keeps the user's language.
const CARRIED_CLIENT_SETTINGS_KEYS = ["onboardingCompletedAt", "language"];
// The artwork atop the sidebar follows the profile a new one copies, whatever sections it takes.
const COPIED_CLIENT_SETTINGS_KEYS = ["environmentIdentificationMode"];
const APPEARANCE_LOCAL_STORAGE_KEYS = [
  "t3code:theme",
  "t3code:themes:v1",
  "t3code:theme-halves:v1",
  "t3code:theme-follow-system",
  "t3code:theme-appearance-mode",
  "t3code:typography-advanced",
];

const ProfileRecord = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  color: Schema.String,
  createdAt: Schema.String,
});
type ProfileRecord = typeof ProfileRecord.Type;

const Registry = Schema.Struct({
  profiles: Schema.Array(ProfileRecord),
  mobileProfileId: Schema.String,
  startupProfileId: Schema.String,
  openMode: DesktopProfileOpenModeSchema,
});
type Registry = typeof Registry.Type;

// Files from before the preferences existed lack them; an odd one must not reset the profile list.
const RegistryFile = Schema.Struct({
  ...Registry.fields,
  startupProfileId: Schema.optionalKey(Schema.String),
  openMode: Schema.optionalKey(Schema.String),
});
const decodeRegistryFile = Schema.decodeUnknownOption(Schema.fromJsonString(RegistryFile));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
// The server accepts comments and trailing commas in its settings files, so read them the same way.
const JsonObject = fromLenientJson(Schema.Record(Schema.String, Schema.Unknown));
const decodeJsonObject = Schema.decodeUnknownOption(JsonObject);
const decodeJsonObjectEffect = Schema.decodeUnknownEffect(JsonObject);

const ORIGINAL_PROFILE_RECORD: ProfileRecord = {
  id: DESKTOP_DEFAULT_PROFILE_ID,
  name: DEFAULT_PROFILE_NAME,
  color: DEFAULT_PROFILE_COLOR,
  createdAt: "1970-01-01T00:00:00.000Z",
};

// Marks a process whose profile was picked for it; a start without it or T3CODE_PROFILE is the
// user's own and opens the startup profile.
const PROFILE_CHOSEN_ENV = "T3CODE_PROFILE_CHOSEN";
// The pid of a process that keeps its window until this profile's window shows.
const SWITCH_FROM_ENV = "T3CODE_PROFILE_SWITCH_FROM";
const SWITCH_TIMEOUT = Duration.seconds(60);

function normalizeRegistry(file: typeof RegistryFile.Type): Registry {
  const profiles = file.profiles.some((profile) => profile.id === DESKTOP_DEFAULT_PROFILE_ID)
    ? file.profiles
    : [ORIGINAL_PROFILE_RECORD, ...file.profiles];
  const existing = (id: string | undefined) =>
    id !== undefined && profiles.some((profile) => profile.id === id)
      ? id
      : DESKTOP_DEFAULT_PROFILE_ID;
  return {
    profiles,
    mobileProfileId: existing(file.mobileProfileId),
    startupProfileId: existing(file.startupProfileId),
    openMode: file.openMode === "switch" ? "switch" : "window",
  };
}

/** The registry in profiles.json; an unreadable one leaves the original profile alone. */
export function parseRegistry(raw: Option.Option<string>) {
  return normalizeRegistry(
    Option.getOrElse(Option.flatMap(raw, decodeRegistryFile), () => ({
      profiles: [],
      mobileProfileId: DESKTOP_DEFAULT_PROFILE_ID,
    })),
  );
}

/** Points an app process's environment at a profile, for launching it or starting as it. */
export function setProfileEnv(
  env: Record<string, string | undefined>,
  profile: {
    readonly id: string;
    readonly profilesHome: string;
    /** The original profile's T3CODE_HOME; None when it uses the built-in location. */
    readonly profilesRootHome: Option.Option<string>;
    readonly joinPath: JoinPath;
  },
): void {
  if (profile.id === DESKTOP_DEFAULT_PROFILE_ID) {
    delete env.T3CODE_PROFILE;
    delete env.T3CODE_PROFILES_HOME;
    delete env.T3CODE_PROFILES_ROOT_HOME;
    if (Option.isSome(profile.profilesRootHome)) {
      env.T3CODE_HOME = profile.profilesRootHome.value;
    } else {
      delete env.T3CODE_HOME;
    }
    // Development pins the original profile's backend port; other profiles pick a free one.
    if (env.T3CODE_PROFILES_ROOT_PORT !== undefined)
      env.T3CODE_PORT = env.T3CODE_PROFILES_ROOT_PORT;
    delete env.T3CODE_PROFILES_ROOT_PORT;
  } else {
    env.T3CODE_HOME = profile.joinPath(profile.profilesHome, profile.id);
    env.T3CODE_PROFILE = profile.id;
    env.T3CODE_PROFILES_HOME = profile.profilesHome;
    env.T3CODE_PROFILES_ROOT_HOME = Option.getOrElse(profile.profilesRootHome, () => "");
    if (env.T3CODE_PORT !== undefined && env.T3CODE_PROFILES_ROOT_PORT === undefined) {
      env.T3CODE_PROFILES_ROOT_PORT = env.T3CODE_PORT;
    }
    delete env.T3CODE_PORT;
  }
  env[PROFILE_CHOSEN_ENV] = "1";
}

/**
 * Points a plain app start, one no launch or relaunch picked a profile for, at the startup profile.
 * Run it before anything reads Config: Effect's environment provider keeps its first snapshot.
 */
export function applyStartupProfile(
  env: Record<string, string | undefined>,
  input: {
    readonly homeDirectory: string;
    readonly joinPath: JoinPath;
    readonly readFileString: (path: string) => string;
  },
): void {
  if (env[PROFILE_CHOSEN_ENV] !== undefined || (env.T3CODE_PROFILE?.trim() ?? "") !== "") return;
  const t3Home = Option.filter(
    Option.fromNullishOr(env.T3CODE_HOME?.trim()),
    (home) => home !== "",
  );
  const profilesHome = resolveDesktopProfilesHome({
    baseDir: resolveDesktopBaseDir({
      homeDirectory: input.homeDirectory,
      joinPath: input.joinPath,
      t3Home,
    }),
    isDevelopment: (env.VITE_DEV_SERVER_URL?.trim() ?? "") !== "",
    joinPath: input.joinPath,
    t3Home,
  });
  const registry = parseRegistry(
    Option.liftThrowable(input.readFileString)(input.joinPath(profilesHome, REGISTRY_FILE_NAME)),
  );
  setProfileEnv(env, {
    id: registry.startupProfileId,
    profilesHome,
    profilesRootHome: t3Home,
    joinPath: input.joinPath,
  });
}

export interface DesktopProfileWindowBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export class DesktopProfilesError extends Schema.TaggedError<DesktopProfilesError>()(
  "DesktopProfilesError",
  {
    reason: Schema.Literals([
      "not-found",
      "default-profile",
      "current-profile",
      "mobile-profile",
      "running",
      "has-worktrees",
      "write-failed",
      "launch-failed",
    ]),
    profileId: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    switch (this.reason) {
      case "not-found":
        return `Profile ${this.profileId} does not exist.`;
      case "default-profile":
        return "The default profile cannot be deleted.";
      case "current-profile":
        return "Switch to another profile before deleting this one.";
      case "mobile-profile":
        return "Choose another profile for T3 Mobile before deleting this one.";
      case "running":
        return "Close this profile's window before deleting it.";
      case "has-worktrees":
        return "Open this profile and remove its worktrees before deleting it.";
      case "write-failed":
        return `Could not save profile ${this.profileId}.`;
      case "launch-failed":
        return `Could not open profile ${this.profileId}.`;
    }
  }
}

export class DesktopProfiles extends Context.Service<
  DesktopProfiles,
  {
    readonly state: Effect.Effect<DesktopProfilesState>;
    /** Whether this process is the T3 Mobile profile now. */
    readonly isMobileProfile: Effect.Effect<boolean>;
    /** The T3 Mobile role at startup; remote exposure follows it until the app relaunches. */
    readonly startedAsMobile: boolean;
    /** Fires when any app process changes the profile list or the T3 Mobile profile. */
    readonly registryChanges: Stream.Stream<void>;
    /** The name to show beside this window's title; none while the default profile is the only one. */
    readonly windowTitleProfileName: Effect.Effect<Option.Option<string>>;
    /** Where a profile's server keeps its settings and database. */
    readonly stateDirOf: (id: string) => string;
    /** Whether an app process serves this profile now; always true for this one. */
    readonly isRunning: (id: string) => Effect.Effect<boolean>;
    readonly create: (
      input: DesktopProfileCreateInput,
    ) => Effect.Effect<DesktopProfile, DesktopProfilesError>;
    readonly update: (
      input: DesktopProfileUpdateInput,
    ) => Effect.Effect<DesktopProfilesState, DesktopProfilesError>;
    readonly remove: (id: string) => Effect.Effect<DesktopProfilesState, DesktopProfilesError>;
    readonly setMobile: (id: string) => Effect.Effect<DesktopProfilesState, DesktopProfilesError>;
    readonly setPreferences: (
      input: DesktopProfilePreferencesInput,
    ) => Effect.Effect<DesktopProfilesState, DesktopProfilesError>;
    /** Starts the profile's own app process; one already running reveals its window instead. */
    readonly launch: (
      id: string,
      options: { readonly windowBounds: Option.Option<DesktopProfileWindowBounds> },
    ) => Effect.Effect<void, DesktopProfilesError>;
    /** Launches the profile to take this window's place; succeeds once its window shows. */
    readonly switchTo: (
      id: string,
      options: { readonly windowBounds: Option.Option<DesktopProfileWindowBounds> },
    ) => Effect.Effect<void, DesktopProfilesError>;
    /** Lets a process that switched to this profile quit, now that this one's window shows. */
    readonly announceShown: Effect.Effect<void>;
  }
>()("@t3tools/desktop/app/DesktopProfiles") {}

function slugifyProfileName(name: string): string {
  const slug = name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "");
  return slug.length > 0 && slug !== DESKTOP_DEFAULT_PROFILE_ID ? slug : "profile";
}

export function uniqueProfileId(name: string, taken: ReadonlySet<string>): string {
  const base = slugifyProfileName(name);
  if (!taken.has(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Server settings a new profile starts with: shared accounts plus the chosen sections. */
export function selectCopiedServerSettings(
  source: Readonly<Record<string, unknown>>,
  sections: ReadonlySet<DesktopProfileCopySection>,
): Record<string, unknown> {
  const sectionKeys = new Set(Object.values(SECTION_SETTINGS_KEYS).flat());
  const keep = (key: string) => {
    if (NEVER_COPIED_SETTINGS_KEYS.has(key)) return false;
    if (SHARED_SETTINGS_KEYS.includes(key)) return true;
    for (const [section, keys] of Object.entries(SECTION_SETTINGS_KEYS)) {
      if (keys.includes(key)) return sections.has(section as DesktopProfileCopySection);
    }
    // Everything not in a named section is a rule or behavior setting.
    return !sectionKeys.has(key) && sections.has("rules");
  };
  return Object.fromEntries(Object.entries(source).filter(([key]) => keep(key)));
}

/** Client settings a new profile starts with; `fromProfile` is false when it starts from scratch. */
export function selectCopiedClientSettings(
  source: Readonly<Record<string, unknown>>,
  sections: ReadonlySet<DesktopProfileCopySection>,
  fromProfile: boolean,
): Record<string, unknown> {
  if (sections.has("appearance")) return { ...source };
  const keys = fromProfile
    ? [...CARRIED_CLIENT_SETTINGS_KEYS, ...COPIED_CLIENT_SETTINGS_KEYS]
    : CARRIED_CLIENT_SETTINGS_KEYS;
  return Object.fromEntries(Object.entries(source).filter(([key]) => keys.includes(key)));
}

/** Secret files a new profile needs for the settings it copies, and no others. */
export function copiedSecretFileNames(
  fileNames: ReadonlyArray<string>,
  copiedSettingsKeys: ReadonlyArray<string>,
): Array<string> {
  const prefixes = copiedSettingsKeys.flatMap((key) => SETTINGS_SECRET_PREFIXES[key] ?? []);
  return fileNames.filter(
    (name) => name.endsWith(".bin") && prefixes.some((prefix) => name.startsWith(prefix)),
  );
}

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hostEnv = yield* HostProcess.Environment;
  const writePermit = yield* Semaphore.make(1);
  // Read once and dropped, so later launches and relaunches of this process don't inherit it.
  const switchedFromPid = Option.filter(Option.fromNullishOr(hostEnv[SWITCH_FROM_ENV]), (pid) =>
    /^\d+$/.test(pid),
  );
  delete hostEnv[SWITCH_FROM_ENV];

  const registryPath = path.join(environment.profilesHome, REGISTRY_FILE_NAME);
  const currentProfileId = Option.getOrElse(
    environment.profileId,
    () => DESKTOP_DEFAULT_PROFILE_ID,
  );
  const rootBaseDir = resolveDesktopBaseDir({
    homeDirectory: environment.homeDirectory,
    joinPath: path.join,
    t3Home: environment.profilesRootHome,
  });
  const homeOf = (id: string) =>
    id === DESKTOP_DEFAULT_PROFILE_ID ? rootBaseDir : path.join(environment.profilesHome, id);
  const stateDirOf = (id: string) =>
    id === DESKTOP_DEFAULT_PROFILE_ID
      ? resolveDesktopStateDir({
          baseDir: rootBaseDir,
          isDevelopment: environment.isDevelopment,
          joinPath: path.join,
          t3Home: environment.profilesRootHome,
        })
      : path.join(homeOf(id), "userdata");
  const userDataPathOf = (id: string) =>
    DesktopUserData.resolveUserDataPath({
      appDataDirectory: environment.appDataDirectory,
      isDevelopment: environment.isDevelopment,
      platform: environment.platform,
      profileId:
        id === DESKTOP_DEFAULT_PROFILE_ID ? Option.none<string>() : Option.some<string>(id),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

  const readRegistry = fs
    .readFileString(registryPath)
    .pipe(Effect.option, Effect.map(parseRegistry));

  const writeRegistry = Effect.fn("desktop.profiles.writeRegistry")(
    function* (registry: Registry, _profileId: string) {
      yield* fs.makeDirectory(environment.profilesHome, { recursive: true });
      const staging = `${registryPath}.${process.pid}.tmp`;
      // A deleted startup profile must not come back when a new one reuses its id.
      yield* fs.writeFileString(staging, yield* encodeJson(normalizeRegistry(registry)));
      yield* fs.rename(staging, registryPath);
    },
    (effect, _registry, profileId) =>
      effect.pipe(
        Effect.mapError(
          (cause) => new DesktopProfilesError({ reason: "write-failed", profileId, cause }),
        ),
      ),
  );

  const writeJson = Effect.fn("desktop.profiles.writeJson")(function* (
    filePath: string,
    value: unknown,
  ) {
    yield* fs.writeFileString(filePath, yield* encodeJson(value));
  });

  /** Whether an app process holds this Chromium profile's single-instance lock. */
  const isUserDataLocked = Effect.fn("desktop.profiles.isUserDataLocked")(function* (
    userData: string,
  ) {
    if (environment.platform === "win32") {
      // Windows Chromium keeps `lockfile` open without sharing while the app runs.
      return yield* fs.open(path.join(userData, "lockfile"), { flag: "r+" }).pipe(
        Effect.as(false),
        Effect.catchIf(
          (error) => error.reason._tag === "Busy",
          () => Effect.succeed(true),
        ),
        Effect.orElseSucceed(() => false),
        Effect.scoped,
      );
    }
    // POSIX Chromium links SingletonLock to `<hostname>-<pid>` and removes it on a clean exit.
    const target = yield* fs.readLink(path.join(userData, "SingletonLock")).pipe(Effect.option);
    return Option.isSome(target)
      ? DesktopHomeOwner.isProcessAlive(
          Number(target.value.slice(target.value.lastIndexOf("-") + 1)),
        )
      : false;
  });

  // A profile with its local environment off never takes the backend lock, so also probe the app's.
  const isRunning = Effect.fn("desktop.profiles.isRunning")(function* (id: string) {
    if (id === currentProfileId) return true;
    const backendOwned = yield* DesktopHomeOwner.isStateDirOwned(stateDirOf(id)).pipe(
      Effect.provideService(Path.Path, path),
    );
    if (backendOwned) return true;
    const userData = yield* userDataPathOf(id).pipe(Effect.option);
    return Option.isSome(userData) && (yield* isUserDataLocked(userData.value));
  });

  const readJsonObject = (filePath: string) =>
    fs.readFileString(filePath).pipe(
      Effect.option,
      Effect.map((raw) =>
        Option.getOrElse(
          Option.flatMap(raw, decodeJsonObject),
          (): Readonly<Record<string, unknown>> => ({}),
        ),
      ),
    );

  const isNotFound = (error: PlatformError.PlatformError) => error.reason._tag === "NotFound";

  const subdirectories = (directory: string) =>
    fs.readDirectory(directory).pipe(
      Effect.catchIf(isNotFound, () => Effect.succeed([])),
      Effect.flatMap((names) =>
        Effect.forEach(names, (name) =>
          fs
            .stat(path.join(directory, name))
            .pipe(
              Effect.map((info) => (info.type === "Directory" ? [path.join(directory, name)] : [])),
            ),
        ),
      ),
      Effect.map((found) => found.flat()),
    );

  const realPathIfPresent = (target: string) =>
    fs.realPath(target).pipe(
      Effect.asSome,
      Effect.catchIf(isNotFound, () => Effect.succeedNone),
    );

  // Worktrees live in `<folder>/<project>/<worktree>`. The default folder is `<home>/worktrees`, and
  // a current or earlier custom one can sit inside the home too; deleting the home would take any
  // uncommitted work in them along.
  const hasWorktrees = Effect.fn("desktop.profiles.hasWorktrees")(
    function* (id: string) {
      const home = homeOf(id);
      const realHome = yield* realPathIfPresent(home);
      if (Option.isNone(realHome)) return false;
      const raw = yield* fs.readFileString(path.join(stateDirOf(id), "settings.json")).pipe(
        Effect.asSome,
        Effect.catchIf(isNotFound, () => Effect.succeedNone),
      );
      const settings = Option.isSome(raw) ? yield* decodeJsonObjectEffect(raw.value) : {};
      const previous = Array.isArray(settings.previousWorktreesDirectories)
        ? settings.previousWorktreesDirectories
        : [];
      const custom = [settings.worktreesDirectory, ...previous].flatMap((setting) => {
        if (typeof setting !== "string" || setting.trim() === "") return [];
        const value = setting.trim();
        const expanded =
          value === "~"
            ? environment.homeDirectory
            : /^~[/\\]/.test(value)
              ? path.join(environment.homeDirectory, value.slice(2))
              : value;
        return path.isAbsolute(expanded) ? [expanded] : [];
      });
      for (const root of new Set([path.join(home, "worktrees"), ...custom])) {
        // Compare real paths so a configured link into the home counts as inside it.
        const realRoot = yield* realPathIfPresent(root);
        if (Option.isNone(realRoot)) continue;
        const relative = path.relative(realHome.value, realRoot.value);
        const outsideHome =
          relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
        if (outsideHome) continue;
        for (const project of yield* subdirectories(realRoot.value)) {
          if ((yield* subdirectories(project)).length > 0) return true;
        }
      }
      return false;
    },
    // Settings or a folder that can't be read may still point at work; keep the profile.
    Effect.orElseSucceed(() => true),
  );

  const toProfile = (record: ProfileRecord) =>
    Effect.map(isRunning(record.id), (running): DesktopProfile => ({
      id: record.id,
      name: record.name,
      color: record.color,
      isOriginal: record.id === DESKTOP_DEFAULT_PROFILE_ID,
      isCurrent: record.id === currentProfileId,
      isRunning: running,
      homePath: homeOf(record.id),
    }));

  const state = Effect.gen(function* () {
    const registry = yield* readRegistry;
    const profiles = yield* Effect.forEach(registry.profiles, toProfile);
    return {
      profiles,
      currentProfileId,
      mobileProfileId: registry.mobileProfileId,
      startupProfileId: registry.startupProfileId,
      openMode: registry.openMode,
    } satisfies DesktopProfilesState;
  }).pipe(Effect.withSpan("desktop.profiles.state"));

  const requireProfile = (registry: Registry, id: string) => {
    const record = registry.profiles.find((profile) => profile.id === id);
    return record === undefined
      ? Effect.fail(new DesktopProfilesError({ reason: "not-found", profileId: id }))
      : Effect.succeed(record);
  };

  const copyIfPresent = Effect.fn("desktop.profiles.copyIfPresent")(function* (
    from: string,
    to: string,
  ) {
    if (!(yield* fs.exists(from))) return;
    yield* fs.copy(from, to, { overwrite: true });
  });

  const readAppearanceStorage = Effect.fn("desktop.profiles.readAppearanceStorage")(
    function* (sourceId: string) {
      const userData = yield* userDataPathOf(sourceId);
      const directory = path.join(userData, "Local Storage", "leveldb");
      const origin = ElectronProtocol.getDesktopUrl(environment.isDevelopment).replace(/\/$/, "");
      const items = yield* readChromiumLocalStorage(directory, origin).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      return Object.fromEntries(
        APPEARANCE_LOCAL_STORAGE_KEYS.flatMap((key) => {
          const value = items.get(key);
          return value === undefined ? [] : [[key, value]];
        }),
      );
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not read the source profile's appearance", cause).pipe(
        Effect.as({}),
      ),
    ),
  );

  const seedProfile = Effect.fn("desktop.profiles.seed")(function* (
    id: string,
    input: DesktopProfileCreateInput,
  ) {
    const sourceId = input.copyFromProfileId ?? currentProfileId;
    const sections = new Set<DesktopProfileCopySection>(
      input.copyFromProfileId === null ? [] : input.copy,
    );
    const sourceStateDir = stateDirOf(sourceId);
    const targetStateDir = stateDirOf(id);
    yield* fs.makeDirectory(targetStateDir, { recursive: true });

    const serverSettings = selectCopiedServerSettings(
      yield* readJsonObject(path.join(sourceStateDir, "settings.json")),
      sections,
    );
    yield* writeJson(path.join(targetStateDir, "settings.json"), serverSettings);
    yield* copyIfPresent(
      path.join(sourceStateDir, "providers"),
      path.join(targetStateDir, "providers"),
    );
    const secretNames = copiedSecretFileNames(
      yield* fs
        .readDirectory(path.join(sourceStateDir, "secrets"))
        .pipe(Effect.orElseSucceed(() => [])),
      Object.keys(serverSettings),
    );
    if (secretNames.length > 0) {
      const targetSecretsDir = path.join(targetStateDir, "secrets");
      yield* fs.makeDirectory(targetSecretsDir, { recursive: true, mode: 0o700 });
      for (const name of secretNames) {
        const target = path.join(targetSecretsDir, name);
        yield* fs.copyFile(path.join(sourceStateDir, "secrets", name), target);
        yield* fs.chmod(target, 0o600);
      }
    }

    const clientSettings = selectCopiedClientSettings(
      yield* readJsonObject(path.join(sourceStateDir, "client-settings.json")),
      sections,
      input.copyFromProfileId !== null,
    );
    yield* writeJson(path.join(targetStateDir, "client-settings.json"), clientSettings);

    if (sections.has("keybindings")) {
      for (const name of ["keybindings.json", "keybindings-migrations"]) {
        yield* copyIfPresent(path.join(sourceStateDir, name), path.join(targetStateDir, name));
      }
    }
    if (sections.has("appearance")) {
      yield* copyIfPresent(
        path.join(sourceStateDir, "themes"),
        path.join(targetStateDir, "themes"),
      );
      const storage = yield* readAppearanceStorage(sourceId);
      if (Object.keys(storage).length > 0) {
        yield* writeJson(path.join(targetStateDir, PROFILE_LOCAL_STORAGE_SEED_FILE_NAME), storage);
      }
    }
  });

  const create = Effect.fn("desktop.profiles.create")(
    function* (input: DesktopProfileCreateInput) {
      const registry = yield* readRegistry;
      if (input.copyFromProfileId !== null) {
        yield* requireProfile(registry, input.copyFromProfileId);
      }
      const id = uniqueProfileId(
        input.name,
        new Set([DESKTOP_DEFAULT_PROFILE_ID, ...registry.profiles.map((profile) => profile.id)]),
      );
      // Files a deleted profile left behind under this id must not leak into the new one.
      const userData = yield* userDataPathOf(id).pipe(Effect.option);
      const clearStorage = Effect.all(
        [
          fs.remove(homeOf(id), { recursive: true, force: true }),
          Option.match(userData, {
            onNone: () => Effect.void,
            onSome: (directory) => fs.remove(directory, { recursive: true, force: true }),
          }),
        ],
        { discard: true },
      );
      yield* clearStorage.pipe(
        Effect.andThen(seedProfile(id, input)),
        Effect.tapError(() => clearStorage.pipe(Effect.ignore)),
        Effect.mapError(
          (cause) => new DesktopProfilesError({ reason: "write-failed", profileId: id, cause }),
        ),
      );
      const record: ProfileRecord = {
        id,
        name: input.name,
        color: input.color,
        createdAt: DateTime.formatIso(yield* DateTime.now),
      };
      // Seeding takes a while; keep changes another window saved meanwhile.
      const latest = yield* readRegistry;
      yield* writeRegistry({ ...latest, profiles: [...latest.profiles, record] }, id);
      return yield* toProfile(record);
    },
    (effect) => writePermit.withPermit(effect),
  );

  const update = Effect.fn("desktop.profiles.update")(
    function* (input: DesktopProfileUpdateInput) {
      const registry = yield* readRegistry;
      yield* requireProfile(registry, input.id);
      const profiles = registry.profiles.map((profile) =>
        profile.id === input.id
          ? {
              ...profile,
              ...(input.name === undefined ? {} : { name: input.name }),
              ...(input.color === undefined ? {} : { color: input.color }),
            }
          : profile,
      );
      yield* writeRegistry({ ...registry, profiles }, input.id);
      return yield* state;
    },
    (effect) => writePermit.withPermit(effect),
  );

  const remove = Effect.fn("desktop.profiles.remove")(
    function* (id: string) {
      const registry = yield* readRegistry;
      yield* requireProfile(registry, id);
      const refuse = (reason: DesktopProfilesError["reason"]) =>
        Effect.fail(new DesktopProfilesError({ reason, profileId: id }));
      if (id === DESKTOP_DEFAULT_PROFILE_ID) return yield* refuse("default-profile");
      if (id === currentProfileId) return yield* refuse("current-profile");
      if (id === registry.mobileProfileId) return yield* refuse("mobile-profile");
      if (yield* isRunning(id)) return yield* refuse("running");
      if (yield* hasWorktrees(id)) return yield* refuse("has-worktrees");
      yield* writeRegistry(
        { ...registry, profiles: registry.profiles.filter((profile) => profile.id !== id) },
        id,
      );
      const userData = yield* userDataPathOf(id).pipe(Effect.option);
      yield* Effect.all(
        [
          fs.remove(homeOf(id), { recursive: true, force: true }),
          Option.match(userData, {
            onNone: () => Effect.void,
            onSome: (directory) => fs.remove(directory, { recursive: true, force: true }),
          }),
        ],
        { discard: true },
      ).pipe(
        Effect.catch((error) => Effect.logWarning("Could not delete a profile's files", error)),
      );
      return yield* state;
    },
    (effect) => writePermit.withPermit(effect),
  );

  const setMobile = Effect.fn("desktop.profiles.setMobile")(
    function* (id: string) {
      const registry = yield* readRegistry;
      yield* requireProfile(registry, id);
      if (registry.mobileProfileId !== id) {
        yield* writeRegistry({ ...registry, mobileProfileId: id }, id);
      }
      return yield* state;
    },
    (effect) => writePermit.withPermit(effect),
  );

  const setPreferences = Effect.fn("desktop.profiles.setPreferences")(
    function* (input: DesktopProfilePreferencesInput) {
      const registry = yield* readRegistry;
      if (input.startupProfileId !== undefined) {
        yield* requireProfile(registry, input.startupProfileId);
      }
      yield* writeRegistry({ ...registry, ...input }, currentProfileId);
      return yield* state;
    },
    (effect) => writePermit.withPermit(effect),
  );

  const writeWindowBounds = Effect.fn("desktop.profiles.writeWindowBounds")(
    function* (id: string, bounds: DesktopProfileWindowBounds) {
      const settingsPath = path.join(stateDirOf(id), "desktop-settings.json");
      const settings = yield* readJsonObject(settingsPath);
      yield* fs.makeDirectory(path.dirname(settingsPath), { recursive: true });
      yield* writeJson(settingsPath, {
        ...settings,
        mainWindowBounds: bounds,
        mainWindowMaximized: false,
      });
    },
    Effect.catch((error) => Effect.logWarning("Could not place the profile's window", error)),
  );

  /** Starts the profile's app process; the effect it returns waits for that process to exit. */
  const spawnProfile = Effect.fn("desktop.profiles.spawn")(function* (
    id: string,
    options: { readonly windowBounds: Option.Option<DesktopProfileWindowBounds> },
    extraEnv: Readonly<Record<string, string>>,
  ) {
    yield* requireProfile(yield* readRegistry, id);
    if (Option.isSome(options.windowBounds) && !(yield* isRunning(id))) {
      yield* writeWindowBounds(id, options.windowBounds.value);
    }
    const env = { ...hostEnv, ...extraEnv };
    setProfileEnv(env, {
      id,
      profilesHome: environment.profilesHome,
      profilesRootHome: environment.profilesRootHome,
      joinPath: path.join,
    });
    const appLinkPrefix = `${ElectronProtocol.getDesktopScheme(environment.isDevelopment)}:`;
    const args = process.argv
      .slice(1)
      .filter((arg) => !arg.toLowerCase().startsWith(appLinkPrefix));
    return yield* Effect.try({
      try: () => {
        const child = NodeChildProcess.spawn(process.execPath, args, {
          cwd: process.cwd(),
          detached: true,
          env,
          stdio: "ignore",
        });
        child.unref();
        const exited = Deferred.makeUnsafe<void>();
        // A failed spawn reports "error" instead of "exit"; unheard, it would crash this process.
        for (const event of ["exit", "error"]) {
          child.once(event, () => Deferred.doneUnsafe(exited, Effect.void));
        }
        return Deferred.await(exited);
      },
      catch: (cause) => new DesktopProfilesError({ reason: "launch-failed", profileId: id, cause }),
    });
  });

  const launch = Effect.fn("desktop.profiles.launch")(function* (
    id: string,
    options: { readonly windowBounds: Option.Option<DesktopProfileWindowBounds> },
  ) {
    yield* spawnProfile(id, options, {}).pipe(Effect.asVoid);
  });

  // The switching process creates it; the profile it launched removes it once its window shows.
  const switchMarkerPath = (pid: string, id: string) =>
    path.join(environment.profilesHome, `switching-${pid}-${id}`);

  const switchTo = Effect.fn("desktop.profiles.switchTo")(function* (
    id: string,
    options: { readonly windowBounds: Option.Option<DesktopProfileWindowBounds> },
  ) {
    if (yield* isRunning(id)) return yield* launch(id, options);
    const launchFailed = (cause?: unknown) =>
      new DesktopProfilesError({ reason: "launch-failed", profileId: id, cause });
    const marker = switchMarkerPath(String(process.pid), id);
    yield* Effect.addFinalizer(() => fs.remove(marker, { force: true }).pipe(Effect.ignore));
    yield* fs
      .makeDirectory(environment.profilesHome, { recursive: true })
      .pipe(Effect.andThen(fs.writeFileString(marker, "")), Effect.mapError(launchFailed));
    const watching = yield* Deferred.make<void>();
    const shown = yield* fs
      .watch(environment.profilesHome, {
        onReady: () => Deferred.doneUnsafe(watching, Effect.void),
      })
      .pipe(
        Stream.filter(
          (event) => event._tag === "Remove" && path.basename(event.path) === path.basename(marker),
        ),
        Stream.runHead,
        Effect.forkScoped,
      );
    yield* Deferred.await(watching).pipe(
      Effect.raceFirst(Fiber.join(shown)),
      Effect.mapError(launchFailed),
    );
    const exited = yield* spawnProfile(id, options, { [SWITCH_FROM_ENV]: String(process.pid) });
    // An app process that exits first either failed or found the profile already open elsewhere.
    const handedOff = yield* Fiber.join(shown).pipe(
      Effect.map(Option.isSome),
      Effect.mapError(launchFailed),
      Effect.raceFirst(exited.pipe(Effect.andThen(isRunning(id)))),
      Effect.timeoutOption(SWITCH_TIMEOUT),
    );
    if (!Option.getOrElse(handedOff, () => false)) return yield* launchFailed();
  }, Effect.scoped);

  const announceShown = yield* Effect.cached(
    Option.match(switchedFromPid, {
      onNone: () => Effect.void,
      onSome: (pid) =>
        fs
          .remove(switchMarkerPath(pid, currentProfileId), { force: true })
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("Could not tell the switching window to close", error),
            ),
          ),
    }),
  );

  const isMobileProfile = readRegistry.pipe(
    Effect.map((registry) => registry.mobileProfileId === currentProfileId),
  );
  const startedAsMobile = yield* isMobileProfile;

  const registryChanges = Stream.unwrap(
    fs.makeDirectory(environment.profilesHome, { recursive: true }).pipe(
      Effect.as(
        fs.watch(environment.profilesHome).pipe(
          Stream.filter((event) => path.basename(event.path) === REGISTRY_FILE_NAME),
          Stream.as(undefined),
        ),
      ),
    ),
  ).pipe(
    Stream.catchCause((cause) =>
      Stream.fromEffect(Effect.logWarning("Could not watch the profile list", cause)).pipe(
        Stream.drain,
      ),
    ),
  );

  return DesktopProfiles.of({
    state,
    isMobileProfile,
    startedAsMobile,
    registryChanges,
    windowTitleProfileName: readRegistry.pipe(
      Effect.map((registry) =>
        registry.profiles.length > 1
          ? Option.fromNullishOr(
              registry.profiles.find((profile) => profile.id === currentProfileId)?.name,
            )
          : Option.none(),
      ),
    ),
    stateDirOf,
    isRunning,
    create,
    update,
    remove,
    setMobile,
    setPreferences,
    launch,
    switchTo,
    announceShown,
  });
});

export const layer = Layer.effect(DesktopProfiles, make);

const layerTestWith = (mobile: boolean) =>
  Layer.mock(DesktopProfiles, {
    isMobileProfile: Effect.succeed(mobile),
    startedAsMobile: mobile,
    registryChanges: Stream.empty,
    windowTitleProfileName: Effect.succeedNone,
    stateDirOf: (id) => id,
    announceShown: Effect.void,
  });

/** The default profile alone, reachable from T3 Mobile, as every install starts. */
export const layerTest = layerTestWith(true);

/** This window's profile while another one is the T3 Mobile profile. */
export const layerTestNotMobile = layerTestWith(false);
