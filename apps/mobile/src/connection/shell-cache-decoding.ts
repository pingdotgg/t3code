import { decodeStoredShellRows } from "@t3tools/client-runtime/platform";
import { deferPullRequests, detachPullRequests } from "@t3tools/client-runtime/state/shell";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/** Defer pull request decoding until after the thread list can paint. */
export const decodeStoredShellSnapshot = Effect.fnUntraced(function* (raw: string) {
  const parsed = yield* decodeJson(raw);
  const rawLinks = Predicate.isObject(parsed) ? detachPullRequests(parsed.snapshot) : [];
  const stored = yield* decodeStoredShellRows(parsed);
  return { ...stored, snapshot: deferPullRequests(stored.snapshot, rawLinks) };
});
