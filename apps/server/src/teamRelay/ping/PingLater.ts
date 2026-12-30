import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { typedEntries, type PingStore } from "./pingStore.ts";

/** Leave the due time for Activity. The winning computer tells its clients through the change
 * stream. Stagger the other keys to let that change arrive before they take over. */
export const remindDue = Effect.fn("PingLater.remindDue")(function* (store: PingStore) {
  const doc = typedEntries("later", store.entries("later"));
  let next = Number.POSITIVE_INFINITY;
  if (doc.doc !== "later") return next;
  const now = yield* Clock.currentTimeMillis;
  const offset = store.keys().filter((key) => key < store.me).length * 3000;
  let retry = false;
  for (const { id, value, updatedAt } of doc.entries) {
    if (
      value?.state !== "in_progress" ||
      value.remindAt === undefined ||
      value.notifiedBy ||
      value.conversationKey?.startsWith("c:")
    )
      continue;
    const due = value.remindAt + offset;
    if (due > now) next = Math.min(due, next);
    else
      yield* store
        .update({
          doc: "later",
          changes: [
            { id, value: { ...value, notifiedBy: store.me }, expectedUpdatedAt: updatedAt },
          ],
        })
        .pipe(
          Effect.catch(() =>
            Effect.sync(() => {
              retry = true;
            }),
          ),
        );
  }
  return retry ? Math.min(next, now + 60000) : next;
});
