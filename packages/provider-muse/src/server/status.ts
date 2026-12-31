import { ServerProviderModel, type ServerProviderAuth } from "@t3tools/contracts/server";
import { MuseSettings } from "../settings.ts";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Result from "effect/Result";
import * as ChildProcess from "effect/process/ChildProcess";

import { createMuseSdkHost, makeMuseEnvironment } from "./sdk.ts";
import { parseMuseVersion } from "./maintenance.ts";
import {
  discoverMuseModels,
  museModelCapabilities,
  resolveMuseProbeTimeoutMs,
  resolveMuseStartupTimeoutMs,
} from "./modelCatalog.ts";
import {
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  DEFAULT_TIMEOUT_MS,
  isCommandMissingCause,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  spawnAndCollect,
  type ProviderProbeResult,
} from "@t3tools/provider-core/server/snapshotProbe";

const MUSE_PRESENTATION = {
  displayName: "Muse Code",
  showInteractionModeToggle: false,
  reportsContextWindow: true,
  // Muse has no accept-edits mode.
  supportedRuntimeModes: ["approval-required", "auto", "full-access"],
} as const;

const FALLBACK_CAPABILITIES = museModelCapabilities();

const MuseAuthFile = Schema.fromJsonString(
  Schema.Struct({
    providers: Schema.optional(
      Schema.Struct({
        meta: Schema.optional(
          Schema.Struct({
            access_token: Schema.optional(Schema.String),
            api_key: Schema.optional(Schema.String),
            storage: Schema.optional(Schema.String),
            user_email: Schema.optional(Schema.String),
          }),
        ),
      }),
    ),
  }),
);
const decodeMuseAuthFile = Schema.decodeUnknownOption(MuseAuthFile);

/**
 * The credential file `muse login` writes: `$XDG_CONFIG_HOME/muse/auth.json`, else under
 * `~/.config`. Muse 1.5.5 ignores `MUSE_AUTH_PATH`.
 */
export const museAuthFile = (environment: NodeJS.ProcessEnv, path: Path.Path) => {
  const home = environment.HOME?.trim() || environment.USERPROFILE?.trim();
  const configHome = environment.XDG_CONFIG_HOME || (home ? path.join(home, ".config") : undefined);
  return configHome ? path.resolve(configHome, "muse", "auth.json") : undefined;
};

/** False when Muse may keep its credentials somewhere other than `museAuthFile`. */
const isMuseAuthFileCertain = (
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  path: Path.Path,
) => {
  const { HOME, USERPROFILE, XDG_CONFIG_HOME } = environment;
  if (environment.MUSE_AUTH_PATH || environment.TBH_CREDENTIAL_BACKEND) return false;
  if (XDG_CONFIG_HOME) return path.isAbsolute(XDG_CONFIG_HOME);
  return platform === "win32" ? !HOME || HOME === USERPROFILE : !!HOME;
};

/**
 * Muse's saved Meta login: an instance `META_API_KEY`, else the credential file `muse login`
 * writes. On macOS the login itself is in the Keychain, which T3 never opens: the file then only
 * says `storage: "keychain"`, and a missing file proves nothing.
 */
export const readMuseLogin = Effect.fn("readMuseLogin")(function* (
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Effect.fn.Return<ServerProviderAuth, never, FileSystem.FileSystem | Path.Path> {
  if (environment.META_API_KEY?.trim())
    return { status: "authenticated", type: "apiKey", label: "META_API_KEY" };
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = museAuthFile(environment, path);
  const text = file
    ? yield* fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => ""))
    : "";
  const meta = Option.getOrUndefined(decodeMuseAuthFile(text))?.providers?.meta;
  const email = meta?.user_email?.trim();
  const inKeychain = platform === "darwin" && meta?.storage === "keychain";
  // `muse logout` deletes a key as well, so only a login that was surely read can be signed out.
  if (meta?.api_key?.trim()) return { status: "authenticated", type: "apiKey", canLogout: false };
  if (meta?.access_token?.trim() || inKeychain)
    return {
      status: "authenticated",
      ...(email ? { email } : {}),
      canLogout: !inKeychain && isMuseAuthFileCertain(environment, platform, path),
    };
  return { status: platform === "darwin" ? "unknown" : "unauthenticated" };
});

export const makePendingMuseProvider = Effect.fn("makePendingMuseProvider")(function* (
  settings: MuseSettings,
) {
  return buildServerProvider({
    presentation: MUSE_PRESENTATION,
    enabled: settings.enabled,
    checkedAt: DateTime.formatIso(yield* DateTime.now),
    models: providerModelsFromSettings([], settings.customModels, FALLBACK_CAPABILITIES),
    slashCommands: settings.enabled ? [COMPACT_SLASH_COMMAND] : [],
    probe: {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: settings.enabled
        ? "Checking Muse Code CLI availability..."
        : "Muse Code is disabled in T3 Code settings.",
    },
  });
});

export const checkMuseProviderStatus = Effect.fn("checkMuseProviderStatus")(function* (
  settings: MuseSettings,
  environment?: NodeJS.ProcessEnv,
  cwd?: string,
  createHost: typeof createMuseSdkHost = createMuseSdkHost,
) {
  if (!settings.enabled) return yield* makePendingMuseProvider(settings);
  const platform = yield* HostProcess.Platform;
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const museEnvironment = providerProbeEnvironment(environment ?? makeMuseEnvironment());
  const snapshot = (probe: ProviderProbeResult, models: ReadonlyArray<ServerProviderModel> = []) =>
    buildServerProvider({
      presentation: MUSE_PRESENTATION,
      enabled: true,
      checkedAt,
      models: providerModelsFromSettings(models, settings.customModels, FALLBACK_CAPABILITIES),
      slashCommands: [COMPACT_SLASH_COMMAND],
      probe,
    });
  const versionResult = yield* Effect.gen(function* () {
    const spawnCommand = yield* resolveSpawnCommand(settings.binaryPath, ["--version"], {
      env: museEnvironment,
    });
    return yield* spawnAndCollect(
      settings.binaryPath,
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        env: museEnvironment,
        shell: spawnCommand.shell,
        ...(cwd ? { cwd } : {}),
      }),
    );
  }).pipe(
    Effect.timeoutOption(resolveMuseProbeTimeoutMs(DEFAULT_TIMEOUT_MS, platform, museEnvironment)),
    Effect.result,
  );

  if (Result.isFailure(versionResult)) {
    const missing = isCommandMissingCause(versionResult.failure);
    return snapshot({
      installed: !missing,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: missing
        ? "Muse Code CLI (`muse`) was not found. Install Muse Code on this T3 server host."
        : "Could not start Muse Code CLI. Check Settings → Providers → Muse Code → Command.",
    });
  }
  if (Option.isNone(versionResult.success)) {
    return snapshot({
      installed: true,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: "Muse Code CLI version check timed out.",
    });
  }
  const versionOutput = versionResult.success.value;
  const version = parseCliVersionResult(versionOutput, parseMuseVersion);
  if (versionOutput.code !== 0) {
    return snapshot({
      installed: true,
      version,
      status: "error",
      auth: { status: "unknown" },
      // T3 runs Muse with MUSE_NO_AUTO_UPDATE=1, so a launcher whose runtime was never fetched
      // (common after a mise upgrade) refuses to install it; a manual run completes setup.
      message: versionOutput.stderr.includes("installed binary is missing")
        ? "Muse Code has not finished installing. Run `muse --version` on this T3 server host, then refresh its status."
        : "Muse Code CLI is installed but failed to run.",
    });
  }

  // MSP has no auth signal and serves cached models while logged out, so read the saved login.
  const auth = yield* readMuseLogin(museEnvironment, platform);
  const catalog = yield* discoverMuseModels(settings, museEnvironment, cwd, createHost).pipe(
    Effect.scoped,
    // Startup shares the override, so the catalog keeps its 4 seconds on top of it.
    Effect.timeoutOption(resolveMuseStartupTimeoutMs(platform, museEnvironment) + 4_000),
    Effect.result,
  );
  if (Result.isFailure(catalog) || Option.isNone(catalog.success)) {
    return snapshot({
      installed: true,
      version,
      status: "error",
      // Without a catalog a login may have expired, but a saved key is still there to lose.
      auth: auth.type === "apiKey" ? auth : { status: "unknown" },
      message:
        "Muse Code SDK could not read the model catalog. Check your Muse installation and sign-in on this T3 server host.",
    });
  }
  const models = catalog.success.value;
  return snapshot(
    {
      installed: true,
      version,
      auth,
      ...(auth.status === "unauthenticated"
        ? { status: "warning", message: "Muse Code is not signed in. Sign in to continue." }
        : models.length > 0
          ? { status: "ready" }
          : {
              status: "warning",
              message: "Muse Code returned no models. Sign in again, then refresh its status.",
            }),
    },
    models,
  );
});
