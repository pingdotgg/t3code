import * as ThreadVisits from "@t3tools/client-runtime/state/thread-visits";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

const isDocumentViewed = () => document.visibilityState === "visible" && document.hasFocus();

// apps/web's document activity: a visit counts only while the user can see the page.
const changes = Stream.callback<boolean>((queue) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const update = () => {
        Queue.offerUnsafe(queue, isDocumentViewed());
      };
      document.addEventListener("visibilitychange", update);
      window.addEventListener("focus", update);
      window.addEventListener("blur", update);
      update();
      return update;
    }),
    (update) =>
      Effect.sync(() => {
        document.removeEventListener("visibilitychange", update);
        window.removeEventListener("focus", update);
        window.removeEventListener("blur", update);
      }),
  ),
).pipe(Stream.changes);

/** client-runtime's thread visits, counted while this page is visible and focused. */
export const layer = Layer.succeed(ThreadVisits.ThreadViewing, { changes });
