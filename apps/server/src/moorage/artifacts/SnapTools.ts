import {
  type MoorageArtifact,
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
    before: Schema.optional(SnapNumber.annotate({ description: "`next` of the page before." })),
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
  .annotate(Tool.OpenWorld, false);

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
        picture: picture ? "The image below" : "Not available here; it is on the Artifacts page.",
      }),
    }),
    ...(picture ? [Prompt.filePart({ mediaType: picture.mimeType, data: picture.bytes })] : []),
  ],
})
  .annotate(Tool.Title, "Read a Snap")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const SnapTakeTool = Tool.make("snap_take", {
  description:
    "Take a Snap of your browser panel's page and keep it, such as proof that a fix works. People see it on the Artifacts page.",
  parameters: Schema.Struct({
    words: Words("What the Snap shows or proves."),
    tabId: Schema.optional(PreviewTabId),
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
    reopen: Schema.optional(Schema.Boolean),
  }),
  success: SnapLine,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Mark a Snap fixed")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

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

const readOf = (snap: MoorageArtifact, picture: Snaps.SnapPicture | null) => ({
  ...lineOf(snap),
  words: snap.words,
  facts: snap.facts,
  picture,
});

const pngOf = (shot: PreviewAutomationSnapshot) => {
  const data = shot.fullScreenshot?.data ?? shot.screenshot.data;
  return shot.screenshot.mimeType === "image/png" && data
    ? new Uint8Array(Buffer.from(data, "base64"))
    : undefined;
};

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

  return {
    snap_list: McpToolAccess.reads(({ fixed, words, before }) =>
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
    snap_read: McpToolAccess.reads(({ number }) =>
      withSnaps((snaps) => snaps.read(number)).pipe(
        Effect.map(({ snap, picture }) => readOf(snap, picture)),
        Effect.mapError(failureOf),
      ),
    ),
    snap_take: McpToolAccess.actsAsCaller(({ words, tabId }) =>
      withSnaps((service) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
          const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
          const shot = yield* broker.invoke<PreviewAutomationSnapshot>({
            scope,
            operation: "snapshot",
            input: { fullScreenshot: true },
            ...(tabId === undefined ? {} : { tabId }),
          });
          const png = pngOf(shot);
          if (png === undefined) return yield* refused("The browser gave no picture of the page.");
          const snap = yield* service.keep({
            png,
            words,
            facts: [
              ["Taken from", "The agent's browser panel"],
              ["Page", shot.url],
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
          if (reopen !== true && !what?.trim()) {
            return yield* refused("Say what fixed it in `what`, or pass `reopen: true`.");
          }
          const snap = yield* withSnaps((snaps) =>
            snaps.markFixed(number, reopen === true ? null : { what: what ?? "" }),
          );
          return lineOf(snap);
        }).pipe(Effect.mapError(failureOf)),
      { linkedCallers: { refused: "change this environment's Snaps" } },
    ),
  } satisfies McpToolAccess.Handlers<typeof SnapToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(SnapToolkit, handlers);
