import {
  isStudioWorkspaceRelativePath,
  STUDIO_APPS,
  type StudioAppId,
  StudioSaveToReply,
  type StudioSaveToOutcome,
  studioApp,
  studioAppForPath,
  studioAppImports,
  studioTabReachableFrom,
  StudioTabStatus,
} from "@t3tools/contracts/studio";
import { isEmptyStudioCommandList, normalizeStudioCommands } from "@t3tools/shared/studioCommands";
import { MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH } from "@t3tools/shared/toolOutput";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  StudioAutomationBroker,
  type StudioAutomationInvokeInput,
} from "../../../studio/StudioAutomationBroker.ts";
import { StudioPacks } from "../../../studio/StudioPacks.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { callerAttachment, type ThreadAttachments, threadAttachments } from "./attachmentImport.ts";
import { extractMedia, mediaNote, screenshotOf } from "./commandMedia.ts";
import { findCommands } from "./commandSearch.ts";
import { listPacks, openPack, PACK_IMPORT_TIMEOUT_MS } from "./packImport.ts";
import { type CallKind, commandRefused, studioError, toStudioToolError } from "./refusals.ts";
import {
  cut,
  describeKeys,
  describeShape,
  fitResults,
  jsonText,
  listIds,
  readPath,
  resolveReferences,
  UnresolvedReference,
} from "./commandResults.ts";
import {
  STUDIO_BATCH_MAX,
  STUDIO_COMMANDS_DEFAULT_LIMIT,
  STUDIO_RESULT_PAGE_DEFAULT,
  StudioInspectToolkit,
  StudioRunCommandToolkit,
  type StudioRunCommandResult,
  StudioStandardToolkit,
  StudioToolError,
  StudioToolkit,
} from "./tools.ts";

type Broker = StudioAutomationBroker["Service"];

/** JSON text per result, with margin for the text mirror's escaping under the 10,000-token budget (CALL-05). */
export const MAX_RESULT_CHARS = 20_000;
const MAX_TABS = 20;
const MAX_FIELD_CHARS = 160;
const MAX_APP_MESSAGE_CHARS = 500;

/** The broker waits this long for the window; the audit timeout is longer so this message wins. */
const READ_TIMEOUT_MS = 20_000;
// A first open can download and unpack the app's build.
const OPEN_TIMEOUT_MS = 60_000;
const RUN_TIMEOUT_MS = 60_000;
/** With `saveTo` the window waits for the user to answer its save prompt. */
const SAVE_TO_TIMEOUT_MS = 300_000;
const READ_AUDIT_TIMEOUT = Duration.seconds(30);
// A pack import reads the catalog, waits for its download (bounded), then for the window's fetch.
const OPEN_AUDIT_TIMEOUT = Duration.millis(PACK_IMPORT_TIMEOUT_MS + 120_000);
const RUN_AUDIT_TIMEOUT = Duration.seconds(330);
/** A batch's items share one deadline, under RUN_AUDIT_TIMEOUT with room for the final screenshot. */
const BATCH_TIMEOUT_MS = 290_000;
const MIN_BATCH_ITEM_MS = 1_000;
/** Room in a batch's result for its counts, error and next step. */
const BATCH_ENVELOPE_CHARS = 2_000;

const invoke = (broker: Broker, input: StudioAutomationInvokeInput, kind: CallKind) =>
  broker.invoke(input).pipe(Effect.mapError((error) => toStudioToolError(error, kind)));

const decodeSaveToReply = Schema.decodeUnknownOption(StudioSaveToReply);

const nextAfterSaveTo = (outcome: StudioSaveToOutcome): string | undefined => {
  switch (outcome.status) {
    case "saved":
      return undefined;
    case "declined":
      return "The user declined the save; nothing was written. Ask them before you try again.";
    case "no-data":
      return "The command returned no file. Run the app's Save without a path and without saveTo (The Hub asks the user where it goes), or find an export command with studio_list_commands.";
    case "failed":
      return `Nothing was written: ${cut(outcome.reason, MAX_APP_MESSAGE_CHARS)}`;
  }
};

const decodeTabStatus = Schema.decodeUnknownOption(StudioTabStatus);

/** JSON as the result; past the budget, the start of its text and `truncated`. */
const boundJson = (value: unknown): { readonly value: unknown; readonly truncated: boolean } => {
  if (value === undefined) return { value: undefined, truncated: false };
  let text: string;
  try {
    text = JSON.stringify(value) ?? "null";
  } catch {
    return { value: String(value), truncated: false };
  }
  return text.length <= MAX_RESULT_CHARS
    ? { value, truncated: false }
    : { value: cut(text, MAX_RESULT_CHARS), truncated: true };
};

const nextAfterOpen = (tab: StudioTabStatus): string =>
  tab.api
    ? "Find commands with studio_list_commands (search 'new' to start a document); look with studio_inspect_app."
    : "This app takes no commands from agents yet; look with studio_inspect_app or ask the user to edit.";

/** Sends an `open` and reads the tab status the window answers with. */
export const openedTab = Effect.fn("StudioTools.openedTab")(function* (
  broker: Broker,
  request: Omit<StudioAutomationInvokeInput, "timeoutMs">,
  appId: StudioAppId,
  timeoutMs: number = OPEN_TIMEOUT_MS,
) {
  const raw = yield* invoke(
    broker,
    { ...request, timeoutMs },
    request.import === true ? "import" : "open",
  );
  const tab = Option.getOrUndefined(decodeTabStatus(raw));
  if (tab === undefined) {
    return yield* studioError(
      "app-error",
      `Studio opened ${studioApp(appId).name} but reported no status. Call studio_get_status.`,
    );
  }
  return tab;
});

const IMPORT_NEXT = (appId: StudioAppId, name: string) =>
  `Sent ${cut(name, MAX_FIELD_CHARS)} to ${studioApp(appId).name} as a dropped file; it may also have placed it on a new track. Don't import it again to find it: ${
    appId === "soundcraft"
      ? "get its asset id with assets.list (studio_run_command), then use it, e.g. sampler.load, and mute or remove that track if you only need the sample."
      : appId === "filmcraft"
        ? "find its item id with project.inspect (studio_run_command), then place it with timeline.place."
        : "check the document with studio_inspect_app."
  }`;

const cannotImport = (appId: StudioAppId, name: string) => {
  const app = studioApp(appId);
  const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  const importers = STUDIO_APPS.filter((other) => studioAppImports(other, name));
  const elsewhere =
    importers.length === 0
      ? ""
      : ` ${importers.map((other) => other.name).join(" and ")} can: pass appId ${importers[0]!.id}.`;
  return studioError(
    "invalid-input",
    `${app.name} can't import .${cut(extension, MAX_FIELD_CHARS)} files into an open document.${elsewhere} Leave import off to open it in place of the document.`,
  );
};

export const openApp = Effect.fn("StudioTools.openApp")(function* <R>(
  broker: Broker,
  threadId: string | null,
  input: {
    readonly appId?: StudioAppId | undefined;
    readonly path?: string | undefined;
    readonly import?: boolean | undefined;
    readonly attachment?: string | undefined;
    readonly idempotencyKey?: string | undefined;
  },
  attachments: ThreadAttachments<R>,
) {
  const importKey = input.idempotencyKey === undefined ? {} : { importKey: input.idempotencyKey };
  if (input.attachment !== undefined) {
    if (input.path !== undefined) {
      return yield* studioError("invalid-input", "Pass path or attachment, not both.");
    }
    if (input.import !== true) {
      return yield* studioError(
        "invalid-input",
        "attachment works only with import: true, adding it to the open document.",
      );
    }
    const attachment = yield* callerAttachment(threadId, input.attachment, attachments);
    const appId = input.appId ?? studioAppForPath(attachment.name)?.id;
    if (appId === undefined) {
      return yield* studioError(
        "invalid-input",
        `No Studio app imports ${cut(attachment.name, MAX_FIELD_CHARS)}. Pass appId to choose one.`,
      );
    }
    // The name decides the type here and in the window, and is the name the app receives.
    if (!studioAppImports(studioApp(appId), attachment.name)) {
      return yield* cannotImport(appId, attachment.name);
    }
    const tab = yield* openedTab(
      broker,
      {
        threadId,
        operation: "open",
        appId,
        import: true,
        attachment,
        expectAppId: appId,
        ...importKey,
      },
      appId,
    );
    return { tab, imported: attachment.name, next: IMPORT_NEXT(appId, attachment.name) };
  }
  if (input.path !== undefined && !isStudioWorkspaceRelativePath(input.path)) {
    return yield* studioError(
      "invalid-input",
      "studio_open_app takes a path relative to the project, such as assets/logo.svg.",
    );
  }
  const appId =
    input.appId ?? (input.path === undefined ? undefined : studioAppForPath(input.path)?.id);
  if (appId === undefined) {
    return yield* studioError(
      "invalid-input",
      input.path === undefined
        ? "Pass appId, path, or both."
        : `No Studio app opens ${cut(input.path, MAX_FIELD_CHARS)}. Pass appId to choose one.`,
    );
  }
  const importing = input.import === true;
  if (importing) {
    if (input.path === undefined) {
      return yield* studioError("invalid-input", "import takes the path of the file to add.");
    }
    if (!studioAppImports(studioApp(appId), input.path)) {
      return yield* cannotImport(appId, input.path);
    }
  }
  const tab = yield* openedTab(
    broker,
    {
      threadId,
      operation: "open",
      appId,
      ...(input.path === undefined ? {} : { path: input.path }),
      // Only into a tab of the caller's already showing the app: never a new or replaced one.
      ...(importing ? { import: true, expectAppId: appId, ...importKey } : {}),
    },
    appId,
  );
  if (importing && input.path !== undefined) {
    return { tab, imported: input.path, next: IMPORT_NEXT(appId, input.path) };
  }
  return { tab, next: nextAfterOpen(tab) };
});

export const getStatus = Effect.fn("StudioTools.getStatus")(function* (
  broker: Broker,
  threadId: string | null,
  input: { readonly appId?: StudioAppId | undefined },
) {
  const hosts = yield* broker.hosts;
  const matching = hosts.flatMap((host) =>
    host.tabs.filter(
      (tab) =>
        threadId !== null &&
        studioTabReachableFrom(tab, threadId) &&
        (input.appId === undefined || tab.appId === input.appId),
    ),
  );
  const truncated = matching.length > MAX_TABS;
  return {
    tabs: matching.slice(0, MAX_TABS),
    truncated,
    // A Studio window can't add a tab, so alone it is no Hub window to open one in.
    ...(matching.length === 0 && hosts.every((host) => host.window === true)
      ? {
          next: "No main Hub window with Studio on is connected to open a tab. Ask the user to open The Hub, or to use a Studio window with this thread, then retry.",
        }
      : matching.length === 0
        ? { next: "This thread has no Studio tab. Call studio_open_app." }
        : truncated
          ? { next: `Showing ${MAX_TABS} of ${matching.length}; pass appId to narrow.` }
          : {}),
  };
});

const commandCatalog = (
  broker: Broker,
  threadId: string | null,
  appId: StudioAppId | undefined,
  timeoutMs: number,
) =>
  invoke(
    broker,
    {
      threadId,
      operation: "request",
      method: "engine.commands",
      params: {},
      ...(appId === undefined ? {} : { expectAppId: appId }),
      timeoutMs,
    },
    "read",
  );

export const listCommands = Effect.fn("StudioTools.listCommands")(function* (
  broker: Broker,
  threadId: string | null,
  input: {
    readonly appId?: StudioAppId | undefined;
    readonly query?: string | undefined;
    readonly queries?: ReadonlyArray<string> | undefined;
    readonly limit?: number | undefined;
  },
) {
  const { queries } = input;
  if (queries !== undefined) {
    if (input.query !== undefined) {
      return yield* studioError("invalid-input", "Pass query or queries, not both.");
    }
    const keys = queries.map((query) => query.trim().toLowerCase());
    if (keys.some((key) => key === "") || new Set(keys).size < keys.length) {
      return yield* studioError("invalid-input", "queries takes distinct, non-blank searches.");
    }
  }
  const raw = yield* commandCatalog(broker, threadId, input.appId, READ_TIMEOUT_MS);
  const catalog = normalizeStudioCommands(raw);
  if (catalog.length === 0 && !isEmptyStudioCommandList(raw)) {
    return yield* studioError(
      "app-error",
      "The app listed its commands in a form this tool cannot read. Use studio_inspect_app with aspect ui to see its tools.",
    );
  }
  return findCommands(
    catalog,
    { query: input.query, queries },
    input.limit ?? STUDIO_COMMANDS_DEFAULT_LIMIT,
  );
});

interface CommandStep {
  readonly command: string;
  readonly params?: Readonly<Record<string, unknown>> | undefined;
}

export interface RunCommandInput {
  readonly command?: string | undefined;
  readonly params?: Readonly<Record<string, unknown>> | undefined;
  readonly commands?: ReadonlyArray<CommandStep> | undefined;
  readonly appId?: StudioAppId | undefined;
  readonly look?: boolean | undefined;
  readonly audio?: boolean | undefined;
  readonly saveTo?: string | undefined;
  readonly resultPath?: string | undefined;
  readonly offset?: number | undefined;
  readonly limit?: number | undefined;
}

type RunCommandOutcome = Omit<StudioRunCommandResult, "screenshot">;

const execute = Effect.fn("StudioTools.execute")(function* (
  broker: Broker,
  threadId: string | null,
  step: { readonly command: string; readonly params: unknown },
  options: {
    readonly saveTo: string | undefined;
    readonly appId: StudioAppId | undefined;
    readonly timeoutMs: number;
    /** When the call's time runs out; a lookup after a refusal must finish before it. */
    readonly deadline: number;
  },
) {
  const ran = yield* broker
    .invoke({
      threadId,
      operation: "request",
      method: "engine.execute",
      params: { command: step.command, params: step.params },
      ...(options.saveTo === undefined ? {} : { saveTo: options.saveTo }),
      ...(options.appId === undefined ? {} : { expectAppId: options.appId }),
      timeoutMs: options.timeoutMs,
    })
    .pipe(Effect.result);
  if (ran._tag === "Success") return ran.success;
  return yield* commandRefused(broker, threadId, step.command, ran.failure, options);
});

/** The app's result and what became of `saveTo`; a window without saveTo answers plainly. */
const unwrapSaveTo = (raw: unknown, saveTo: string | undefined) => {
  const reply = saveTo === undefined ? Option.none() : decodeSaveToReply(raw);
  return Option.isSome(reply)
    ? {
        appResult: reply.value.result,
        saveTo: reply.value.saveTo,
        next: nextAfterSaveTo(reply.value.saveTo),
      }
    : {
        appResult: raw,
        saveTo: undefined,
        next:
          saveTo === undefined
            ? undefined
            : "This Hub window can't save a command's file yet, so nothing was written. Ask the user to update The Hub.",
      };
};

const joinNext = (...parts: ReadonlyArray<string | undefined>) => {
  const next = parts.filter(Boolean).join(" ");
  return next === "" ? {} : { next };
};

// A result can come from an edit, and paging runs it again.
const RERUN_NOTE =
  "Page only a command that reads, since each page runs it again; after an edit, read the document with studio_inspect_app instead";

const wholeResult = (appResult: unknown) => {
  const bounded = boundJson(appResult);
  return {
    ...(bounded.value === undefined ? {} : { result: bounded.value }),
    truncated: bounded.truncated,
    note: !bounded.truncated
      ? undefined
      : Array.isArray(appResult)
        ? `The result is a list of ${appResult.length}. ${RERUN_NOTE}.`
        : `The result was long. resultPath, offset and limit read part of it. ${RERUN_NOTE}.${describeKeys(appResult)}`,
  };
};

interface Selection {
  readonly resultPath?: string | undefined;
  readonly ids?: boolean | undefined;
  readonly offset?: number | undefined;
  readonly limit?: number | undefined;
}

/**
 * Path, then ids, then a page of a list, then the size bound. A bad path is a note, never a
 * failure: for a command, it already ran.
 */
const select = (
  value: unknown,
  input: Selection,
  words: { readonly holder: string; readonly again: string },
) => {
  const path = input.resultPath ?? "";
  const read = readPath(value, path);
  const where = path === "" ? "The result" : `The value at ${cut(path, MAX_FIELD_CHARS)}`;
  if (!read.found) {
    return {
      truncated: false,
      note: `${words.holder} has nothing at ${cut(path, MAX_FIELD_CHARS)}.${describeKeys(value)}`,
    };
  }
  if (!Array.isArray(read.value)) {
    const bounded = boundJson(read.value);
    return {
      ...(bounded.value === undefined ? {} : { result: bounded.value }),
      truncated: bounded.truncated,
      note:
        input.ids === true
          ? `${where} is not a list, so ids was ignored.${describeShape(read.value, path)}`
          : bounded.truncated
            ? `${where} was long. Pass a longer resultPath to read part of it.${describeShape(read.value, path)}`
            : undefined,
    };
  }
  const list = input.ids === true ? listIds(read.value) : read.value;
  if (list === undefined) {
    return {
      total: read.value.length,
      truncated: false,
      note: `${where} lists items without an id.${describeKeys(read.value[0])} Read it without ids, a page at a time with offset and limit.`,
    };
  }
  const total = list.length;
  const start = Math.min(input.offset ?? 0, total);
  const page = list.slice(start, start + (input.limit ?? STUDIO_RESULT_PAGE_DEFAULT));
  const shown: Array<unknown> = [];
  let size = 2;
  for (const item of page) {
    size += (jsonText(item)?.length ?? 4) + 1;
    if (size > MAX_RESULT_CHARS && shown.length > 0) break;
    shown.push(item);
  }
  const bounded = boundJson(shown);
  const end = start + shown.length;
  return {
    result: bounded.value,
    total,
    truncated: bounded.truncated || shown.length < page.length,
    note:
      end < total
        ? `Showing items ${start}-${end - 1} of ${total}. ${words.again} offset ${end}.`
        : total > 0 && start >= total
          ? `offset ${start} is past the end of the list, which has ${total} items.`
          : undefined,
  };
};

const runOne = Effect.fn("StudioTools.runOne")(function* (
  broker: Broker,
  threadId: string | null,
  input: RunCommandInput & { readonly command: string },
) {
  const timeoutMs = input.saveTo === undefined ? RUN_TIMEOUT_MS : SAVE_TO_TIMEOUT_MS;
  const raw = yield* execute(
    broker,
    threadId,
    { command: input.command, params: input.params ?? {} },
    {
      saveTo: input.saveTo,
      appId: input.appId,
      timeoutMs,
      deadline: (yield* Clock.currentTimeMillis) + timeoutMs,
    },
  );
  const saved = unwrapSaveTo(raw, input.saveTo);
  // A file saveTo wrote is not attached as well.
  const media = extractMedia(saved.appResult, {
    skipDataBase64: input.saveTo !== undefined,
    audio: input.audio === true,
  });
  const { note, ...shown } =
    input.resultPath === undefined && input.offset === undefined && input.limit === undefined
      ? wholeResult(media.value)
      : select(media.value, input, {
          holder: "The command ran, but its result",
          again: "If the command only reads, call again with",
        });
  return {
    ...shown,
    ...(saved.saveTo === undefined ? {} : { saveTo: saved.saveTo }),
    ...(media.media.length === 0 ? {} : { media: media.media }),
    ...joinNext(note, mediaNote(media.omitted), saved.next),
  } satisfies RunCommandOutcome;
});

const describeIndexes = (indexes: ReadonlyArray<number>) =>
  indexes.length <= 10 ? `items ${indexes.join(", ")}` : `${indexes.length} items`;

const runBatch = Effect.fn("StudioTools.runBatch")(function* (
  broker: Broker,
  threadId: string | null,
  commands: ReadonlyArray<CommandStep>,
  input: Pick<RunCommandInput, "appId" | "saveTo" | "audio">,
) {
  const deadline = (yield* Clock.currentTimeMillis) + BATCH_TIMEOUT_MS;
  const results: Array<unknown> = [];
  let failure:
    | {
        readonly index: number;
        readonly ran: boolean;
        readonly reason?: StudioToolError["reason"];
        readonly error: string;
      }
    | undefined;
  let saved: ReturnType<typeof unwrapSaveTo> | undefined;
  for (const [index, step] of commands.entries()) {
    const remaining = deadline - (yield* Clock.currentTimeMillis);
    if (remaining < MIN_BATCH_ITEM_MS) {
      failure = {
        index,
        ran: false,
        error: `The batch used its ${BATCH_TIMEOUT_MS / 1000} seconds, so item ${index} and the rest did not run.`,
      };
      break;
    }
    const params = resolveReferences(step.params ?? {}, results);
    if (params instanceof UnresolvedReference) {
      if (index === 0) {
        return yield* studioError("invalid-input", `Item 0: ${params.message} Nothing ran.`);
      }
      failure = { index, ran: false, error: `Item ${index} did not run: ${params.message}` };
      break;
    }
    const saveTo = index === commands.length - 1 ? input.saveTo : undefined;
    const ran = yield* execute(
      broker,
      threadId,
      { command: step.command, params },
      {
        saveTo,
        appId: input.appId,
        timeoutMs: Math.min(saveTo === undefined ? RUN_TIMEOUT_MS : SAVE_TO_TIMEOUT_MS, remaining),
        deadline,
      },
    ).pipe(Effect.result);
    if (ran._tag === "Failure") {
      // Nothing ran yet, so the call fails as one command would.
      if (index === 0) {
        return yield* studioError(
          ran.failure.reason,
          `${ran.failure.message} (Item 0 of ${commands.length}; no later item ran.)`,
        );
      }
      failure = { index, ran: true, reason: ran.failure.reason, error: ran.failure.message };
      break;
    }
    if (saveTo === undefined) {
      results.push(ran.success);
    } else {
      saved = unwrapSaveTo(ran.success, saveTo);
      results.push(saved.appResult);
    }
  }
  // Only the last item's media is attached, and only when it ran.
  const media =
    results.length === commands.length
      ? extractMedia(results[results.length - 1], {
          skipDataBase64: input.saveTo !== undefined,
          audio: input.audio === true,
        })
      : undefined;
  if (media !== undefined) results[results.length - 1] = media.value;
  const fitted = fitResults(results, MAX_RESULT_CHARS - BATCH_ENVELOPE_CHARS, cut);
  const notRun = commands.length - results.length - (failure?.ran === true ? 1 : 0);
  return {
    completed: results.length,
    total: commands.length,
    results: fitted.results,
    ...(failure === undefined
      ? {}
      : { failedIndex: failure.index, error: cut(failure.error, MAX_APP_MESSAGE_CHARS * 2) }),
    ...(saved?.saveTo === undefined ? {} : { saveTo: saved.saveTo }),
    ...(media === undefined || media.media.length === 0 ? {} : { media: media.media }),
    truncated: fitted.cut.length > 0,
    ...joinNext(
      failure === undefined
        ? undefined
        : `${results.length} ran${failure.ran ? `, item ${failure.index} failed` : ""}${notRun > 0 ? `, and ${notRun} did not run` : ""}. ${
            failure.reason === "timeout" || failure.reason === "disconnected"
              ? `Check with studio_inspect_app whether item ${failure.index} ran before you send the rest.`
              : `Send the items from ${failure.index} on in a new call once fixed; its "$<step>" references count from 0 again.`
          }`,
      failure !== undefined && input.saveTo !== undefined
        ? failure.ran && failure.index === commands.length - 1
          ? "saveTo went with the last item, which failed."
          : "saveTo was not tried: the last item did not run."
        : undefined,
      fitted.cut.length > 0
        ? `The results of ${describeIndexes(fitted.cut)} were cut to fit. Read what changed with studio_inspect_app; run a command alone with resultPath only if it just reads.`
        : undefined,
      mediaNote(media?.omitted ?? []),
      saved?.next,
    ),
  } satisfies RunCommandOutcome;
});

export const runCommand = Effect.fn("StudioTools.runCommand")(function* (
  broker: Broker,
  threadId: string | null,
  input: RunCommandInput,
) {
  const { command, commands, saveTo } = input;
  const refuse = (message: string) => studioError("invalid-input", `${message} Nothing ran.`);
  if (command === undefined && commands === undefined) {
    return yield* refuse("Pass command, or commands for a batch.");
  }
  if (command !== undefined && commands !== undefined) {
    return yield* refuse("Pass command (with params) or commands, not both.");
  }
  if (commands !== undefined) {
    if (input.params !== undefined) {
      return yield* refuse("params goes with command; give each item in commands its own params.");
    }
    if (input.resultPath !== undefined || input.offset !== undefined || input.limit !== undefined) {
      return yield* refuse(
        "resultPath, offset and limit read one command's result; a batch returns each item's result.",
      );
    }
    if (commands.length === 0) return yield* refuse("commands is empty.");
    if (commands.length > STUDIO_BATCH_MAX) {
      return yield* refuse(
        `commands takes at most ${STUDIO_BATCH_MAX} items; split it into several calls.`,
      );
    }
  }
  if (saveTo !== undefined && !isStudioWorkspaceRelativePath(saveTo)) {
    return yield* refuse("saveTo takes a path relative to the project, such as assets/logo.svg.");
  }
  const result: StudioRunCommandResult =
    commands === undefined
      ? yield* runOne(broker, threadId, { ...input, command: command! })
      : yield* runBatch(broker, threadId, commands, input);
  if (input.look !== true) return result;
  // The commands already ran, so a missing picture is a note, never the call's failure.
  const look = yield* takeScreenshot(broker, threadId).pipe(Effect.result);
  if (look._tag === "Success") return { ...result, screenshot: look.success };
  return {
    ...result,
    next: [result.next, `No screenshot: ${look.failure.message}`].filter(Boolean).join(" "),
  };
});

const takeScreenshot = Effect.fn("StudioTools.takeScreenshot")(function* (
  broker: Broker,
  threadId: string | null,
) {
  const raw = yield* invoke(
    broker,
    {
      threadId,
      operation: "request",
      method: "ui.screenshot",
      params: { data: true },
      timeoutMs: READ_TIMEOUT_MS,
    },
    "read",
  );
  const screenshot = screenshotOf(raw);
  if (screenshot === undefined) {
    return yield* studioError(
      "unsupported",
      "The app returned no PNG. Use aspect document or ui instead.",
    );
  }
  // The Hub drops tool images past this size when it records or recovers a tool result.
  if (screenshot.data.length > MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH) {
    return yield* studioError(
      "too-large",
      `The screenshot (${screenshot.width}x${screenshot.height}) is too large to return. Zoom the app in on the part you need (find a zoom command with studio_list_commands), then retry, or use aspect document.`,
    );
  }
  return screenshot;
});

export const inspectApp = Effect.fn("StudioTools.inspectApp")(function* (
  broker: Broker,
  threadId: string | null,
  input: { readonly aspect: "document" | "ui" | "screenshot" } & Selection,
) {
  const selects =
    input.resultPath !== undefined ||
    input.ids !== undefined ||
    input.offset !== undefined ||
    input.limit !== undefined;
  if (input.aspect === "screenshot") {
    if (selects) {
      return yield* studioError(
        "invalid-input",
        "resultPath, ids, offset and limit select part of a document or ui; a screenshot takes none.",
      );
    }
    const screenshot = yield* takeScreenshot(broker, threadId);
    return { aspect: input.aspect, truncated: false, screenshot };
  }
  const method = input.aspect === "document" ? "document.inspect" : "ui.inspect";
  const raw = yield* broker
    .invoke({ threadId, operation: "request", method, params: {}, timeoutMs: READ_TIMEOUT_MS })
    .pipe(
      Effect.mapError((error) =>
        // Apps name their inspectors differently, e.g. FilmCraft's sequence.inspect command.
        error.reason === "app-error" && /unknown method/i.test(error.message)
          ? studioError(
              "unsupported",
              `This app has no ${input.aspect} inspector. Search studio_list_commands for 'inspect' and run the one it lists, or use aspect screenshot.`,
            )
          : toStudioToolError(error, "read"),
      ),
    );
  if (selects) {
    const { result, note, ...shown } = select(raw, input, {
      holder: `The ${input.aspect === "document" ? "document" : "interface state"}`,
      again: "Pages are fresh reads, so recheck ids after edits. For more, call again with",
    });
    return {
      aspect: input.aspect,
      ...(result === undefined ? {} : { data: result }),
      ...shown,
      ...(note === undefined ? {} : { next: note }),
    };
  }
  const bounded = boundJson(raw);
  return {
    aspect: input.aspect,
    ...(bounded.value === undefined ? {} : { data: bounded.value }),
    truncated: bounded.truncated,
    ...(bounded.truncated
      ? {
          next: `The ${input.aspect === "document" ? "document" : "interface state"} is large; select part with resultPath, offset and limit.${describeShape(raw, "")}`,
        }
      : {}),
  };
});

const studioOff = studioError(
  "studio-off",
  "Studio is turned off here. Ask the user to turn on Studio in Settings, then retry.",
);

const unavailable = studioError(
  "unavailable",
  "This server cannot reach Studio windows. Ask the user to update The Hub.",
);

/** The calling thread, once Studio is on and a broker is running. */
const studioCaller = Effect.fn("StudioTools.studioCaller")(function* (
  broker: Option.Option<Broker>,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.studio !== true) return yield* studioOff;
  if (Option.isNone(broker)) return yield* unavailable;
  return { broker: broker.value, threadId: scope.thread?.threadId ?? null };
});

type Packs = StudioPacks["Service"];

const packsOf = (packs: Option.Option<Packs>) =>
  Option.isSome(packs) ? Effect.succeed(packs.value) : unavailable;

const handlersWith = (broker: Option.Option<Broker>, packs: Option.Option<Packs>) =>
  ({
    studio_open_app: McpToolAccess.audited(
      McpToolAccess.actsAsCaller(({ pack, ...input }) =>
        Effect.flatMap(studioCaller(broker), (caller) =>
          pack === undefined
            ? openApp(caller.broker, caller.threadId, input, threadAttachments)
            : Effect.flatMap(packsOf(packs), (service) =>
                openPack(
                  service,
                  caller.threadId,
                  { ...input, pack },
                  (request, appId, timeoutMs) =>
                    openedTab(caller.broker, request, appId, timeoutMs),
                ),
              ),
        ),
      ),
      OPEN_AUDIT_TIMEOUT,
    ),
    studio_list_packs: McpToolAccess.audited(
      McpToolAccess.readsAsCaller((input) =>
        Effect.flatMap(studioCaller(broker), () =>
          Effect.flatMap(packsOf(packs), (service) => listPacks(service, input)),
        ),
      ),
      READ_AUDIT_TIMEOUT,
    ),
    studio_get_status: McpToolAccess.audited(
      McpToolAccess.readsAsCaller((input) =>
        Effect.flatMap(studioCaller(broker), (caller) =>
          getStatus(caller.broker, caller.threadId, input),
        ),
      ),
      READ_AUDIT_TIMEOUT,
    ),
    studio_list_commands: McpToolAccess.audited(
      McpToolAccess.readsAsCaller((input) =>
        Effect.flatMap(studioCaller(broker), (caller) =>
          listCommands(caller.broker, caller.threadId, input),
        ),
      ),
      READ_AUDIT_TIMEOUT,
    ),
    studio_run_command: McpToolAccess.audited(
      McpToolAccess.actsAsCaller((input) =>
        Effect.flatMap(studioCaller(broker), (caller) =>
          runCommand(caller.broker, caller.threadId, input),
        ),
      ),
      RUN_AUDIT_TIMEOUT,
    ),
    studio_inspect_app: McpToolAccess.audited(
      McpToolAccess.readsAsCaller((input) =>
        Effect.flatMap(studioCaller(broker), (caller) =>
          inspectApp(caller.broker, caller.threadId, input),
        ),
      ),
      READ_AUDIT_TIMEOUT,
    ),
  }) satisfies McpToolAccess.Handlers<typeof StudioToolkit.tools>;

// The services are optional so the tools register, and say Studio is unavailable, in builds without them.
const servicesOption = Effect.all([
  Effect.serviceOption(StudioAutomationBroker),
  Effect.serviceOption(StudioPacks),
]);

export const layerStandard = McpToolAccess.toLayer(
  StudioStandardToolkit,
  Effect.map(servicesOption, ([broker, packs]) => {
    const {
      studio_inspect_app: _inspect,
      studio_run_command: _run,
      ...standard
    } = handlersWith(broker, packs);
    return standard;
  }),
);

export const layerRunCommand = McpToolAccess.toLayer(
  StudioRunCommandToolkit,
  Effect.map(servicesOption, ([broker, packs]) => ({
    studio_run_command: handlersWith(broker, packs).studio_run_command,
  })),
);

export const layerInspect = McpToolAccess.toLayer(
  StudioInspectToolkit,
  Effect.map(servicesOption, ([broker, packs]) => ({
    studio_inspect_app: handlersWith(broker, packs).studio_inspect_app,
  })),
);
