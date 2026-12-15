import { InboxError, type InboxPatchInput } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as GitHubPullRequestApi from "./GitHubPullRequestApi.ts";
import type * as GitHubRest from "./GitHubRest.ts";

const isInboxError = Schema.is(InboxError);

export const makeInboxPatch = (
  api: GitHubRest.GitHubRest["Service"],
  identity: GitHubPullRequestApi.GitHubPullRequestApi["Service"],
) =>
  Effect.fn("GitHubInbox.patch")(function* (input: InboxPatchInput) {
    const host = "github.com";
    if (/\/\.{1,2}$/.test(input.repository)) return yield* new InboxError({ reason: "failed" });
    return yield* identity
      .withVerifiedCredential({ host, cwd: ".", personal: true }, ({ accountId }) =>
        Effect.gen(function* () {
          if (accountId !== input.expectedAccountId)
            return yield* new InboxError({ reason: "account-changed" });
          // The live PR diff can advance while the user is marking the previous revision Done.
          const response = yield* api.rest({
            host,
            operation: "inboxPatch",
            path: `repos/${input.repository}/compare/${input.baseOid}...${input.headOid}`,
            accept: "application/vnd.github.diff",
            maxResponseBytes: 2_000_000,
            allowReserve: false,
          });
          return {
            patch: response.body,
            truncated:
              response.truncated ||
              response.invalidUtf8 ||
              response.body.split(/^diff --git /m).length > 300,
            nextCursor: null,
          };
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isInboxError(cause) ? cause : new InboxError({ reason: "failed", cause }),
        ),
      );
  });
