import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  StudioAppId,
  StudioPackFormat,
  StudioSaveToOutcome,
  StudioTabStatus,
} from "@t3tools/contracts/studio";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

/** Why a Studio tool call did not run; the message says what to do next. */
export class StudioToolError extends Schema.TaggedError<StudioToolError>()("StudioToolError", {
  reason: Schema.Literals([
    "studio-off",
    "unavailable",
    "no-host",
    "not-open",
    "unsupported",
    "timeout",
    "busy",
    "disconnected",
    "app-error",
    "wrong-app",
    "invalid-input",
    "too-large",
    "installing",
  ]),
  message: Schema.String,
}) {}

const StudioToolFailure = Schema.Union([StudioToolError, OrchestratorMcpFailure]);

const dependencies = [McpInvocationContext.McpInvocationContext];
// Writes act as the calling thread, which checks it is still live.
const writeDependencies = [...dependencies, ThreadManagementService.ThreadManagementService];

const Truncated = Schema.Boolean.annotate({
  description: "True when the result was cut to fit; `next` says how to see the rest.",
});
const Next = Schema.optional(
  Schema.String.annotate({ description: "What to call next, when there is a useful next step." }),
);

const StudioOpenAppInput = Schema.Struct({
  appId: Schema.optional(
    StudioAppId.annotate({
      description:
        "photocraft (photos, raster art), vectorcraft (vector art, SVG), figcraft (interface mockups), filmcraft (video), soundcraft (audio), pdfcraft (PDF comments, forms). Defaults to the app for `path` or `pack`.",
    }),
  ),
  path: Schema.optional(
    Schema.String.annotate({
      description:
        "Workspace-relative file, e.g. assets/logo.svg. Omit to show the app's current document, or a new one.",
    }),
  ),
  import: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "True adds exactly one `path`, `attachment` or `pack` to the open document instead of replacing it, e.g. a sample into SoundCraft (audio and MIDI).",
    }),
  ),
  attachment: Schema.optional(
    Schema.String.annotate({
      description:
        "With `import`, instead of `path`: this chat's attachment by filename (latest match) or id, e.g. song.wav.",
    }),
  ),
  pack: Schema.optional(
    Schema.String.annotate({
      description:
        "With `import`, instead of `path`: a studio_list_packs id. May download first; the call says when to repeat.",
    }),
  ),
  idempotencyKey: Schema.optional(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({
      description:
        "With `import`: any id you choose for this import, e.g. logo-1. Reuse it to retry a call that timed out; the file is added once.",
    }),
  ),
});

const StudioOpenAppResult = Schema.Struct({
  tab: StudioTabStatus.annotate({ description: "The Studio tab the app opened in." }),
  imported: Schema.optional(
    Schema.String.annotate({
      description: "With `import`: the file or pack asset sent to the open document.",
    }),
  ),
  next: Next,
});

const StudioOpenAppTool = Tool.make("studio_open_app", {
  description:
    "Start live Studio work the user watches: images, vector art, interface mockups, video, audio or PDFs. Not for UI built in code or assets edited as text: use file editing. A path or app switch replaces the document in this thread's own tab, and is refused while it has unsaved changes; a tab shared with this thread is left as is. `import` adds to an open own or shared tab. Returns the tab's status: app, document, `files` (can open and save) and `api` (takes commands).",
  parameters: StudioOpenAppInput,
  success: StudioOpenAppResult,
  failure: StudioToolFailure,
  dependencies: writeDependencies,
})
  .annotate(Tool.Title, "Open Studio app")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(Tool.Strict, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.threadsWhileStudioOn);

const StudioGetStatusInput = Schema.Struct({
  appId: Schema.optional(
    StudioAppId.annotate({ description: "Only tabs showing this app. Defaults to all." }),
  ),
});

const StudioGetStatusResult = Schema.Struct({
  tabs: Schema.Array(StudioTabStatus).annotate({
    description: "This thread's Studio tabs, and tabs other threads share with it.",
  }),
  truncated: Truncated,
  next: Next,
});

const StudioGetStatusTool = Tool.make("studio_get_status", {
  description:
    "Read this thread's own and shared Studio tabs as last reported: app, document path, unsaved changes (`dirty`), `files` and `api`. Fast and changes nothing; `api` true does not prove the app still answers. Use studio_inspect_app to check what a command changed.",
  parameters: StudioGetStatusInput,
  success: StudioGetStatusResult,
  failure: StudioToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Get Studio status")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(Tool.Strict, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.threadsWhileStudioOn);

const StudioListPacksInput = Schema.Struct({
  kind: Schema.optional(
    Schema.String.annotate({
      description: "Exact category, e.g. piano, drums.",
    }),
  ),
  format: Schema.optional(
    StudioPackFormat.annotate({
      description: "sf2: one SoundFont. sfz: zipped SFZ instruments.",
    }),
  ),
  query: Schema.optional(
    Schema.String.annotate({
      description: "Text in a pack's id or name, e.g. strings.",
    }),
  ),
});

export const StudioPackSummary = Schema.Struct({
  id: Schema.String.annotate({
    description: "studio_open_app `pack`, with import true. Not the imported asset's id.",
  }),
  name: Schema.String,
  format: StudioPackFormat,
  kind: Schema.String,
  sizeMiB: Schema.Number,
  licence: Schema.String,
  installed: Schema.Boolean.annotate({
    description: "Downloaded to this server, so an import starts at once.",
  }),
  downloadedMiB: Schema.optional(
    Schema.Number.annotate({ description: "While it downloads: how much has arrived." }),
  ),
  sfzPaths: Schema.optional(
    Schema.Array(Schema.String).annotate({
      description: "sfz: the instruments in the zip, each an `instrument` for sfz.load.",
    }),
  ),
});
export type StudioPackSummary = typeof StudioPackSummary.Type;

const StudioListPacksResult = Schema.Struct({
  packs: Schema.Array(StudioPackSummary),
  truncated: Truncated,
  next: Next,
});

const StudioListPacksTool = Tool.make("studio_list_packs", {
  description:
    "Browse SoundCraft instrument downloads by name, kind or format. Returns pack ids, licence, size and install state without downloading. Add one with studio_open_app, import true and `pack`. Built-in presets are commands: search studio_list_commands.",
  parameters: StudioListPacksInput,
  success: StudioListPacksResult,
  failure: StudioToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "List Studio instrument packs")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(Tool.Strict, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.threadsWhileStudioOn);

export const STUDIO_COMMANDS_DEFAULT_LIMIT = 40;
const STUDIO_COMMANDS_MAX_LIMIT = 100;
const STUDIO_QUERIES_MAX = 6;
const STUDIO_QUERY_MAX_CHARS = 80;

const ExpectedApp = (description: string) => Schema.optional(StudioAppId.annotate({ description }));

const StudioListCommandsInput = Schema.Struct({
  appId: ExpectedApp("Fail on a different app, e.g. soundcraft."),
  query: Schema.optional(
    Schema.String.annotate({
      description: "Id, label or menu text, e.g. audio.view. Omit both searches to browse.",
    }),
  ),
  queries: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isMaxLength(STUDIO_QUERY_MAX_CHARS)))
      .check(Schema.isMinLength(1), Schema.isMaxLength(STUDIO_QUERIES_MAX))
      .annotate({
        description: `Up to ${STUDIO_QUERIES_MAX} searches instead of query, e.g. ["tempo","new track"].`,
      }),
  ),
  limit: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: STUDIO_COMMANDS_MAX_LIMIT })).annotate(
      { description: `Total commands, default ${STUDIO_COMMANDS_DEFAULT_LIMIT}.` },
    ),
  ),
});

export const StudioCommandSummary = Schema.Struct({
  id: Schema.String.annotate({ description: "Pass to studio_run_command as `command`." }),
  label: Schema.optional(Schema.String),
  menu: Schema.optional(Schema.String.annotate({ description: "Menu path, e.g. Edit > Paste." })),
  params: Schema.optional(
    Schema.String.annotate({ description: "The command's parameters, as the app describes them." }),
  ),
  hintCut: Schema.optional(
    Schema.Boolean.annotate({ description: "True when `params` is the start of a longer hint." }),
  ),
  enabled: Schema.optional(Schema.Boolean),
  disabledReason: Schema.optional(
    Schema.String.annotate({ description: "Why the app can't run it now." }),
  ),
});
export type StudioCommandSummary = typeof StudioCommandSummary.Type;

const StudioListCommandsResult = Schema.Struct({
  matched: Schema.Int.annotate({ description: "How many distinct commands matched." }),
  commands: Schema.Array(StudioCommandSummary).annotate({ description: "Best matches first." }),
  suggestions: Schema.optional(
    Schema.Array(Schema.String).annotate({
      description: "When nothing matched: real ids close to the search. Check one before use.",
    }),
  ),
  groups: Schema.optional(
    Schema.Array(
      Schema.Struct({
        query: Schema.String,
        matched: Schema.Int,
        ids: Schema.Array(Schema.String).annotate({
          description: "This search's shown commands, best first.",
        }),
        suggestions: Schema.optional(Schema.Array(Schema.String)),
      }),
    ).annotate({ description: "With `queries`: each search's matches, in input order." }),
  ),
  truncated: Truncated,
  next: Next,
});

const StudioListCommandsTool = Tool.make("studio_list_commands", {
  description:
    "Find actions in the open app without running them. Search several actions together, or give an exact id for its whole parameter hint. Returns ids, labels, menus, hints and whether each can run now. Use studio_inspect_app for document ids and studio_run_command to act.",
  parameters: StudioListCommandsInput,
  success: StudioListCommandsResult,
  failure: StudioToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Find Studio commands")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(Tool.Strict, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.threadsWhileStudioOn);

const StudioScreenshotMetadata = Schema.Struct({
  mimeType: Schema.Literal("image/png"),
  width: Schema.Number,
  height: Schema.Number,
});

export const STUDIO_BATCH_MAX = 200;
export const STUDIO_RESULT_PAGE_DEFAULT = 50;
const STUDIO_RESULT_PAGE_MAX = 500;

const CommandParams = Schema.Record(Schema.String, Schema.Unknown);

const StudioRunCommandInput = Schema.Struct({
  command: Schema.optional(
    Schema.String.check(Schema.isMinLength(1)).annotate({
      description: "One listed id, e.g. event.tempo.",
    }),
  ),
  params: Schema.optional(
    CommandParams.annotate({
      description: 'Its arguments, per its `params` hint, e.g. {"bpm":120}.',
    }),
  ),
  commands: Schema.optional(
    Schema.Array(
      Schema.Struct({
        command: Schema.String.check(Schema.isMinLength(1)).annotate({
          description: "A listed id, e.g. track.new.",
        }),
        params: Schema.optional(
          CommandParams.annotate({ description: 'Its arguments, e.g. {"track":"$0.tracks.0"}.' }),
        ),
      }),
    )
      .check(Schema.isMaxLength(STUDIO_BATCH_MAX))
      .annotate({
        description: `Instead of command and params: up to ${STUDIO_BATCH_MAX} steps run in order, stopping at the first failure, e.g. [{"command":"track.new","params":{"kind":"instrument"}},{"command":"track.inspect","params":{"track":"$0.tracks.0"}}]. A string "$<step>.<path>" (zero-based) becomes that value of an earlier step's result; such strings always resolve.`,
      }),
  ),
  appId: ExpectedApp("Fail on a different app, e.g. soundcraft. Nothing runs."),
  look: Schema.optional(
    Schema.Boolean.annotate({
      description: "True adds one UI screenshot after the last command.",
    }),
  ),
  audio: Schema.optional(
    Schema.Boolean.annotate({
      description: "True attaches WAV audio the last command returns.",
    }),
  ),
  saveTo: Schema.optional(
    Schema.String.annotate({
      description:
        "Workspace path, e.g. out/mix.wav: writes the file the last command returns (dataBase64, as exports return), replacing a file of that name.",
    }),
  ),
  resultPath: Schema.optional(
    Schema.String.annotate({
      description: "One command only: a dot path into its result, e.g. clip.notes.0.",
    }),
  ),
  offset: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description:
        "Zero-based start in a listed result. Each page runs the command again, so page only reads.",
    }),
  ),
  limit: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: STUDIO_RESULT_PAGE_MAX })).annotate({
      description: `List page size, default ${STUDIO_RESULT_PAGE_DEFAULT}.`,
    }),
  ),
});

const studioRunCommandFields = {
  result: Schema.optional(
    Schema.Unknown.annotate({
      description: "What the app returned. When `truncated`, the start of its JSON text.",
    }),
  ),
  saveTo: Schema.optional(
    StudioSaveToOutcome.annotate({
      description: "With `saveTo`: saved, no-data (the command returned no file) or failed.",
    }),
  ),
  completed: Schema.optional(Schema.Int.annotate({ description: "Batch: items that ran." })),
  total: Schema.optional(
    Schema.Int.annotate({
      description: "Batch: items given. With resultPath on a list: the list's length.",
    }),
  ),
  results: Schema.optional(
    Schema.Array(Schema.Unknown).annotate({
      description: "Batch: each item's result, in order. `next` names any that were cut.",
    }),
  ),
  failedIndex: Schema.optional(
    Schema.Int.annotate({ description: "Batch: the item that failed; later items did not run." }),
  ),
  error: Schema.optional(Schema.String.annotate({ description: "Batch: why that item failed." })),
  truncated: Truncated,
  next: Next,
};

const studioMediaFields = {
  type: Schema.Literals(["image", "audio"]),
  mimeType: Schema.Literals(["image/png", "audio/wav"]),
  width: Schema.optional(Schema.Number),
  height: Schema.optional(Schema.Number),
  seconds: Schema.optional(Schema.Number),
  bytes: Schema.optional(Schema.Number),
};

/** What studio_run_command's structured content holds: PNGs and WAVs go in media blocks. */
export const StudioRunCommandMetadata = Schema.Struct({
  ...studioRunCommandFields,
  media: Schema.optional(
    Schema.Array(Schema.Struct(studioMediaFields)).annotate({
      description:
        "Images and audio taken out of the result, in the order of the result's media content; the result holds a marker where each was.",
    }),
  ),
  screenshot: Schema.optional(
    StudioScreenshotMetadata.annotate({
      description: "The PNG's size; the image is the result's image content.",
    }),
  ),
});

const StudioRunCommandResult = Schema.Struct({
  ...studioRunCommandFields,
  media: Schema.optional(
    Schema.Array(Schema.Struct({ ...studioMediaFields, data: Schema.String })),
  ),
  screenshot: Schema.optional(
    Schema.Struct({ ...StudioScreenshotMetadata.fields, data: Schema.String }),
  ),
});
export type StudioRunCommandResult = typeof StudioRunCommandResult.Type;

export const StudioRunCommandTool = Tool.make("studio_run_command", {
  description:
    "Run a listed command, or an ordered batch, live in the open app as if the user chose it. Edits can delete or replace content. Use studio_list_commands for ids and hints, and studio_inspect_app for existing object ids. Returns each result and the last command's images, with audio or a screenshot on request. A call that times out may still have run: inspect before you retry. An app's Save without a path saves through The Hub, which asks before writing a new file.",
  parameters: StudioRunCommandInput,
  success: StudioRunCommandResult,
  failure: StudioToolFailure,
  dependencies: writeDependencies,
})
  .annotate(Tool.Title, "Run Studio command")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(Tool.Strict, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.threadsWhileStudioOn);

const StudioInspectAppInput = Schema.Struct({
  aspect: Schema.Literals(["document", "ui", "screenshot"]).annotate({
    description:
      "document: structure (layers, objects, tracks). ui: panels, tools, selection. screenshot: a PNG.",
  }),
  resultPath: Schema.optional(
    Schema.String.annotate({ description: "Dot path in document or ui, e.g. tracks.0.clips." }),
  ),
  ids: Schema.optional(
    Schema.Boolean.annotate({ description: "True keeps ids, names and kinds of a listed path." }),
  ),
  offset: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: "Zero-based first list item.",
    }),
  ),
  limit: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: STUDIO_RESULT_PAGE_MAX })).annotate({
      description: `List page size, default ${STUDIO_RESULT_PAGE_DEFAULT}.`,
    }),
  ),
});

const studioInspectAppFields = {
  aspect: Schema.Literals(["document", "ui", "screenshot"]),
  data: Schema.optional(
    Schema.Unknown.annotate({
      description: "document or ui: the app's JSON. When `truncated`, the start of its JSON text.",
    }),
  ),
  total: Schema.optional(Schema.Int.annotate({ description: "A listed path's length." })),
  truncated: Truncated,
  next: Next,
};

/** What studio_inspect_app's structured content holds: the PNG itself goes in an image block. */
export const StudioInspectAppMetadata = Schema.Struct({
  ...studioInspectAppFields,
  screenshot: Schema.optional(
    StudioScreenshotMetadata.annotate({
      description: "screenshot: the PNG's size; the image is the result's image content.",
    }),
  ),
});

const StudioInspectAppResult = Schema.Struct({
  ...studioInspectAppFields,
  screenshot: Schema.optional(
    Schema.Struct({ ...StudioScreenshotMetadata.fields, data: Schema.String }),
  ),
});
export type StudioInspectAppResult = typeof StudioInspectAppResult.Type;

export const StudioInspectAppTool = Tool.make("studio_inspect_app", {
  description:
    "Read the open document's objects, the app's interface state, or a screenshot, without editing. Take ids from the current document before targeting existing objects; for a large document, select a list with resultPath and ids true. Use studio_list_commands for actions.",
  parameters: StudioInspectAppInput,
  success: StudioInspectAppResult,
  failure: StudioToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Inspect Studio app")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(Tool.Strict, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.threadsWhileStudioOn);

export const StudioStandardToolkit = Toolkit.make(
  StudioOpenAppTool,
  StudioGetStatusTool,
  StudioListCommandsTool,
  StudioListPacksTool,
);

export const StudioRunCommandToolkit = Toolkit.make(StudioRunCommandTool);

export const StudioInspectToolkit = Toolkit.make(StudioInspectAppTool);

export const StudioToolkit = Toolkit.make(
  StudioOpenAppTool,
  StudioGetStatusTool,
  StudioListCommandsTool,
  StudioListPacksTool,
  StudioRunCommandTool,
  StudioInspectAppTool,
);
