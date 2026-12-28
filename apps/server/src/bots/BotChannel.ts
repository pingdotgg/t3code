import {
  BOT_T3_CHANNEL,
  type Bot,
  type BotAsker,
  type BotChannelId,
  type BotWriteWindowChoice,
} from "@t3tools/contracts/bots";
import { type BotId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2RuntimeRequest } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type { OpenWriteGrant, WriteWindowEndReason } from "./BotWriteWindows.ts";

export class BotChannelError extends Schema.TaggedError<BotChannelError>()("BotChannelError", {
  channel: Schema.String,
  operation: Schema.Literals(["reply", "askApproval", "alertOwner", "writeWindow"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Bot channel ${this.channel} failed to ${{ reply: "post a reply", askApproval: "ask for approval", alertOwner: "alert the owner", writeWindow: "tell about a write window" }[this.operation]}.`;
  }
}

/**
 * One place people talk to bots. An adapter verifies who is asking before it calls
 * `BotService.wake`, and carries the bot's reply and Yes/No question back to that person. Answers
 * come back through `BotService.answerApproval`, which counts only the turn's asker.
 */
export interface BotChannel {
  readonly id: BotChannelId;
  readonly reply: (input: {
    readonly botId: BotId;
    readonly conversationKey: string;
    readonly threadId: ThreadId;
    readonly text: string;
    readonly wakeId?: string;
    /** Who the turn acted for, which the reply's AI watermark names. */
    readonly asker?: BotAsker;
  }) => Effect.Effect<void, BotChannelError>;
  readonly askApproval: (input: {
    readonly botId: BotId;
    readonly asker: BotAsker;
    readonly threadId: ThreadId;
    readonly request: OrchestrationV2RuntimeRequest;
    /** What is being approved, as T3's approval card says it: one line, cut short, scrubbed. */
    readonly summary: string | undefined;
    /** For a team bot's operator: the write windows a Yes may open, `once` first. */
    readonly writeWindows?: ReadonlyArray<BotWriteWindowChoice>;
  }) => Effect.Effect<void, BotChannelError>;
  /** Tells an operator their write window opened or ended, where they opened it. */
  readonly writeWindowChanged?: (
    change:
      | { readonly _tag: "opened"; readonly grant: OpenWriteGrant }
      | {
          readonly _tag: "ended";
          readonly grant: OpenWriteGrant;
          readonly reason: WriteWindowEndReason;
        },
  ) => Effect.Effect<void, BotChannelError>;
  /** Where the asker opens the bot's thread in T3 Code. */
  readonly linkToThread: (threadId: ThreadId) => string;
  /** Tells a bot's owner about its routines: a spent budget, an unusually costly run, a pause. */
  readonly alertOwner?: (alert: {
    readonly botId: BotId;
    readonly owner: string;
    readonly kind: string;
    readonly text: string;
    readonly wakeId?: string;
  }) => Effect.Effect<void, BotChannelError>;
  /** A bot was saved, turned on or off, or deleted; called after running turns stopped. */
  readonly botChanged?: (
    change:
      | { readonly _tag: "saved"; readonly bot: Bot }
      | { readonly _tag: "deleted"; readonly id: BotId },
  ) => Effect.Effect<void>;
}

/** The channels on this server. Adapters register at start, since they wake bots through BotService. */
export class BotChannels extends Context.Service<
  BotChannels,
  {
    readonly get: (channel: BotChannelId) => BotChannel | undefined;
    readonly all: () => ReadonlyArray<BotChannel>;
    readonly register: (channel: BotChannel) => Effect.Effect<void>;
  }
>()("t3/bots/BotChannel/BotChannels") {}

export const makeRegistry = (initial: ReadonlyArray<BotChannel>) => {
  const channels = new Map(initial.map((channel) => [channel.id, channel] as const));
  return BotChannels.of({
    get: (channel) => channels.get(channel),
    all: () => [...channels.values()],
    register: Effect.fn("BotChannels.register")((channel: BotChannel) =>
      Effect.sync(() => void channels.set(channel.id, channel)),
    ),
  });
};

/** T3 Code's own UI: the thread is the conversation, and its approval card is the question. */
const makeT3Channel = (environmentId: EnvironmentId): BotChannel => ({
  id: BOT_T3_CHANNEL,
  reply: () => Effect.void,
  askApproval: () => Effect.void,
  linkToThread: (threadId) =>
    `/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`,
});

/** T3 Code's own channel, open to adapters registering theirs. */
export const layer = Layer.effect(
  BotChannels,
  Effect.gen(function* () {
    const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
    return makeRegistry([makeT3Channel(environmentId)]);
  }),
);
