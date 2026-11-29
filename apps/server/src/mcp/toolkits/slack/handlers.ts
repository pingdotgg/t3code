import type { SlackError, SlackMessage } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as SlackService from "../../../slack/SlackService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { SLACK_REFERENCE_NOTE, slackToolError, type SlackToolName, SlackToolkit } from "./tools.ts";

// Keeps one tool result well under a model context window; 60000 characters is about 15k tokens.
const RESULT_TEXT_BUDGET = 60_000;
const FILE_BUDGET = RESULT_TEXT_BUDGET / 2;
const TRUNCATION_MARK = "… [truncated]";

const fitTexts = (texts: ReadonlyArray<string>, budget: number): ReadonlyArray<string> => {
  if (texts.reduce((sum, text) => sum + text.length, 0) <= budget) return texts;
  const lengths = texts.map((text) => text.length).toSorted((a, b) => a - b);
  let remaining = budget;
  let cap = 0;
  for (const [index, length] of lengths.entries()) {
    const share = Math.floor(remaining / (lengths.length - index));
    if (length > share) {
      cap = share;
      break;
    }
    remaining -= length;
  }
  return texts.map((text) => {
    if (text.length <= cap) return text;
    const kept = text.slice(0, Math.max(0, cap - TRUNCATION_MARK.length));
    return `${/[\ud800-\udbff]$/.test(kept) ? kept.slice(0, -1) : kept}${TRUNCATION_MARK}`;
  });
};

const fileChars = (file: SlackMessage["files"][number]) =>
  file.name.length + (file.permalink?.length ?? 0);

const fitMessages = (messages: ReadonlyArray<SlackMessage>) => {
  let usedFileChars = 0;
  const kept = messages.map((message) => ({
    ...message,
    files: message.files.filter((file) => {
      usedFileChars += fileChars(file);
      return usedFileChars <= FILE_BUDGET;
    }),
  }));
  const keptFileChars = kept.reduce(
    (sum, message) => sum + message.files.reduce((n, file) => n + fileChars(file), 0),
    0,
  );
  const texts = fitTexts(
    kept.map((message) => message.text),
    RESULT_TEXT_BUDGET - keptFileChars,
  );
  return {
    messages: kept.map((message, index) => ({ ...message, text: texts[index]! })),
    truncated:
      usedFileChars > keptFileChars || texts.some((text, index) => text !== messages[index]!.text),
  };
};

const make = Effect.gen(function* () {
  const slack = yield* SlackService.SlackService;
  const toolError = Effect.fn("SlackToolkit.toolError")(function* (
    tool: SlackToolName,
    error: SlackError,
  ) {
    const status = yield* slack.status;
    return yield* slackToolError(error, status, tool);
  });

  return {
    t3_slack_read: McpToolAccess.readsAsCaller(({ channelId, threadTs, limit = 50, cursor }) =>
      Effect.gen(function* () {
        const read =
          threadTs !== undefined && cursor === undefined
            ? slack.readThread({ channelId, threadTs, limit })
            : slack.readConversation({ channelId, threadTs, limit, cursor });
        const page = yield* read.pipe(
          Effect.catchTags({ SlackError: (error) => toolError("read", error) }),
        );
        const { ref, conversation, permalink, nextCursor } = page;
        const { messages, truncated } = fitMessages(page.messages);
        return {
          note: SLACK_REFERENCE_NOTE,
          ref,
          conversation,
          permalink,
          messages,
          ...(truncated ? { truncated: true as const } : {}),
          ...(nextCursor === undefined ? {} : { nextCursor }),
        };
      }),
    ),
    t3_slack_search: McpToolAccess.readsAsCaller(({ query, limit = 10, cursor }) =>
      Effect.gen(function* () {
        const result = yield* slack
          .search({ query, limit, cursor }, { fullText: true })
          .pipe(Effect.catchTags({ SlackError: (error) => toolError("search", error) }));
        const fullTexts = result.hits.map(({ row, text }) => text ?? row.preview);
        const texts = fitTexts(fullTexts, RESULT_TEXT_BUDGET);
        return {
          note: SLACK_REFERENCE_NOTE,
          query: result.query,
          hits: result.hits.map(({ row: { ref, conversation, author, ts, permalink } }, index) => ({
            ref,
            conversation,
            author,
            ts,
            permalink,
            text: texts[index]!,
          })),
          ...(texts.some((text, index) => text !== fullTexts[index])
            ? { truncated: true as const }
            : {}),
          ...(result.nextCursor === undefined ? {} : { nextCursor: result.nextCursor }),
        };
      }),
    ),
  } satisfies McpToolAccess.Handlers<typeof SlackToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(SlackToolkit, make);
