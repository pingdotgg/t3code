import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { type Atom, AtomRegistry } from "effect/reactivity";
import { type M, msg } from "gt-i18n";

import { wakeBackgroundConnections } from "../connection/backgroundWakeups.ts";
import {
  AgentAlertAnswer,
  type AgentAlertContent,
  type AgentAlertReply,
  type createAgentAlertCommands,
} from "./agentAlerts.ts";
import { runAtomCommand } from "./runtime.ts";

const Thread = Schema.Tuple([EnvironmentId, ThreadId]);

/** What Android's `BackgroundTaskService` asks JavaScript to do while the app is not on screen. */
const BackgroundRequest = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ kind: Schema.Literal("send") }),
    Schema.Struct({ kind: Schema.Literal("load"), thread: Thread }),
    Schema.Struct({
      kind: Schema.Literal("answer"),
      thread: Thread,
      answer: AgentAlertAnswer,
      text: Schema.optional(Schema.String),
      commandId: CommandId,
      /** When the button was pressed, in epoch milliseconds. */
      at: Schema.Number,
    }),
  ]),
);
const decodeRequest = Schema.decodeUnknownOption(BackgroundRequest);

/** The alert as the native side draws it, with every text it can need later. */
function alertPayload({ waiting, details }: AgentAlertContent, m: M) {
  return {
    waiting,
    lockedText: waiting ? m(msg("An agent needs you")) : m(msg("An agent finished")),
    alert: details && {
      ...details,
      lockedText: waiting ? m(msg("An agent needs you")) : m(msg("An agent finished")),
      sendingText: m(msg("Sending…")),
      failedText: m(msg("Not sent. Open the thread to try again.")),
      staleText: m(msg("This alert is out of date. Nothing was sent.")),
      unlockText: m(msg("Unlock your phone first.")),
    },
  };
}

/**
 * Answers Android's background requests. `drainSends` resolves whether something is still unsent
 * that a later run could send. `sendReply` resolves null once the host has the message, or why not.
 */
export function createBackgroundTaskRunner(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly alerts: ReturnType<typeof createAgentAlertCommands>;
  readonly isOnScreen: () => boolean;
  readonly messages: () => Promise<M>;
  readonly drainSends: () => Promise<boolean>;
  readonly sendReply: (reply: AgentAlertReply) => Promise<string | null>;
}): (request: string) => Promise<string> {
  const run = async (encoded: string): Promise<unknown> => {
    const request = Option.getOrNull(decodeRequest(encoded));
    if (request === null) return { retry: false };
    // The process may have been frozen, so its sockets can be dead without knowing it.
    if (!input.isOnScreen()) wakeBackgroundConnections();
    if (request.kind === "send") return { retry: await input.drainSends() };

    const m = await input.messages();
    const [environmentId, threadId] = request.thread;
    if (request.kind === "load") {
      const result = await runAtomCommand(
        input.registry,
        input.alerts.describe,
        { environmentId, input: { threadId, m } },
        { reportFailure: false },
      );
      return result._tag === "Success" ? alertPayload(result.value, m) : {};
    }

    const result = await runAtomCommand(
      input.registry,
      input.alerts.answer,
      {
        environmentId,
        input: {
          alertThreadId: threadId,
          answer: request.answer,
          text: request.text ?? "",
          commandId: request.commandId,
          pressedAt: request.at,
          sendReply: input.sendReply,
          m,
        },
      },
      { reportFailure: false },
    );
    if (result._tag !== "Success") return {};
    switch (result.value.type) {
      case "sent":
        return alertPayload(result.value.next, m);
      case "stale":
        return { stale: m(msg("This alert is out of date. Nothing was sent.")) };
      case "failed":
        return { failed: result.value.message };
    }
  };
  return async (encoded) => JSON.stringify(await run(encoded).catch(() => ({})));
}

/** Whether `done` accepts the atom's value within `limit`. */
export const waitForAtom = <A>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<A>,
  done: (value: A) => boolean,
  limit: Duration.Input,
): Effect.Effect<boolean> =>
  AtomRegistry.toStream(registry, atom).pipe(
    Stream.filter(done),
    Stream.runHead,
    Effect.timeoutOption(limit),
    Effect.map(Option.isSome),
  );

/**
 * Keeps Android's send job in step with what is unsent: one is scheduled for each new message and
 * dropped with the last. `ids` holds only messages that go out by themselves once a host answers.
 */
export function startUnsentMessageJobs(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly idsAtom: Atom.Atom<ReadonlyArray<string>>;
  readonly setUnsent: (unsent: boolean) => void;
}): () => void {
  let known: ReadonlyArray<string> = [];
  return input.registry.subscribe(
    input.idsAtom,
    (ids) => {
      if (ids.length === 0) input.setUnsent(false);
      else if (ids.some((id) => !known.includes(id))) input.setUnsent(true);
      known = ids;
    },
    { immediate: true },
  );
}
