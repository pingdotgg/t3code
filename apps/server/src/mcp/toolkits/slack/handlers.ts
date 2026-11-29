import type { SlackError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as SlackService from "../../../slack/SlackService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { SLACK_REFERENCE_NOTE, slackToolError, type SlackToolName, SlackToolkit } from "./tools.ts";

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
        const { ref, conversation, permalink, messages, nextCursor } = yield* read.pipe(
          Effect.catchTags({ SlackError: (error) => toolError("read", error) }),
        );
        return {
          note: SLACK_REFERENCE_NOTE,
          ref,
          conversation,
          permalink,
          messages,
          ...(nextCursor === undefined ? {} : { nextCursor }),
        };
      }),
    ),
    t3_slack_search: McpToolAccess.readsAsCaller(({ query, limit = 10, cursor }) =>
      Effect.gen(function* () {
        const result = yield* slack
          .search({ query, limit, cursor }, { fullText: true })
          .pipe(Effect.catchTags({ SlackError: (error) => toolError("search", error) }));
        return {
          note: SLACK_REFERENCE_NOTE,
          query: result.query,
          hits: result.hits.map(
            ({ row: { ref, conversation, author, ts, permalink, preview }, text }) => ({
              ref,
              conversation,
              author,
              ts,
              permalink,
              text: text ?? preview,
            }),
          ),
          ...(result.nextCursor === undefined ? {} : { nextCursor: result.nextCursor }),
        };
      }),
    ),
  } satisfies McpToolAccess.Handlers<typeof SlackToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(SlackToolkit, make);
