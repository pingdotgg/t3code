import {
  MOORAGE_ARTIFACT_FACT_MAX_LENGTH,
  type MoorageArtifact,
  MoorageArtifactRejectedError,
  type MoorageArtifactSummary,
  OrchestratorMcpFailure,
  type PreviewAutomationSnapshot,
  PreviewTabId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { McpSchema, Prompt, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as PreviewAutomationBroker from "../../mcp/PreviewAutomationBroker.ts";
import * as Snaps from "./Snaps.ts";

const SnapNumber = Schema.Int.check(Schema.isGreaterThan(0)).annotate({
  description: "The Snap's number, from snap_list.",
});
const Words = (description: string) =>
  Schema.String.check(Schema.isMaxLength(2_000)).annotate({ description });

const Fixed = Schema.NullOr(Schema.Struct({ at: Schema.String, what: Schema.String }));
const Thread = Schema.NullOr(
  Schema.Struct({ id: Schema.String, title: Schema.NullOr(Schema.String) }),
);

const SnapLine = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  fixed: Fixed,
  madeAt: Schema.String,
  madeBy: Schema.Literals(["person", "agent"]),
  thread: Thread,
});

const lineOf = (snap: MoorageArtifactSummary): typeof SnapLine.Type => ({
  number: snap.number,
  title: snap.title,
  fixed: snap.fixed ?? null,
  madeAt: snap.madeAt,
  madeBy: snap.madeBy.type,
  thread: snap.thread && { id: snap.thread.id, title: snap.thread.title },
});

const Picture = Schema.Struct({ mimeType: Schema.String, bytes: Schema.Uint8Array });

/** The bytes go to the model as an image block. The JSON result only says where they are. */
const PictureShownBelow = Schema.NullOr(Schema.String).pipe(
  Schema.decodeTo(
    Schema.NullOr(Picture),
    SchemaTransformation.transform({
      decode: (): typeof Picture.Type | null => null,
      encode: (picture): string | null => picture && "The image below",
    }),
  ),
);

const SnapRead = Schema.Struct({
  ...SnapLine.fields,
  words: Schema.String,
  /** Where it was taken and how, as its maker recorded it. */
  facts: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
  picture: PictureShownBelow,
});

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
];

const SnapListTool = Tool.make("snap_list", {
  description:
    "List Snaps: pictures people and agents took of a screen, usually of something wrong, named by their words. Newest first, 20 a page. Read one with snap_read.",
  parameters: Schema.Struct({
    fixed: Schema.optional(
      Schema.Boolean.annotate({ description: "false: only open Snaps; true: only fixed ones." }),
    ),
    words: Schema.optional(Words("Words in the title or its thread's name, or `#12`.")),
    before: Schema.optional(
      SnapNumber.annotate({ description: "Pass `next` from the last answer for older Snaps." }),
    ),
  }),
  success: Schema.Struct({ snaps: Schema.Array(SnapLine), next: Schema.NullOr(Schema.Number) }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "List Snaps")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const SnapReadTool = Tool.make("snap_read", {
  description:
    "Read a Snap: its picture with the marks drawn on it, its words, where it was taken, and whether it is fixed.",
  parameters: Schema.Struct({ number: SnapNumber }),
  success: SnapRead,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
  toModelOutput: ({ picture, ...snap }) => [
    Prompt.textPart({
      text: JSON.stringify({
        ...snap,
        picture: picture
          ? "The image below"
          : "Not available to you; rely on the Snap's words and facts.",
      }),
    }),
    ...(picture ? [Prompt.filePart({ mediaType: picture.mimeType, data: picture.bytes })] : []),
  ],
})
  .annotate(Tool.Title, "Read a Snap")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const SnapTakeTool = Tool.make("snap_take", {
  description:
    "Take a Snap of the page already open in your browser panel and keep it as proof that a fix works; the proof Snap itself is kept as fixed. People see it on the Artifacts page.",
  parameters: Schema.Struct({
    words: Words("What the Snap shows or proves; it becomes the Snap's title."),
    tabId: Schema.optional(
      PreviewTabId.annotate({
        description: "The browser panel's tab; its active tab if left out.",
      }),
    ),
  }),
  success: Schema.Struct({ number: Schema.Number, title: Schema.String, url: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [...dependencies, PreviewAutomationBroker.PreviewAutomationBroker],
})
  .annotate(Tool.Title, "Take a Snap of the browser")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const SnapMarkFixedTool = Tool.make("snap_mark_fixed", {
  description:
    "Mark a Snap fixed once what it shows is fixed, saying what fixed it, or reopen it with `reopen: true`.",
  parameters: Schema.Struct({
    number: SnapNumber,
    what: Schema.optional(Words("What fixed it, such as a commit, a change, or a proof Snap.")),
    reopen: Schema.optional(
      Schema.Boolean.annotate({
        description: "true opens a fixed Snap again, when what it shows is back. Give no `what`.",
      }),
    ),
  }),
  success: SnapLine,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Mark a Snap fixed")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const SnapToolkit = Toolkit.make(
  SnapListTool,
  SnapReadTool,
  SnapTakeTool,
  SnapMarkFixedTool,
);

const refused = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const isFailure = Schema.is(OrchestratorMcpFailure);

/** Storage and browser errors carry server-written messages, so the agent gets them as they are. */
const failureOf = (error: { readonly _tag: string; readonly message: string }) =>
  isFailure(error)
    ? error
    : new OrchestratorMcpFailure({
        code:
          error._tag === "MoorageArtifactsUnavailableError"
            ? "orchestration_error"
            : "invalid_request",
        message: error.message,
      });

const isRejected = Schema.is(MoorageArtifactRejectedError);

/** The store's own words name what may change on a Snap, which says nothing to an agent here. */
const snapOnly =
  (number: number) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.mapError(effect, (error) =>
      isRejected(error) && error.reason === "not-a-snap"
        ? refused(`Artifact ${number} is not a Snap; snap_list lists Snaps.`)
        : error,
    );

const readOf = (snap: MoorageArtifact, picture: Snaps.SnapPicture | null) => ({
  ...lineOf(snap),
  words: snap.words,
  facts: snap.facts,
  picture,
});

const handlers = Effect.gen(function* () {
  const found = yield* Effect.serviceOption(Snaps.Snaps);
  // Moorage Next's storage did not open; the tools stay listed and say so.
  const withSnaps = <A, E, R>(use: (snaps: Snaps.Snaps["Service"]) => Effect.Effect<A, E, R>) =>
    Option.match(found, {
      onNone: (): Effect.Effect<A, E | OrchestratorMcpFailure, R> =>
        Effect.fail(
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "This server could not open its artifact storage, so it has no Snaps.",
          }),
        ),
      onSome: use,
    });

  // Any thread may read every Snap: one a person takes belongs to no thread.
  return {
    snap_list: McpToolAccess.readsAsCaller(({ fixed, words, before }) =>
      withSnaps((snaps) =>
        snaps.list({
          limit: 20,
          ...(fixed === undefined ? {} : { fixed }),
          ...(words === undefined ? {} : { words }),
          ...(before === undefined ? {} : { before }),
        }),
      ).pipe(
        Effect.map((page) => ({ snaps: page.artifacts.map(lineOf), next: page.next })),
        Effect.mapError(failureOf),
      ),
    ),
    snap_read: McpToolAccess.readsAsCaller(({ number }) =>
      withSnaps((snaps) => snaps.read(number)).pipe(
        Effect.map(({ snap, picture }) => readOf(snap, picture)),
        snapOnly(number),
        Effect.mapError(failureOf),
      ),
    ),
    snap_take: McpToolAccess.actsAsCaller(({ words, tabId }) =>
      withSnaps((service) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
          const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
          // `screenshot` is capped at the width an agent's own look gets, which is plenty as proof.
          const shot = yield* broker.invoke<PreviewAutomationSnapshot>({
            scope,
            operation: "snapshot",
            input: {},
            ...(tabId === undefined ? {} : { tabId }),
          });
          const { mimeType, data } = shot.screenshot;
          if (mimeType !== "image/png" || !data) {
            return yield* refused("The browser gave no picture of the page.");
          }
          const snap = yield* service.keep({
            png: new Uint8Array(Buffer.from(data, "base64")),
            words,
            facts: [
              ["Taken from", "The agent's browser panel"],
              ["Page", shot.url.slice(0, MOORAGE_ARTIFACT_FACT_MAX_LENGTH)],
            ],
            threadId: scope.thread.threadId,
            providerInstanceId: scope.thread.providerInstanceId,
          });
          return { number: snap.number, title: snap.title, url: shot.url };
        }),
      ).pipe(Effect.mapError(failureOf)),
    ),
    snap_mark_fixed: McpToolAccess.writes(
      ({ number, what, reopen }) =>
        Effect.gen(function* () {
          if (reopen === true && what !== undefined) {
            return yield* refused("Give `what` to mark it fixed or `reopen: true`, not both.");
          }
          if (reopen !== true && !what?.trim()) {
            return yield* refused("Say what fixed it in `what`, or pass `reopen: true`.");
          }
          const snap = yield* withSnaps((snaps) =>
            snaps.markFixed(number, reopen === true ? null : { what: what ?? "" }),
          );
          return lineOf(snap);
        }).pipe(snapOnly(number), Effect.mapError(failureOf)),
      { linkedCallers: { refused: "change this environment's Snaps" } },
    ),
  } satisfies McpToolAccess.Handlers<typeof SnapToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(SnapToolkit, handlers);
