/**
 * Auto-provisions isolated per-user provider instances on a shared Hub server and resolves
 * interactive turn commands onto the authenticated user's own subscription
 * (docs/internals/27_shared-factory-server.md).
 */
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import type {
  ProviderDriverKind,
  ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import {
  emailFromUserSubject,
  normalizeUserEmail,
  resolveModelSelectionForSession,
  userInstanceIdForDriver,
  userSlugForEmail,
  userSubjectForEmail,
} from "./sharedUserIdentity.ts";

export class SharedUserSubscriptionAuthRequiredError extends Schema.TaggedError<SharedUserSubscriptionAuthRequiredError>()(
  "SharedUserSubscriptionAuthRequiredError",
  {
    instanceId: Schema.String,
    driver: Schema.String,
    displayName: Schema.String,
  },
) {
  override get message(): string {
    return `Sign in to your personal ${this.displayName} subscription in Settings → Providers before sending messages on this shared server.`;
  }
}

export class SharedUserSubscriptionForbiddenError extends Schema.TaggedError<SharedUserSubscriptionForbiddenError>()(
  "SharedUserSubscriptionForbiddenError",
  {
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export type SharedUserSubscriptionError =
  | SharedUserSubscriptionAuthRequiredError
  | SharedUserSubscriptionForbiddenError;

export class SharedUserSubscriptionService extends Context.Service<
  SharedUserSubscriptionService,
  {
    /** Ensures isolated personal provider instances exist for `email` when `sharedEnvironment` is on. */
    readonly ensureUserProviders: (input: {
      readonly email: string;
      readonly displayName?: string | null | undefined;
    }) => Effect.Effect<ReadonlyArray<ProviderInstanceId>>;
    /**
     * Resolves an interactive orchestration command against `subject`'s own subscriptions on a
     * shared server—remapping another engineer's personal instance to this user's matching driver.
     */
    readonly resolveCommandForSession: (
      command: OrchestrationV2Command,
      subject: string,
    ) => Effect.Effect<OrchestrationV2Command, SharedUserSubscriptionError>;
  }
>()("t3/provider/SharedUserSubscriptionService") {}

const driverHomeConfig = (
  driver: ProviderDriverKind,
  homePath: string,
): Record<string, unknown> => {
  switch (driver) {
    case "claudeAgent":
    case "codex":
      return { enabled: true, homePath };
    case "antigravity":
      // Antigravity isolates profiles per instanceId under stateDir/providers/antigravity/<hash>.
      return { enabled: true };
    default:
      return { enabled: true };
  }
};

const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const provisionLock = yield* Semaphore.make(1);

  const ensureUserProviders: SharedUserSubscriptionService["Service"]["ensureUserProviders"] =
    Effect.fn("SharedUserSubscriptionService.ensureUserProviders")(function* (input) {
      const current = yield* settingsService.getSettings.pipe(Effect.orDie);
      if (!current.sharedEnvironment) return [];
      const email = normalizeUserEmail(input.email);
      if (!email.includes("@")) return [];
      const subject = userSubjectForEmail(email);
      const slug = userSlugForEmail(email);
      const label = input.displayName?.trim() || email;

      const nextInstances: Record<string, ProviderInstanceConfig> = {
        ...current.providerInstances,
      };
      const created: Array<ProviderInstanceId> = [];

      for (const driver of current.sharedEnvironmentUserDrivers) {
        const alreadyOwned = Object.entries(nextInstances).some(
          ([, entry]) => entry.driver === driver && entry.ownerSubject === subject,
        );
        if (alreadyOwned) continue;

        const instanceId = userInstanceIdForDriver(driver, email);
        if (Object.hasOwn(nextInstances, instanceId)) continue;

        const userHomeDir = path.join(config.baseDir, "provider-homes", "users", slug, driver);
        yield* fs.makeDirectory(userHomeDir, { recursive: true, mode: 0o700 }).pipe(Effect.ignore);
        yield* fs.chmod(userHomeDir, 0o700).pipe(Effect.ignore);

        const driverName = PROVIDER_DISPLAY_NAMES[driver] ?? driver;
        nextInstances[instanceId] = {
          driver,
          displayName: `${driverName} (${label})`,
          enabled: true,
          ownerSubject: subject,
          visibility: "personal",
          config: driverHomeConfig(driver, userHomeDir),
        };
        created.push(instanceId);
      }

      if (created.length > 0) {
        yield* settingsService.updateSettings({ providerInstances: nextInstances }).pipe(
          Effect.tap(() =>
            Effect.logInfo("Provisioned per-user provider instances on shared server", {
              email,
              created,
            }),
          ),
          Effect.catch((cause) =>
            Effect.logWarning("Could not save auto-provisioned per-user provider instances", {
              email,
              cause,
            }),
          ),
        );
      }
      return created;
    }, provisionLock.withPermits(1));

  const resolveCommandForSession: SharedUserSubscriptionService["Service"]["resolveCommandForSession"] =
    Effect.fn("SharedUserSubscriptionService.resolveCommandForSession")(
      function* (command, subject) {
        if (command.type !== "message.dispatch" && command.type !== "thread.create") {
          return command;
        }
        const requested = command.modelSelection;
        if (requested === undefined) return command;

        const current = yield* settingsService.getSettings.pipe(Effect.orDie);
        if (!current.sharedEnvironment || emailFromUserSubject(subject) === null) {
          return command;
        }

        const providers = yield* providerRegistry.getProviders;
        const resolution = resolveModelSelectionForSession({
          requested,
          subject,
          providers,
          settings: current,
        });

        switch (resolution._tag) {
          case "allow":
            return command;
          case "remapped":
            return { ...command, modelSelection: resolution.modelSelection };
          case "auth_required":
            return yield* new SharedUserSubscriptionAuthRequiredError({
              instanceId: resolution.instanceId,
              driver: resolution.driver,
              displayName: resolution.displayName,
            });
          case "forbidden":
            return yield* new SharedUserSubscriptionForbiddenError({ detail: resolution.detail });
        }
      },
    );

  return SharedUserSubscriptionService.of({
    ensureUserProviders,
    resolveCommandForSession,
  });
});

export const layer = Layer.effect(SharedUserSubscriptionService, make);
