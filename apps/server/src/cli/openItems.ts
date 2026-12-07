import {
  OrchestratorMcpOpenItem,
  OrchestratorMcpOpenItemListResult,
  OrchestratorMcpOpenItemProgressResult,
} from "@t3tools/contracts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Argument, Command, Flag } from "effect/cli";

import { projectLocationFlags } from "./config.ts";
import { jsonFlag, printJson, reportThreadErrors, withThreadTools } from "./thread.ts";

const listCommand = Command.make("list", {
  ...projectLocationFlags,
  state: Flag.String("state").pipe(
    Flag.withDescription("open or closed."),
    Flag.withDefault("open"),
  ),
  thread: Flag.String("thread").pipe(
    Flag.withDescription("Only items this thread asked or waits on."),
    Flag.optional,
  ),
  limit: Flag.Int("limit").pipe(
    Flag.withDescription("Closed items only: how many, newest first."),
    Flag.optional,
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription("List open items: user requests still owed an answer."),
  Command.withHandler((flags) =>
    withThreadTools(
      { ...flags, clientLabel: "t3 open-items cli" },
      Effect.fn("cli.openItems.list")(function* (tools) {
        const { items } = yield* tools.call(
          "open_item_list",
          {
            state: flags.state,
            ...Option.match(flags.thread, {
              onNone: () => ({}),
              onSome: (threadId) => ({ threadId }),
            }),
            ...Option.match(flags.limit, { onNone: () => ({}), onSome: (limit) => ({ limit }) }),
          },
          OrchestratorMcpOpenItemListResult,
        );
        if (flags.json) return yield* printJson(items);
        for (const item of items) {
          yield* Console.log(
            `${item.itemId}  ${item.lastProgressAt ?? item.createdAt}  ${item.askerThreadId}  ${item.text.slice(0, 80)}`,
          );
        }
      }),
    ).pipe(reportThreadErrors),
  ),
);

const itemArgument = Argument.String("item").pipe(Argument.withDescription("The item's id."));

const progressCommand = Command.make("progress", {
  ...projectLocationFlags,
  item: itemArgument,
  note: Flag.String("note").pipe(Flag.withDescription("What was done or is next.")),
  by: Flag.String("by").pipe(Flag.withDescription("Thread the progress is from.")),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Record progress on an open item."),
  Command.withHandler((flags) =>
    withThreadTools(
      { ...flags, clientLabel: "t3 open-items cli" },
      Effect.fn("cli.openItems.progress")(function* (tools) {
        const result = yield* tools.call(
          "open_item_progress",
          { itemId: flags.item, note: flags.note, byThreadId: flags.by },
          OrchestratorMcpOpenItemProgressResult,
        );
        yield* flags.json ? printJson(result) : Console.log(`Updated ${result.updatedAt}.`);
      }),
    ).pipe(reportThreadErrors),
  ),
);

const closeCommand = Command.make("close", {
  ...projectLocationFlags,
  item: itemArgument,
  resolution: Flag.String("resolution").pipe(
    Flag.withDescription("done, dropped or superseded."),
    Flag.withDefault("done"),
  ),
  note: Flag.String("note").pipe(Flag.optional),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Close an open item."),
  Command.withHandler((flags) =>
    withThreadTools(
      { ...flags, clientLabel: "t3 open-items cli" },
      Effect.fn("cli.openItems.close")(function* (tools) {
        const result = yield* tools.call(
          "open_item_close",
          {
            itemId: flags.item,
            resolution: flags.resolution,
            ...Option.match(flags.note, { onNone: () => ({}), onSome: (note) => ({ note }) }),
          },
          OrchestratorMcpOpenItem,
        );
        yield* flags.json ? printJson(result) : Console.log("Closed.");
      }),
    ).pipe(reportThreadErrors),
  ),
);

export const openItemsCommand = Command.make("open-items").pipe(
  Command.withDescription("User requests and questions still owed an answer, across threads."),
  Command.withSubcommands([listCommand, progressCommand, closeCommand]),
);
