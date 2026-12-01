import type { SlackError, SlackMessage } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as SlackService from "../../../slack/SlackService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { SLACK_REFERENCE_NOTE, slackToolError, type SlackToolName, SlackToolkit } from "./tools.ts";

// Keeps one tool result well under a model context window; 60000 characters is about 15k tokens.
const RESULT_TEXT_BUDGET = 60_000;
const FILE_BUDGET = RESULT_TEXT_BUDGET / 2;
const TRUNCATION_MARK = "… [truncated]";

const SEARCH_SOURCE = "slack:assistant.search.context";

const frameOverhead = (source: string) => `<untrusted source="${source}"></untrusted>`.length;

// Slack text is written by other people, so a literal frame tag in it must not close or reopen ours.
const neutralizeFrameTags = (text: string) => text.replace(/<(\/?untrusted)/gi, "&lt;$1");

const frame = (source: string, text: string) => `<untrusted source="${source}">${text}</untrusted>`;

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

const fitMessages = (messages: ReadonlyArray<SlackMessage>, source: string) => {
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
  const safeTexts = kept.map((message) => neutralizeFrameTags(message.text));
  const texts = fitTexts(
    safeTexts,
    RESULT_TEXT_BUDGET - keptFileChars - kept.length * frameOverhead(source),
  );
  return {
    messages: kept.map((message, index) => ({ ...message, text: frame(source, texts[index]!) })),
    truncated:
      usedFileChars > keptFileChars || texts.some((text, index) => text !== safeTexts[index]),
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
        const { messages, truncated } = fitMessages(
          page.messages,
          threadTs === undefined ? "slack:conversations.history" : "slack:conversations.replies",
        );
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
        const fullTexts = result.hits.map(({ row, text }) =>
          neutralizeFrameTags(text ?? row.preview),
        );
        const texts = fitTexts(
          fullTexts,
          RESULT_TEXT_BUDGET - fullTexts.length * frameOverhead(SEARCH_SOURCE),
        );
        return {
          note: SLACK_REFERENCE_NOTE,
          query: result.query,
          hits: result.hits.map(({ row: { ref, conversation, author, ts, permalink } }, index) => ({
            ref,
            conversation,
            author,
            ts,
            permalink,
            text: frame(SEARCH_SOURCE, texts[index]!),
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
