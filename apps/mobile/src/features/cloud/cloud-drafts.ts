import { EnvironmentRegistry, removedWithRelay } from "@t3tools/client-runtime/connection";
import { Persistence } from "@t3tools/client-runtime/platform";
import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { msg, plural, part } from "gt-react-native";

import { connectionAtomRuntime } from "../../connection/runtime";
import { markedTextEnglish, type MarkedText } from "@t3tools/client-runtime/errors";
import { archiveCloudComposerDrafts } from "../../state/use-composer-drafts";

export class CloudDraftArchiveError extends Schema.TaggedError<CloudDraftArchiveError>()(
  "CloudDraftArchiveError",
  {
    environmentCount: Schema.Number,
    hasAccountId: Schema.Boolean,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg`${plural(
        { count: this.environmentCount },
        {
          other: part`Could not preserve local drafts for ${{ count: this.environmentCount }} cloud environments before sign-out.`,
        },
      )}`,
    ];
  }
}

export const removeCloudEnvironments = createRuntimeCommand(connectionAtomRuntime, {
  label: "cloud:preserve-drafts-and-remove-environments",
  execute: Effect.fn("removeCloudEnvironments")(function* (accountId: string | null) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const entries = yield* SubscriptionRef.get(registry.entries);
    const storage = yield* Persistence.ConnectionTargetStore;
    // Hosts the account stopped listing keep their drafts until this sign-out.
    const unlisted = (yield* storage.listUnlisted).filter((id) => !entries.has(id));
    const environmentIds = new Set([
      ...[...entries.values()].filter(removedWithRelay).map((entry) => entry.target.environmentId),
      ...unlisted,
    ]);
    // Backup failure must retain local file owners so a later sign-in can retry.
    yield* Effect.tryPromise({
      // Resolve draft owners against every environment, not just the removed ones.
      try: () =>
        archiveCloudComposerDrafts(accountId, environmentIds, [...entries.keys(), ...unlisted]),
      catch: (cause) =>
        new CloudDraftArchiveError({
          environmentCount: environmentIds.size,
          hasAccountId: accountId !== null,
          cause,
        }),
    });
    yield* registry.removeRelayEnvironments();
  }),
});
