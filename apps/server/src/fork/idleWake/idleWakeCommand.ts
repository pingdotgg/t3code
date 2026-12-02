import { IDLE_WAKE_TOOL_NAME, IdleWakeScheduleResult } from "@t3tools/contracts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";

import { projectLocationFlags } from "../../cli/config.ts";
import type {
  decodeThreadId,
  reportThreadErrors,
  threadArgument,
  withThreadTools,
} from "../../cli/thread.ts";

const encodeResult = Schema.encodeSync(Schema.fromJsonString(IdleWakeScheduleResult));

const optional = (name: string, value: Option.Option<string>) =>
  Option.isSome(value) ? { [name]: value.value } : {};

/** cli/thread.ts passes its helpers in, so this module never imports it at run time. */
export function idleWakeCommand(cli: {
  readonly decodeThreadId: typeof decodeThreadId;
  readonly reportThreadErrors: typeof reportThreadErrors;
  readonly threadArgument: typeof threadArgument;
  readonly withThreadTools: typeof withThreadTools;
}) {
  const { decodeThreadId, reportThreadErrors, threadArgument, withThreadTools } = cli;
  return Command.make("idle-wake", {
    ...projectLocationFlags,
    thread: threadArgument,
    at: Flag.String("at").pipe(
      Flag.withDescription("When the wake is due, as an ISO 8601 time with a Z or ±hh:mm offset."),
    ),
    guard: Flag.String("guard").pipe(
      Flag.withDescription(
        "An absolute file path on the server host. The wake is dropped if the file is gone when it is due.",
      ),
      Flag.optional,
    ),
    prompt: Flag.String("prompt").pipe(
      Flag.withDescription("The message the wake sends. A short default is sent without it."),
      Flag.optional,
    ),
    dedupKey: Flag.String("dedup-key").pipe(
      Flag.withDescription(
        "Updates the thread's pending wake with this key instead of adding one; the earlier time is kept.",
      ),
      Flag.optional,
    ),
  }).pipe(
    Command.withDescription(
      "Schedule a one-shot wake of a thread, sent once it is due and the thread is idle.",
    ),
    Command.withHandler((flags) =>
      Effect.gen(function* () {
        const threadId = yield* decodeThreadId(flags.thread);
        yield* withThreadTools(
          { ...flags, json: true },
          Effect.fn("cli.thread.idleWake")(function* (tools) {
            const result = yield* tools.call(
              IDLE_WAKE_TOOL_NAME,
              {
                threadId,
                wakeAt: flags.at,
                ...optional("guardPath", flags.guard),
                ...optional("prompt", flags.prompt),
                ...optional("dedupKey", flags.dedupKey),
              },
              IdleWakeScheduleResult,
            );
            yield* Console.log(encodeResult(result));
          }),
        );
      }).pipe(reportThreadErrors),
    ),
  );
}
