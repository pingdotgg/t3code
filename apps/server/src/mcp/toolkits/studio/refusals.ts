import type { StudioAppId } from "@t3tools/contracts/studio";
import { normalizeStudioCommands, suggestStudioCommands } from "@t3tools/shared/studioCommands";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  type StudioAutomationBroker,
  StudioAutomationError,
} from "../../../studio/StudioAutomationBroker.ts";
import { cut, describeIdItem, listIds, readPath } from "./commandResults.ts";
import { StudioToolError } from "./tools.ts";

/** Broker failures and app refusals as sentences that say what to do next. */

type Broker = StudioAutomationBroker["Service"];

const MAX_FIELD_CHARS = 160;
const MAX_APP_MESSAGE_CHARS = 500;
/** A lookup after a refusal gets this long at most, inside what is left of the call's deadline. */
const RECOVERY_READ_MS = 5_000;
const MIN_RECOVERY_READ_MS = 1_000;
const MAX_SUGGESTION_HINT_CHARS = 120;
const MAX_CURRENT_IDS = 5;

export const studioError = (reason: StudioToolError["reason"], message: string) =>
  new StudioToolError({ reason, message });

/** Ends `text` as a sentence, so advice after it reads as its own. */
const sentence = (text: string) => {
  const trimmed = text.trim();
  return /[.!?]["'`)\]]*$/.test(trimmed) ? trimmed : `${trimmed}.`;
};

// The window's and frame's own timers answer as a refusal, e.g. "The app did not answer x within 20 s."
const TIMED_OUT = /\btimed out\b|\bdid(?: not|n't) (?:answer|open|respond)\b.*?\bwithin \d/i;
/** A window timer's own sentence; what follows is why, such as a hidden window, and is kept. */
const TIMER_SENTENCE = /^.*?\bwithin \d+(?:\.\d+)? ?s\.\s*/i;

const timeoutError = (kind: CallKind, why: string): StudioToolError => {
  const prefix =
    why === "" ? "Studio did not answer in time." : `Studio did not answer in time. ${why}`;
  return studioError(
    "timeout",
    kind === "run"
      ? `${prefix} The command may still have run: call studio_inspect_app before you retry.`
      : kind === "import"
        ? `${prefix} The file may still have arrived: check the document with studio_inspect_app before you import it again.`
        : kind === "open"
          ? `${prefix} The app may still be opening: call studio_get_status to see the tab before you retry.`
          : `${prefix} Call studio_get_status, then retry.`,
  );
};

/** `open` replaces or shows a document; `import` adds to one, so a lost answer may still have added. */
export type CallKind = "read" | "open" | "import" | "run";

/** Every broker failure as a sentence with the next step; `run` and `import` calls may have had an effect. */
export const toStudioToolError = (
  error: StudioAutomationError,
  kind: CallKind,
): StudioToolError => {
  if (error.reason === "app-error" && TIMED_OUT.test(error.message)) {
    const rest = error.message.replace(TIMER_SENTENCE, "");
    return timeoutError(kind, rest === error.message ? "" : cut(rest, MAX_APP_MESSAGE_CHARS));
  }
  switch (error.reason) {
    case "no-host":
      return studioError(
        "no-host",
        "No Hub window with Studio on is connected. Ask the user to open The Hub (web or desktop), or to use a Studio window with this thread, then retry.",
      );
    case "not-open":
      return studioError(
        "not-open",
        "This thread has no Studio tab open. Call studio_open_app first.",
      );
    case "unsupported":
      return studioError(
        "unsupported",
        "The app open in Studio cannot do this. Call studio_get_status: `api` false means it takes no commands, `files` false means it cannot open or save workspace files.",
      );
    case "timeout":
      return timeoutError(kind, "");
    case "busy":
      return studioError(
        "busy",
        "Studio has too many requests waiting in that window; nothing was sent. Wait a moment and retry.",
      );
    case "disconnected":
      return studioError(
        "disconnected",
        kind === "run" || kind === "import"
          ? `The Studio window disconnected. The ${kind === "run" ? "command" : "import"} may have run: call studio_get_status, then studio_inspect_app, before you retry.`
          : "The Studio window disconnected. Call studio_get_status, then retry.",
      );
    case "wrong-app":
      return studioError("wrong-app", error.message);
    case "app-error": {
      const message = sentence(cut(error.message, MAX_APP_MESSAGE_CHARS));
      // The window's own refusals of an open already say what to do next.
      return studioError(
        "app-error",
        kind === "open" || kind === "import" ? message : `The app refused: ${message}`,
      );
    }
  }
};

// The quoted id can be a param's, e.g. a toolbar button's command, rather than the one that ran.
const UNKNOWN_COMMAND = /\b(?:unknown|no such) command\b(?:\s*`([^`]+)`)?/i;
// The app already named what to use instead, so its text is the advice.
const NAMES_ALTERNATIVES =
  /\b(?:did you mean|one of|available|valid (?:values|options|ids)|expected one|e\.g\.|such as|include|(?:current|its) \w+:|lists (?:them all|every))\b/i;
const BAD_PARAMS =
  /\b(?:params?|parameters?|arguments?|fields?|keys?|required|missing|expected|invalid|must be)\b/i;
const MISSING_OBJECT = /\bno such (\w+)|\bno (\w+) with (?:that |this )?id\b|\bunknown (\w+) id\b/i;

/** One bounded read after a refusal, within what is left of the call's deadline; none past it. */
const recoveryRead = Effect.fn("StudioTools.recoveryRead")(function* (
  broker: Broker,
  threadId: string | null,
  method: "engine.commands" | "document.inspect",
  appId: StudioAppId | undefined,
  deadline: number,
) {
  const remaining = deadline - (yield* Clock.currentTimeMillis);
  if (remaining < MIN_RECOVERY_READ_MS) return Option.none<unknown>();
  return yield* broker
    .invoke({
      threadId,
      operation: "request",
      method,
      params: {},
      ...(appId === undefined ? {} : { expectAppId: appId }),
      timeoutMs: Math.min(RECOVERY_READ_MS, remaining),
    })
    .pipe(Effect.option);
});

/** Real ids close to `command`; none when the app lists it, as the refusal is then about something else. */
const closestCommands = (raw: unknown, command: string) => {
  const catalog = normalizeStudioCommands(raw);
  if (catalog.some((found) => found.id === command)) return undefined;
  return suggestStudioCommands(catalog, command).map((found) =>
    found.params === undefined
      ? found.id
      : `${found.id} ${cut(found.params, MAX_SUGGESTION_HINT_CHARS)}${found.params.length > MAX_SUGGESTION_HINT_CHARS ? "…" : ""}`,
  );
};

const currentIds = (document: unknown, path: string) => {
  const read = readPath(document, path);
  if (!read.found || !Array.isArray(read.value)) return undefined;
  const ids = listIds(read.value);
  if (ids === undefined || ids.length === 0) return undefined;
  const named = ids
    .slice(0, MAX_CURRENT_IDS)
    .map((item) => cut(describeIdItem(item), MAX_FIELD_CHARS));
  return `Current ${path} include ${named.join(", ")}${ids.length > MAX_CURRENT_IDS ? `, of ${ids.length}` : ""}. For all, call studio_inspect_app {"aspect":"document","resultPath":${JSON.stringify(path)},"ids":true}.`;
};

const hintLookup = (command: string) =>
  `Check ${command}'s params hint with studio_list_commands {"query":${JSON.stringify(command)}}.`;

/**
 * What to add to an app's refusal of `command`: the closest real commands for an unknown id, the
 * current ids for a missing object, the hint lookup for bad params with no guidance; else nothing.
 */
const refusalAdvice = Effect.fn("StudioTools.refusalAdvice")(function* (
  broker: Broker,
  threadId: string | null,
  command: string,
  message: string,
  options: { readonly appId: StudioAppId | undefined; readonly deadline: number },
) {
  if (NAMES_ALTERNATIVES.test(message)) return undefined;
  const unknown = UNKNOWN_COMMAND.exec(message);
  if (unknown !== null) {
    const raw = yield* recoveryRead(
      broker,
      threadId,
      "engine.commands",
      options.appId,
      options.deadline,
    );
    const closest = Option.isSome(raw) ? closestCommands(raw.value, unknown[1] ?? command) : [];
    if (closest === undefined) return undefined;
    return closest.length > 0
      ? `Closest listed commands: ${closest.join("; ")}.`
      : "Find the command's id with studio_list_commands.";
  }
  const missing = MISSING_OBJECT.exec(message);
  const noun = missing
    ?.slice(1)
    .find((group) => group !== undefined)
    ?.toLowerCase();
  if (noun !== undefined) {
    const document = yield* recoveryRead(
      broker,
      threadId,
      "document.inspect",
      options.appId,
      options.deadline,
    );
    // Only a list the document really has: "no such preset" is not about the document.
    return Option.isSome(document) ? currentIds(document.value, `${noun}s`) : undefined;
  }
  return BAD_PARAMS.test(message) ? hintLookup(command) : undefined;
});

/** An app's refusal of `command`, with advice where it helps; other failures as for any call. */
export const commandRefused = Effect.fn("StudioTools.commandRefused")(function* (
  broker: Broker,
  threadId: string | null,
  command: string,
  error: StudioAutomationError,
  options: { readonly appId: StudioAppId | undefined; readonly deadline: number },
) {
  if (error.reason !== "app-error" || TIMED_OUT.test(error.message)) {
    return yield* toStudioToolError(error, "run");
  }
  const advice = yield* refusalAdvice(broker, threadId, command, error.message, options);
  return yield* studioError(
    "app-error",
    [`The app refused: ${sentence(cut(error.message, MAX_APP_MESSAGE_CHARS))}`, advice]
      .filter(Boolean)
      .join(" "),
  );
});
