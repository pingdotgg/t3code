import type * as Cloudflare from "@alchemy.run/cloudflare";
import { EnvironmentWakeRpcs, SandboxEnsureRpcError } from "@t3tools/contracts/sandbox";
import type { EnvironmentId } from "@t3tools/contracts";
import * as DaytonaSandboxProvisioner from "@t3tools/sandbox-core/daytona/DaytonaSandboxProvisioner";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const isDeletionPending = Schema.is(DaytonaSandboxProvisioner.DaytonaDeletionPending);

export const makeDeleteBackup = (
  bucket: Pick<Cloudflare.R2.ReadWriteBucketClient, "list" | "delete">,
  runtimeContext: Alchemy.BaseRuntimeContext,
) =>
  Effect.fn("SandboxBackup.delete")(
    function* (environmentId: EnvironmentId) {
      let cursor: string | undefined;
      do {
        const page = yield* bucket.list({
          prefix: `${environmentId}/`,
          limit: 1000,
          ...(cursor === undefined ? {} : { cursor }),
        });
        if (page.objects.length > 0) {
          yield* bucket.delete(page.objects.map((object) => object.key));
        }
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor !== undefined);
    },
    Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
  );

// Deletion stays available when provisioning is off: old sandboxes and backups still exist.
export const layerSandboxDeletion = (
  sandboxes: DaytonaSandboxProvisioner.DaytonaSandboxes,
  deleteBackup: (environmentId: EnvironmentId) => Effect.Effect<void, Error>,
) => {
  const remove = DaytonaSandboxProvisioner.makeDelete(sandboxes, deleteBackup);
  return EnvironmentWakeRpcs.toLayerHandler(
    "deleteSandbox",
    Effect.fn("SandboxWake.deleteSandbox")(function* (request) {
      const environmentId = sandboxEnvironmentIdForUser(request.userId);
      yield* remove({ environmentId }).pipe(
        Effect.catch((cause) =>
          isDeletionPending(cause)
            ? Effect.fail(new SandboxEnsureRpcError({ environmentId, reason: "delete_pending" }))
            : Effect.logWarning("Sandbox request failed", {
                environmentId,
                reason: "delete_failed",
                cause,
              }).pipe(
                Effect.andThen(
                  Effect.fail(
                    new SandboxEnsureRpcError({ environmentId, reason: "delete_failed" }),
                  ),
                ),
              ),
        ),
      );
    }),
  );
};
