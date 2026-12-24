import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import {
  BROWSER_PROFILE_MAX_COUNT,
  BROWSER_PROFILE_NAME_MAX_LENGTH,
  type BrowserProfile,
  DEFAULT_BROWSER_PROFILE_ID,
  resolveBrowserProfiles,
} from "@t3tools/contracts/browserProfile";
import { BrowserImportFailureReason, BrowserImportSource } from "@t3tools/contracts/browserImport";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { desktopBridge } from "../../../lib/desktop.ts";
import * as Environments from "../../../services/Environments.ts";
import * as SettingsCoreApi from "../../../services/SettingsCoreApi.ts";

// apps/web's browserImportWizard.logic.ts and the cookie-import half of IntegrationsSettings.

class BrowserImportBridgeError extends Schema.TaggedError<BrowserImportBridgeError>()(
  "BrowserImportBridgeError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The desktop ${this.operation} failed.`;
  }
}

const callBridge = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new BrowserImportBridgeError({ operation, cause }),
  });

export const WizardTarget = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("new") }),
  Schema.Struct({
    kind: Schema.Literal("existing"),
    profileId: Schema.String,
    name: Schema.String,
  }),
]);
export type WizardTarget = typeof WizardTarget.Type;

export const WizardTargetSelection = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("new") }),
  Schema.Struct({ kind: Schema.Literal("existing"), profileId: Schema.String }),
]);
export type WizardTargetSelection = typeof WizardTargetSelection.Type;

export const WizardTargetProfile = Schema.Struct({ id: Schema.String, name: Schema.String });
export type WizardTargetProfile = typeof WizardTargetProfile.Type;

const Imported = {
  imported: Schema.Number,
  skipped: Schema.Number,
  skippedDomains: Schema.Array(Schema.String),
  targetName: Schema.String,
};

export const ImportOutcome = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("imported"), ...Imported }),
  Schema.Struct({
    kind: Schema.Literal("blocked"),
    reason: BrowserImportFailureReason,
    /** Shown instead of the reason's copy, such as a managed policy's refusal. */
    message: Schema.optionalKey(Schema.String),
  }),
]);
export type ImportOutcome = typeof ImportOutcome.Type;

export const WizardStep = Schema.Union([
  Schema.Struct({ step: Schema.Literal("quit") }),
  Schema.Struct({
    step: Schema.Literal("fullDiskAccess"),
    resume: Schema.Literals(["configure", "import"]),
    checked: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ step: Schema.Literal("configure") }),
  Schema.Struct({
    step: Schema.Literal("checking"),
    check: Schema.Literals(["browser", "fullDiskAccess"]),
  }),
  Schema.Struct({ step: Schema.Literal("importing") }),
  Schema.Struct({ step: Schema.Literal("done"), ...Imported }),
  Schema.Struct({
    step: Schema.Literal("blocked"),
    reason: BrowserImportFailureReason,
    message: Schema.optionalKey(Schema.String),
  }),
]);
export type WizardStep = typeof WizardStep.Type;

export function initialTargetSelection(
  canCreateProfile: boolean,
  targetProfiles: ReadonlyArray<WizardTargetProfile>,
): WizardTargetSelection {
  if (canCreateProfile) return { kind: "new" };
  const first = targetProfiles[0];
  return first ? { kind: "existing", profileId: first.id } : { kind: "new" };
}

export function resolveWizardTarget(
  selection: WizardTargetSelection,
  targetProfiles: ReadonlyArray<WizardTargetProfile>,
): WizardTarget | undefined {
  if (selection.kind === "new") return { kind: "new" };
  const profile = targetProfiles.find((candidate) => candidate.id === selection.profileId);
  return profile === undefined
    ? undefined
    : { kind: "existing", profileId: selection.profileId, name: profile.name };
}

export function initialWizardStep(source: BrowserImportSource): WizardStep {
  if (source.unavailable === "browserRunning") return { step: "quit" };
  if (source.unavailable === "needsFullDiskAccess") {
    return { step: "fullDiskAccess", resume: "configure" };
  }
  if (source.unavailable !== undefined) return { step: "blocked", reason: source.unavailable };
  if (source.profiles.length === 0) return { step: "blocked", reason: "unknownSourceProfile" };
  return { step: "configure" };
}

export function outcomeToStep(outcome: ImportOutcome): WizardStep {
  if (outcome.kind === "imported") {
    const { kind: _, ...done } = outcome;
    return { step: "done", ...done };
  }
  if (outcome.reason === "browserRunning") return { step: "quit" };
  if (outcome.reason === "needsFullDiskAccess") {
    return { step: "fullDiskAccess", resume: "import", checked: true };
  }
  return outcome.message === undefined
    ? { step: "blocked", reason: outcome.reason }
    : { step: "blocked", reason: outcome.reason, message: outcome.message };
}

export function refreshedSourceStep(source: BrowserImportSource | undefined): WizardStep {
  return source === undefined
    ? { step: "blocked", reason: "unknownSource" }
    : initialWizardStep(source);
}

export function fullDiskAccessRecheckStep(source: BrowserImportSource | undefined): WizardStep {
  const next = refreshedSourceStep(source);
  return next.step === "fullDiskAccess" ? { ...next, checked: true } : next;
}

export function refreshedSourceProfileDirectory(
  currentDirectory: string,
  source: BrowserImportSource,
): string {
  return source.profiles.some((profile) => profile.directory === currentDirectory)
    ? currentDirectory
    : (source.profiles[0]?.directory ?? "");
}

export function isRetryableReason(reason: BrowserImportFailureReason): boolean {
  switch (reason) {
    case "needsKeychainApproval":
    case "keychainItemMissing":
    case "keychainUnavailable":
    case "readFailed":
    case "sessionUnavailable":
    case "profileNotSaved":
      return true;
    default:
      return false;
  }
}

/** IPC carries reason tokens inside messages; unknown tokens read as read failures. */
const isBridgeError = Schema.is(BrowserImportBridgeError);

const causeMessage = (error: unknown): string => {
  const cause = isBridgeError(error) ? error.cause : error;
  return cause instanceof Error ? cause.message : String(cause);
};

const importFailureReason = (cause: unknown): BrowserImportFailureReason => {
  const message = causeMessage(cause);
  return (
    BrowserImportFailureReason.literals.find((reason) => message.includes(`failed: ${reason}.`)) ??
    "readFailed"
  );
};

/** The desktop's refusal when the machine's managed policy forbids cookie import. */
const importPolicyRefusal = (cause: unknown): string | undefined => {
  const message = causeMessage(cause);
  return (
    /The managed policy at .* importing browser cookies is not allowed\./u.exec(message)?.[0] ??
    /(?:^|: )([^:]*'s policy does not allow importing browser cookies\.)/u.exec(message)?.[1]
  );
};

const uniqueName = (profiles: ReadonlyArray<BrowserProfile>, base: string) => {
  const taken = new Set(resolveBrowserProfiles(profiles).map((profile) => profile.name));
  let name = base;
  for (let index = 2; taken.has(name); index += 1) name = `${base} ${index}`;
  return name;
};

const latestClientSettings = (core: SettingsCoreApi.SettingsCoreApi["Service"]) =>
  Stream.runHead(core.clientSettings).pipe(Effect.map(Option.getOrUndefined));

/** apps/web's clearBrowserProfileData: the desktop partitions, then each server browser's. */
const clearProfileData = Effect.fn("BrowserImport.clearProfileData")(function* (
  profileId: string,
  environmentIds: ReadonlyArray<EnvironmentId>,
) {
  const environments = yield* Environments.Environments;
  // Optional, so surfaces without client-runtime's server state still build this command.
  const servers = yield* Effect.serviceOption(EnvironmentServers.EnvironmentServers);
  const bridge = desktopBridge?.preview;
  const serverBrowserIds = Option.isNone(servers)
    ? []
    : yield* Effect.filter(
        environmentIds,
        (environmentId) =>
          servers.value.config(environmentId).pipe(
            Stream.filter((config) => config !== null),
            Stream.runHead,
            Effect.timeoutOption(Duration.seconds(5)),
            Effect.map((config) =>
              Option.flatten(config).pipe(
                Option.exists((value) => value.environment.capabilities.serverBrowser === true),
              ),
            ),
          ),
        { concurrency: "unbounded" },
      );
  if ((bridge === undefined || environmentIds.length === 0) && serverBrowserIds.length === 0) {
    return yield* Effect.fail("unavailable" as const);
  }
  yield* Effect.all(
    [
      ...(bridge === undefined ? [] : environmentIds).flatMap((environmentId) => [
        callBridge("cookie clear", () => bridge!.clearCookies(environmentId, profileId)),
        callBridge("cache clear", () => bridge!.clearCache(environmentId, profileId)),
      ]),
      ...serverBrowserIds.map((environmentId) =>
        environments
          .rpc(environmentId)
          .client.pipe(
            Effect.flatMap((client) => client[WS_METHODS.previewClearProfile]({ profileId })),
          ),
      ),
    ],
    { concurrency: "unbounded", discard: true },
  );
});

const connectedEnvironmentIds = Effect.gen(function* () {
  const environments = yield* Environments.Environments;
  const entries = yield* Stream.runHead(environments.entries);
  return Option.getOrElse(entries, () => []).map((entry) => entry.environmentId);
});

/** The desktop's importable browsers; empty when the list can't be read. */
export class ListBrowserImportSources extends Command.Service<ListBrowserImportSources>()(
  "browser-import/ListBrowserImportSources",
  { success: Schema.Array(BrowserImportSource), mode: "switch" },
) {
  static readonly layer = this.toLayer(() =>
    desktopBridge?.preview === undefined
      ? Effect.succeed([])
      : callBridge("browser list", () => desktopBridge!.preview.listBrowserImportSources()).pipe(
          Effect.orElseSucceed(() => []),
        ),
  );
}

/** apps/web's importBrowserCookiesIntoTarget: imports, then saves a new target as a profile. */
export class ImportBrowserCookies extends Command.Service<ImportBrowserCookies>()(
  "browser-import/ImportBrowserCookies",
  {
    args: {
      environmentId: EnvironmentId,
      source: BrowserImportSource,
      sourceProfileDirectory: Schema.String,
      target: WizardTarget,
    },
    success: ImportOutcome,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      const environments = yield* Environments.Environments;
      return ({ environmentId, source, sourceProfileDirectory, target }) =>
        Effect.gen(function* () {
          const bridge = desktopBridge?.preview;
          if (bridge === undefined)
            return { kind: "blocked", reason: "sessionUnavailable" } as const;
          const profileExists = Effect.map(
            latestClientSettings(core),
            (settings) =>
              settings !== undefined &&
              resolveBrowserProfiles(settings.browserProfiles).some(
                (profile) => target.kind === "existing" && profile.id === target.profileId,
              ),
          );
          if (target.kind === "existing" && !(yield* profileExists)) {
            return { kind: "blocked", reason: "readFailed" } as const;
          }
          const targetProfileId =
            target.kind === "existing"
              ? target.profileId
              : `profile-${SecureRandom.uuidV4Unsafe()}`;
          const result = yield* callBridge("cookie import", () =>
            bridge.importBrowserCookies({
              environmentId,
              sourceId: source.id,
              sourceProfileDirectory,
              targetProfileId,
            }),
          );
          if (target.kind === "existing") {
            if (!(yield* profileExists)) return { kind: "blocked", reason: "readFailed" } as const;
            return { kind: "imported", ...result, targetName: target.name } as const;
          }
          if (result.imported === 0) {
            return { kind: "imported", ...result, targetName: source.name } as const;
          }
          const settings = yield* latestClientSettings(core);
          const current = settings?.browserProfiles ?? [];
          const reason =
            settings === undefined
              ? "profileNotSaved"
              : current.length >= BROWSER_PROFILE_MAX_COUNT
                ? "profileLimitReached"
                : null;
          if (reason !== null) {
            // Imported cookies must not outlive a profile that was never saved.
            yield* clearProfileData(targetProfileId, [environmentId]).pipe(
              Effect.provideService(Environments.Environments, environments),
              Effect.ignore,
            );
            return { kind: "blocked", reason } as const;
          }
          const name = uniqueName(current, source.name);
          yield* core.updateClientSettings({
            browserProfiles: [...current, { id: targetProfileId, name, kind: "persistent" }],
          });
          return { kind: "imported", ...result, targetName: name } as const;
        }).pipe(
          Effect.catch((cause) => {
            const policyRefusal = importPolicyRefusal(cause);
            return Effect.succeed<ImportOutcome>(
              policyRefusal !== undefined
                ? { kind: "blocked", reason: "readFailed", message: policyRefusal }
                : { kind: "blocked", reason: importFailureReason(cause) },
            );
          }),
        );
    }),
  );
}

/** Whether Full Disk Access is on; null when the check failed. Never prompts. */
export class CheckFullDiskAccess extends Command.Service<CheckFullDiskAccess>()(
  "browser-import/CheckFullDiskAccess",
  { success: Schema.NullOr(Schema.Boolean), mode: "switch" },
) {
  static readonly layer = this.toLayer(() =>
    desktopBridge === undefined
      ? Effect.succeed(null)
      : callBridge("permission check", () =>
          desktopBridge!.checkSystemPermission("full-disk-access"),
        ).pipe(Effect.orElseSucceed(() => null)),
  );
}

/** Opens System Settings at Full Disk Access; false when it couldn't. */
export class OpenFullDiskAccessSettings extends Command.Service<OpenFullDiskAccessSettings>()(
  "browser-import/OpenFullDiskAccessSettings",
  { success: Schema.Boolean },
) {
  static readonly layer = this.toLayer(() =>
    desktopBridge === undefined
      ? Effect.succeed(false)
      : callBridge("system settings", () =>
          desktopBridge!.openSystemSettings("full-disk-access"),
        ).pipe(Effect.orElseSucceed(() => false)),
  );
}

export const BrowserProfileChange = Schema.Union([
  Schema.TaggedStruct("Create", { baseName: Schema.String }),
  Schema.TaggedStruct("Rename", { id: Schema.String, name: Schema.String }),
  Schema.TaggedStruct("Remove", { id: Schema.String }),
  Schema.TaggedStruct("SetDefault", { id: Schema.String }),
]);
export type BrowserProfileChange = typeof BrowserProfileChange.Type;

/** Profile edits pair with profile data on disk, so they save for this device. */
export class SaveBrowserProfiles extends Command.Service<SaveBrowserProfiles>()(
  "browser-import/SaveBrowserProfiles",
  { args: { change: BrowserProfileChange }, success: Component.Noop, mode: "queue" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ change }) =>
        Effect.gen(function* () {
          const settings = yield* latestClientSettings(core);
          if (settings === undefined) return Component.noop;
          const profiles = settings.browserProfiles;
          switch (change._tag) {
            case "Create": {
              if (profiles.length >= BROWSER_PROFILE_MAX_COUNT) return Component.noop;
              const id = `profile-${SecureRandom.uuidV4Unsafe()}`;
              const name = uniqueName(profiles, change.baseName);
              yield* core.updateClientSettings({
                browserProfiles: [...profiles, { id, name, kind: "persistent" }],
              });
              return Component.noop;
            }
            case "Rename": {
              const name = change.name.trim().slice(0, BROWSER_PROFILE_NAME_MAX_LENGTH);
              if (name === "") return Component.noop;
              yield* core.updateClientSettings({
                browserProfiles: profiles.map((profile) =>
                  profile.id === change.id ? { ...profile, name } : profile,
                ),
              });
              return Component.noop;
            }
            case "Remove":
              yield* core.updateClientSettings({
                browserProfiles: profiles.filter((profile) => profile.id !== change.id),
                ...(settings.browserDefaultProfileId === change.id
                  ? { browserDefaultProfileId: DEFAULT_BROWSER_PROFILE_ID }
                  : {}),
              });
              return Component.noop;
            case "SetDefault":
              yield* core.updateClientSettings({ browserDefaultProfileId: change.id });
              return Component.noop;
          }
        });
    }),
  );
}

/** Clears a profile's cookies and cache everywhere it lives; false when that failed. */
export class ClearBrowserProfileData extends Command.Service<ClearBrowserProfileData>()(
  "browser-import/ClearBrowserProfileData",
  { args: { profileId: Schema.String }, success: Schema.Boolean },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      return ({ profileId }) =>
        connectedEnvironmentIds.pipe(
          Effect.flatMap((ids) => clearProfileData(profileId, ids)),
          Effect.provideService(Environments.Environments, environments),
          Effect.isSuccess,
        );
    }),
  );
}
