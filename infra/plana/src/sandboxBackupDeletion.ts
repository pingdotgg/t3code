import type * as Cloudflare from "@alchemy.run/cloudflare";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";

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
