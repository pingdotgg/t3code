import { ATTACHMENT_UPLOAD_URL_TTL_MS } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

// The 24-hour sweep starts at upload completion, possibly one upload-URL lifetime after issue.
const OWNER_TTL_MS = 24 * 60 * 60 * 1000 + ATTACHMENT_UPLOAD_URL_TTL_MS;

const make = Effect.sync(() => {
  const owners = new Map<string, { readonly owner: string; readonly issuedAt: number }>();
  return {
    record: Effect.fn("PendingUploadOwners.record")(function* (id: string, owner: string) {
      const now = yield* Clock.currentTimeMillis;
      for (const [expiredId, entry] of owners) {
        if (now - entry.issuedAt > OWNER_TTL_MS) owners.delete(expiredId);
      }
      owners.set(id, { owner, issuedAt: now });
    }),
    has: (id: string) => owners.has(id),
    owns: (id: string, owner: string) => owners.get(id)?.owner === owner,
    forget: (id: string) => Effect.sync(() => void owners.delete(id)),
  };
});

export class PendingUploadOwners extends Context.Service<
  PendingUploadOwners,
  Effect.Success<typeof make>
>()("t3/assets/PendingUploadOwners") {}

export const layer = Layer.effect(PendingUploadOwners, make);
