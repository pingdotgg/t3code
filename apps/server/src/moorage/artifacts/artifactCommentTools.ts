import {
  MOORAGE_ARTIFACT_COMMENT_MAX_LENGTH,
  MoorageArtifactComment,
  MoorageArtifactKind,
  MoorageArtifactSpot,
  OrchestratorMcpFailure,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ArtifactComments from "./ArtifactComments.ts";
import * as ArtifactStore from "./ArtifactStore.ts";

const LISTED = 30;
/** Only this many of the newest open comments are given, and of the newest resolved ones. */
const OPEN_GIVEN = 50;
const RESOLVED_GIVEN = 5;

const ArtifactNumber = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [McpInvocationContext.McpInvocationContext],
};

const ListedArtifact = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  kind: MoorageArtifactKind,
  madeAt: Schema.String,
});

const ArtifactCommentsTool = Tool.make("artifact_comments", {
  ...shared,
  description:
    "Read the comments and versions of an artifact (a kept page, picture or file) this thread made. Without `number`, list this thread's artifacts. With it, get the newest open comments on every version, each with its `version`, and the newest resolved ones.",
  parameters: Schema.Struct({ number: Schema.optional(ArtifactNumber) }),
  success: Schema.Union([
    Schema.Struct({ artifacts: Schema.Array(ListedArtifact) }),
    Schema.Struct({
      artifact: ListedArtifact,
      versions: Schema.Array(Schema.Struct({ number: Schema.Number, version: Schema.Number })),
      comments: Schema.Array(
        Schema.Struct({ ...MoorageArtifactComment.fields, version: Schema.Number }),
      ),
      /** Older open comments that were left out. */
      openNotShown: Schema.Number,
      /** Older resolved comments that were left out. */
      resolvedNotShown: Schema.Number,
    }),
  ]),
})
  .annotate(Tool.Title, "Read artifact comments")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ArtifactCommentTool = Tool.make("artifact_comment", {
  ...shared,
  // Checks that the calling thread may still act, as every tool that acts for it does.
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
  description:
    "Comment on an artifact this thread made; the user sees it beside it. `spot` pins it to a place (0-1 from the top left). To resolve or reopen a comment, give only `resolve`.",
  parameters: Schema.Struct({
    number: Schema.optional(ArtifactNumber),
    text: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(MOORAGE_ARTIFACT_COMMENT_MAX_LENGTH)),
    ),
    spot: Schema.optional(MoorageArtifactSpot),
    resolve: Schema.optional(Schema.Struct({ id: Schema.Number, resolved: Schema.Boolean })),
  }),
  success: MoorageArtifactComment,
})
  .annotate(Tool.Title, "Comment on an artifact")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

/** Moorage Next's own tools: agents read and write comments on what their thread made. */
export const ArtifactCommentToolkit = Toolkit.make(ArtifactCommentsTool, ArtifactCommentTool);

const failure = (code: "invalid_request" | "orchestration_error", message: string) =>
  new OrchestratorMcpFailure({ code, message });

const callerThread = Effect.map(
  McpInvocationContext.McpInvocationContext,
  (scope) => scope.thread!,
);

const asFailure = (error: { readonly _tag: string; readonly message: string }) =>
  failure(
    error._tag === "MoorageArtifactsUnavailableError" ? "orchestration_error" : "invalid_request",
    error.message,
  );

const listed = (artifact: {
  readonly number: number;
  readonly title: string;
  readonly kind: MoorageArtifactKind;
  readonly madeAt: string;
}) => ({
  number: artifact.number,
  title: artifact.title,
  kind: artifact.kind,
  madeAt: artifact.madeAt,
});

/** Looked up once: the storage may not have opened, and then the tools say so. */
const handlers = Effect.gen(function* () {
  const store = yield* Effect.serviceOption(ArtifactStore.ArtifactStore);
  const kept = yield* Effect.serviceOption(ArtifactComments.ArtifactComments);
  const opened =
    Option.isNone(store) || Option.isNone(kept)
      ? Effect.fail(failure("orchestration_error", "Artifacts are off on this server."))
      : Effect.succeed({ store: store.value, comments: kept.value });
  return {
    artifact_comments: McpToolAccess.readsAsCaller(({ number }) =>
      Effect.gen(function* () {
        const { store, comments } = yield* opened;
        const { threadId } = yield* callerThread;
        if (number === undefined) {
          const page = yield* store.list({ threadId, newest: true, limit: LISTED });
          return { artifacts: page.artifacts.map(listed) };
        }
        const artifact = yield* store.get(number);
        if (artifact.thread?.id !== threadId || artifact.removedAt !== null) {
          return yield* failure("invalid_request", `This thread made no artifact ${number}.`);
        }
        const live = (yield* store.versionsOf(number)).filter(
          (version) => version.removedAt === null,
        );
        const versions = live.map(({ number, version }) => ({ number, version }));
        // One that was never made again has no versions, and is version 1.
        const versionOf = new Map(versions.map((entry) => [entry.number, entry.version]));
        const on = versions.length > 0 ? [...versionOf.keys()] : [number];
        const all = (yield* comments.ofEach(on)).map(({ number, comment }) => ({
          ...comment,
          version: versionOf.get(number) ?? 1,
        }));
        const open = all.filter((comment) => comment.resolvedAt === null);
        const resolved = all.filter((comment) => comment.resolvedAt !== null);
        const givenOpen = open
          .toSorted((a, b) => a.madeAt.localeCompare(b.madeAt))
          .slice(-OPEN_GIVEN);
        const givenResolved = resolved
          .toSorted((a, b) => a.resolvedAt!.localeCompare(b.resolvedAt!))
          .slice(-RESOLVED_GIVEN);
        const given = new Set([...givenOpen, ...givenResolved]);
        return {
          artifact: listed(artifact),
          versions,
          comments: all.filter((comment) => given.has(comment)),
          openNotShown: open.length - givenOpen.length,
          resolvedNotShown: resolved.length - givenResolved.length,
        };
      }).pipe(
        Effect.catchTags({
          MoorageArtifactNotFoundError: (error) => Effect.fail(asFailure(error)),
          MoorageArtifactsUnavailableError: (error) => Effect.fail(asFailure(error)),
          SqlError: () =>
            Effect.fail(failure("orchestration_error", "Artifacts could not be read.")),
        }),
      ),
    ),
    artifact_comment: McpToolAccess.actsAsCaller(({ number, text, spot, resolve }) =>
      Effect.gen(function* () {
        const { comments } = yield* opened;
        const { threadId, providerInstanceId } = yield* callerThread;
        if (resolve !== undefined) {
          if (text !== undefined || spot !== undefined) {
            return yield* failure(
              "invalid_request",
              "Give `resolve` alone, without text or a spot.",
            );
          }
          return yield* comments.resolve({ ...resolve, threadId });
        }
        if (number === undefined || text === undefined) {
          return yield* failure("invalid_request", "Give the artifact's `number` and the `text`.");
        }
        return yield* comments.add({
          number,
          text,
          spot: spot ?? null,
          spotWidth: null,
          madeBy: { type: "agent", providerInstanceId },
          threadId,
        });
      }).pipe(
        Effect.catchTags({
          MoorageArtifactNotFoundError: ({ number }) =>
            Effect.fail(failure("invalid_request", `This thread made no artifact ${number}.`)),
          MoorageArtifactCommentNotFoundError: (error) => Effect.fail(asFailure(error)),
          MoorageArtifactRejectedError: (error) => Effect.fail(asFailure(error)),
          MoorageArtifactsUnavailableError: (error) => Effect.fail(asFailure(error)),
        }),
      ),
    ),
  } satisfies McpToolAccess.Handlers<typeof ArtifactCommentToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(ArtifactCommentToolkit, handlers);
