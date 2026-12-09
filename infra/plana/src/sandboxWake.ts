// @effect-diagnostics anyUnknownInErrorContext:off - Cloudflare.RpcWorker exposes framework-owned requirements.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Daytona from "@alchemy.run/daytona";
import * as DaytonaSandboxProvisioner from "@t3tools/sandbox-core/daytona/DaytonaSandboxProvisioner";
import {
  SandboxWakeWorker,
  layerEnvironmentWakeRpcHandlers,
  makeSandboxWakeHttpEffect,
} from "@t3tools/sandbox-core/wake/SandboxWakeWorker";
import type * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { makeDeleteBackup } from "./sandboxBackupDeletion.ts";
import { PlanaSandboxBackups, SandboxBackupApi } from "./sandboxBackup.ts";
import { PlanaSandboxImage } from "./sandboxImage.ts";

/** Set in a new sandbox's env when set here. Values are never logged. */
const SANDBOX_ENV_NAMES = [
  "T3CODE_CLERK_PUBLISHABLE_KEY",
  "T3CODE_CLERK_JWT_TEMPLATE",
  "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
  "T3CODE_HOSTED_APP_URL",
  // The sandbox runs as root; Claude Code allows full-access mode there only with this set.
  "IS_SANDBOX",
] as const;

/**
 * Creates an account's sandbox on sign-in when `PLANA_SANDBOX_PROVISIONING` is `on` and
 * `T3CODE_RELAY_URL` names the relay the sandbox links to. Otherwise the worker creates and wakes
 * nothing. Sandboxes fetch their account's selected organization policy through the relay.
 */
const makeProvisionerLayer = Effect.fn("SandboxWake.makeProvisionerLayer")(function* (
  sandboxes: DaytonaSandboxProvisioner.DaytonaSandboxes,
) {
  const provisioning = yield* Config.option(Config.String("PLANA_SANDBOX_PROVISIONING"));
  const relayUrl = yield* Config.option(Config.NonEmptyString("T3CODE_RELAY_URL"));
  if (Option.getOrUndefined(provisioning) !== "on") {
    return Layer.empty;
  }
  if (Option.isNone(relayUrl)) {
    return yield* Effect.die(
      "PLANA_SANDBOX_PROVISIONING is on, so set T3CODE_RELAY_URL (the relay URL new sandboxes link to)",
    );
  }
  const backupKey = Option.filter(
    yield* Config.option(Config.Redacted("PLANA_SANDBOX_BACKUP_KEY")),
    (value) => Redacted.value(value).trim().length > 0,
  );
  if (Option.isNone(backupKey)) {
    yield* Effect.logWarning(
      "PLANA_SANDBOX_BACKUP_KEY is not set, so new sandboxes are not backed up",
    );
  }
  const backupApiUrl = yield* (yield* Cloudflare.Worker.ref(SandboxBackupApi)).url;
  const env: Record<string, string> = {
    // Sandboxes fetch org policy through the relay's GET /v1/host/policy using their existing
    // relay credential, so org switches and secret rotations apply live without frozen env vars.
    T3CODE_RELAY_POLICY: "1",
  };
  for (const name of SANDBOX_ENV_NAMES) {
    const value = yield* Config.option(Config.Redacted(name));
    if (Option.isSome(value)) {
      env[name] = Redacted.value(value.value);
    }
  }
  return Layer.unwrap(
    Effect.gen(function* () {
      const credentialsUrl = yield* backupApiUrl;
      if (Option.isSome(backupKey) && credentialsUrl === undefined) {
        yield* Effect.logWarning(
          "PlanaSandboxBackupApi has no URL, so new sandboxes are not backed up",
        );
      }
      return DaytonaSandboxProvisioner.layerProvisioner({
        sandboxes,
        relayUrl: relayUrl.value,
        env,
        ...(Option.isSome(backupKey) && credentialsUrl !== undefined
          ? { backup: { credentialsUrl, key: backupKey.value } }
          : {}),
      });
    }),
  );
});

/**
 * Creates, wakes and restarts an account's Daytona sandbox for the relay. The relay binds this
 * Worker with `RELAY_SANDBOX_WAKE_STACK=PlanaSandboxWake` and calls it from the account's
 * SandboxWakeObject, which waits in the background, so a wake may take Daytona's full deadline.
 */
export const layer = SandboxWakeWorker.make(
  {
    main: import.meta.filename,
    compatibility: { date: "2026-09-11", flags: ["nodejs_compat"] },
    // Only the relay's service binding may call this; it resumes sandboxes by environment id.
    workersDev: false,
  },
  Effect.gen(function* () {
    // A key held as a secret rather than one Alchemy mints, so deploys need no Daytona user session.
    const apiKey = yield* Config.schema(
      Schema.RedactedFromValue(Schema.NonEmptyString),
      "DAYTONA_SANDBOX_WAKE_API_KEY",
    );
    // Every sandbox lives in the Daytona project this key belongs to and boots from the image.
    const client = yield* Daytona.CreateSandbox(PlanaSandboxImage, { apiKey });
    const runtimeContext: Alchemy.BaseRuntimeContext = yield* Cloudflare.Worker;
    const sandboxes = { client, runtimeContext };
    const bucket = yield* Cloudflare.R2.ReadWriteBucket(PlanaSandboxBackups);
    const deleteBackup = makeDeleteBackup(bucket, runtimeContext);
    const handlers = layerEnvironmentWakeRpcHandlers.pipe(
      Layer.provide(yield* makeProvisionerLayer(sandboxes)),
      Layer.provide(DaytonaSandboxProvisioner.layerDeleter(sandboxes, deleteBackup)),
      Layer.provide(DaytonaSandboxProvisioner.layerRegistry(sandboxes)),
    );
    return makeSandboxWakeHttpEffect.pipe(Effect.provide(handlers));
  }).pipe(Effect.provide([Daytona.CreateSandboxHttp, Cloudflare.R2.ReadWriteBucketBinding])),
);

export default layer;
