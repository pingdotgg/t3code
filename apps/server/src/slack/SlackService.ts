import type {
  SlackActivityKeyInput,
  SlackConnectionStatus,
  SlackConversation,
  SlackConversationList,
  SlackConversationRef,
  SlackError,
  SlackListInput,
  SlackMarkSeenInput,
  SlackReadInput,
  SlackReadThreadInput,
  SlackSearchInput,
  SlackSearchResult,
  SlackSendMessageInput,
  SlackSendMessageResult,
  SlackSendUnconfirmed,
  SlackStreamEvent,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as SlackActivity from "./SlackActivity.ts";
import * as SlackReads from "./SlackReads.ts";
import * as SlackSender from "./SlackSender.ts";

export class SlackService extends Context.Service<
  SlackService,
  {
    readonly status: Effect.Effect<SlackConnectionStatus>;
    readonly refreshStatus: Effect.Effect<SlackConnectionStatus>;
    readonly subscribe: Stream.Stream<SlackStreamEvent>;
    readonly listConversations: (
      input: SlackListInput,
    ) => Effect.Effect<SlackConversationList, SlackError>;
    readonly search: (
      input: SlackSearchInput,
      options?: { readonly fullText?: boolean },
    ) => Effect.Effect<SlackSearchResult, SlackError>;
    readonly readConversation: (
      input: SlackReadInput,
    ) => Effect.Effect<SlackConversation, SlackError>;
    readonly readThread: (
      input: SlackReadThreadInput,
    ) => Effect.Effect<SlackConversation, SlackError>;
    readonly markSeen: (input: SlackMarkSeenInput) => Effect.Effect<void, SlackError>;
    readonly markUnseen: (input: SlackConversationRef) => Effect.Effect<void, SlackError>;
    readonly dismiss: (input: SlackActivityKeyInput) => Effect.Effect<void, SlackError>;
    readonly undismiss: (input: SlackActivityKeyInput) => Effect.Effect<void, SlackError>;
    readonly sendMessage: (
      input: SlackSendMessageInput,
    ) => Effect.Effect<SlackSendMessageResult, SlackError | SlackSendUnconfirmed>;
  }
>()("t3/slack/SlackService") {}

export const make: Effect.Effect<
  SlackService["Service"],
  never,
  SlackReads.SlackReads | SlackActivity.SlackActivity | SlackSender.SlackSender | Scope.Scope
> = Effect.gen(function* () {
  const reads = yield* SlackReads.SlackReads;
  const activity = yield* SlackActivity.SlackActivity;
  const sender = yield* SlackSender.SlackSender;

  yield* activity.invalidations.pipe(Stream.runForEach(reads.invalidate), Effect.forkScoped);
  yield* activity.identity.pipe(Stream.runForEach(reads.setIdentity), Effect.forkScoped);

  return SlackService.of({
    status: activity.status,
    refreshStatus: activity.restart,
    subscribe: activity.events,
    listConversations: reads.listConversations,
    search: reads.search,
    readConversation: reads.readConversation,
    readThread: reads.readThread,
    markSeen: activity.markSeen,
    markUnseen: activity.markUnseen,
    dismiss: activity.dismiss,
    undismiss: activity.undismiss,
    sendMessage: sender.send,
  });
});
