import type * as Cloudflare from "@alchemy.run/cloudflare";
import type * as Daytona from "@alchemy.run/daytona";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentWakeRpcs } from "@t3tools/contracts/sandbox";
import * as DaytonaSandboxProvisioner from "@t3tools/sandbox-core/daytona/DaytonaSandboxProvisioner";
import {
  EnvironmentSandboxRegistry,
  layerEnvironmentWakeRpcHandlers,
} from "@t3tools/sandbox-core/wake/SandboxWakeWorker";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import * as Alchemy from "alchemy";
import { R2Error } from "alchemy/Workers/Workerd/R2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as RpcTest from "effect/rpc/RpcTest";
import { expectTypeOf } from "vite-plus/test";

import type * as SandboxWake from "./sandboxWake.ts";

import { makeDeleteBackup } from "./sandboxBackupDeletion.ts";

const runtimeContext: Alchemy.BaseRuntimeContext = {
  Type: "test",
  id: "test",
  env: {},
  get: () => Effect.undefined,
  set: (key) => Effect.succeed(key),
};

describe("sandbox backup deletion", () => {
  it("provides the Worker's native R2 binding", () => {
    expectTypeOf<
      Extract<Layer.Services<typeof SandboxWake.layer>, Cloudflare.R2.ReadWriteBucket>
    >().toEqualTypeOf<never>();
  });
  it.effect(
    "deletes paginated account backups with provisioning off, retries failures and preserves other prefixes",
    () => {
      const userId = "user_acme";
      const environmentId = sandboxEnvironmentIdForUser(userId);
      const keys = new Set([
        ...Array.from(
          { length: 1001 },
          (_, index) => `${environmentId}/attachments/${String(index).padStart(4, "0")}`,
        ),
        `${environmentId}/db`,
        `${environmentId}/secrets/key`,
        `${environmentId}-other/db`,
        "other/db",
      ]);
      let failure: "sandbox" | "list" | "delete" | undefined = "sandbox";
      const batchSizes: number[] = [];
      const bucket: Pick<Cloudflare.R2.ReadWriteBucketClient, "list" | "delete"> = {
        list: (options) =>
          Effect.gen(function* () {
            expect(yield* Alchemy.RuntimeContext).toBe(runtimeContext);
            if (failure === "list")
              return yield* new R2Error({ message: "unavailable", cause: new Error() });
            const matching = [...keys]
              .sort()
              .filter(
                (key) =>
                  key.startsWith(options!.prefix!) &&
                  (options?.cursor === undefined || key > options.cursor),
              );
            const page = matching.slice(0, options?.limit);
            const objects = page.map((key) => ({
              key,
              version: "1",
              size: 0,
              etag: "etag",
              httpEtag: '"etag"',
              uploaded: DateTime.toDateUtc(DateTime.makeUnsafe(0)),
              checksums: { toJSON: () => ({}) },
              storageClass: "Standard",
              writeHttpMetadata: () => Effect.void,
            }));
            return matching.length > page.length
              ? { objects, delimitedPrefixes: [], truncated: true as const, cursor: page.at(-1)! }
              : { objects, delimitedPrefixes: [], truncated: false as const };
          }),
        delete: (batch) =>
          Effect.gen(function* () {
            expect(yield* Alchemy.RuntimeContext).toBe(runtimeContext);
            if (failure === "delete")
              return yield* new R2Error({ message: "unavailable", cause: new Error() });
            const names = typeof batch === "string" ? [batch] : batch;
            batchSizes.push(names.length);
            for (const key of names) keys.delete(key);
          }),
      };
      const client = {
        search: () =>
          Effect.succeed({ sandboxes: failure === "sandbox" ? [{ id: "pending" }] : [] }),
        delete: () => Effect.void,
      } as unknown as Daytona.CreateSandboxClient;
      const handlers = layerEnvironmentWakeRpcHandlers.pipe(
        Layer.provide(
          Layer.succeed(EnvironmentSandboxRegistry, { hasSandbox: () => Effect.succeed(false) }),
        ),
        Layer.provide(
          DaytonaSandboxProvisioner.layerDeleter(
            { client, runtimeContext },
            makeDeleteBackup(bucket, runtimeContext),
          ),
        ),
      );
      return Effect.gen(function* () {
        const rpc = yield* RpcTest.makeClient(EnvironmentWakeRpcs);
        expect(yield* rpc.ensureSandbox({ userId, linked: true })).toEqual({
          status: "unavailable",
        });
        for (const operation of ["sandbox", "list", "delete"] as const) {
          failure = operation;
          const result = yield* Effect.result(rpc.deleteSandbox({ userId }));
          expect(Result.isFailure(result) && result.failure).toMatchObject({
            _tag: "SandboxEnsureRpcError",
            reason: operation === "sandbox" ? "delete_pending" : "delete_failed",
          });
          expect(keys.has(`${environmentId}/db`)).toBe(true);
        }
        failure = undefined;
        yield* rpc.deleteSandbox({ userId });
        expect([...keys]).toEqual([`${environmentId}-other/db`, "other/db"]);
        expect(batchSizes).toEqual([1000, 3]);
        yield* rpc.deleteSandbox({ userId });
        expect(batchSizes).toEqual([1000, 3]);
      }).pipe(Effect.provide(handlers), Effect.scoped);
    },
  );
});
