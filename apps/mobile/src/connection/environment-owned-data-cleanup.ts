import { safeErrorLogAttributes } from "@t3tools/client-runtime/errors";
import { Persistence } from "@t3tools/client-runtime/platform";
import { clearIssueCommentDraftsEnvironment } from "@t3tools/client-runtime/state/issues";
import { clearPullRequestDescriptionEditsEnvironment } from "@t3tools/client-runtime/state/pull-requests";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { appAtomRegistry } from "../state/atom-registry";
import { dropStartupShells } from "../state/startup-shells";
import { clearThreadComposerErrorsForEnvironment } from "../state/thread-composer-error";
import { clearThreadOutboxEnvironment } from "../state/thread-outbox-removal";
import { clearComposerDraftsEnvironment } from "../state/use-composer-drafts";
import { mobileThreadTriageOutboxStore } from "../state/thread-triage-outbox-storage";

class EnvironmentOwnedDataClearError extends Schema.TaggedError<EnvironmentOwnedDataClearError>()(
  "EnvironmentOwnedDataClearError",
  { cause: Schema.Defect() },
) {}

export const layer = Layer.succeed(
  Persistence.EnvironmentOwnedDataCleanup,
  Persistence.EnvironmentOwnedDataCleanup.of({
    clear: Effect.fn("Persistence.EnvironmentOwnedDataCleanup.clear")(function (environmentId) {
      // Each clear settles on its own: a failure must not interrupt a clear that is still running.
      const settle = (
        operation: "outbox" | "drafts",
        clear: (environmentId: EnvironmentId) => Promise<void>,
      ) =>
        Effect.tryPromise({
          try: () => clear(environmentId),
          catch: (cause) => new EnvironmentOwnedDataClearError({ cause }),
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not clear mobile environment-owned data.", {
              environmentId,
              operation,
              ...safeErrorLogAttributes(error.cause),
            }),
          ),
        );
      return Effect.all(
        [
          Effect.sync(() => dropStartupShells(environmentId)),
          settle("outbox", clearThreadOutboxEnvironment),
          settle("drafts", clearComposerDraftsEnvironment),
          Effect.sync(() => clearIssueCommentDraftsEnvironment(appAtomRegistry, environmentId)),
          Effect.sync(() =>
            clearPullRequestDescriptionEditsEnvironment(appAtomRegistry, environmentId),
          ),
          Effect.sync(() => clearThreadComposerErrorsForEnvironment(environmentId)),
          Effect.ignore(mobileThreadTriageOutboxStore.clearEnvironment(environmentId)),
        ],
        { concurrency: "unbounded", discard: true },
      );
    }),
  }),
);
