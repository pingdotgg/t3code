import {
  BotNotImplementedError,
  type AlreadyDecidedError,
  type AlreadyUndoneError,
  type ActivityItem,
  type ActivityUndoneNotification,
  type ActivitySummary,
  type Bot,
  type BotBusyError,
  type BotConversation,
  type BotDeletedError,
  type BotHandoffThreadNotFoundError,
  type BotId,
  type BotNotFoundError,
  type BotPatch,
  type BotRun,
  type BotRunEndedError,
  type BotRunId,
  type BotRunNotFoundError,
  type BotRunPage,
  type BotRunTrigger,
  type BotStillEnabledError,
  type BotThreadAction,
  type BotThreadAttribution,
  type BotThreadAttributionInput,
  type BotThreadLink,
  type BotThreadNotLinkedError,
  type BotThreadRunningError,
  type BotValidationError,
  type CreateBotInput,
  type DecideInboxInput,
  type DeskFilter,
  type DeskPage,
  type EmitInput,
  type InboxDecidedNotification,
  type InboxItem,
  type InboxSource,
  type InboxState,
  type LoadedTemplate,
  type MessageSource,
  type NotUndoableError,
  type PayloadInvalidError,
  type PluginBotBus,
  type PluginBots,
  type ReasonRequiredError,
  type RunStartReceipt,
  type TemplateError,
  type TemplateManifest,
  type ThreadId,
  type TopicEmitResult,
  type TopicMessage,
  type TopicNotAllowedError,
  type TopicPage,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ProcessRunner from "../../processRunner.ts";
import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import * as BotDatabase from "../BotDatabase.ts";
import * as TopicBusLive from "../bus/TopicBus.ts";
import * as Conversations from "../conversations/BotConversations.ts";
import * as Desk from "../desk/BuiltInDesk.ts";
import * as ThreadGuard from "../guard/BotThreadGuard.ts";
import * as Registry from "../registry/BotRegistry.ts";
import * as Runs from "../run/BotRunService.ts";
import * as Templates from "../templates/TemplateLoader.ts";

export { parseCredentialRef } from "../credentials/parseCredentialRef.ts";

// Preserve the frozen business error channels while these implementations are absent.
const reject = () => Promise.reject(BotNotImplementedError.stub);
const unsupported = (): never => {
  throw BotNotImplementedError.stub;
};

// DD-780
export class BotRegistry extends Context.Service<
  BotRegistry,
  {
    readonly list: () => Effect.Effect<readonly Bot[]>;
    readonly create: (
      input: CreateBotInput,
      by: Bot["createdBy"],
    ) => Effect.Effect<Bot, BotValidationError | TemplateError>;
    readonly update: (
      id: BotId,
      patch: BotPatch,
    ) => Effect.Effect<Bot, BotNotFoundError | BotValidationError>;
    readonly setEnabled: (id: BotId, enabled: boolean) => Effect.Effect<Bot, BotNotFoundError>;
    readonly remove: (id: BotId) => Effect.Effect<void, BotNotFoundError | BotStillEnabledError>;
    readonly subscribe: () => Stream.Stream<readonly Bot[]>;
  }
>()("t3/bots/contract/services/BotRegistry") {}

export class TemplateLoader extends Context.Service<
  TemplateLoader,
  {
    readonly list: () => Effect.Effect<readonly TemplateManifest[], TemplateError>;
    readonly load: (templateId: string) => Effect.Effect<LoadedTemplate, TemplateError>;
    readonly importDir: (sourceDir: string) => Effect.Effect<TemplateManifest, TemplateError>;
  }
>()("t3/bots/contract/services/TemplateLoader") {}

// DD-781
export class TopicBus extends Context.Service<
  TopicBus,
  {
    readonly emit: (
      source: MessageSource,
      input: EmitInput,
    ) => Effect.Effect<
      TopicEmitResult,
      TopicNotAllowedError | BotRunEndedError | PayloadInvalidError
    >;
    readonly read: (topic: string, page: TopicPage) => Effect.Effect<readonly TopicMessage[]>;
    readonly subscribe: (topic: string) => Stream.Stream<TopicMessage>;
    readonly activityRevision: () => Stream.Stream<number>;
    readonly notifyActivityUndone: (item: ActivityUndoneNotification) => Effect.Effect<void>;
    readonly notifyInboxDecided: (item: InboxDecidedNotification) => Effect.Effect<void>;
  }
>()("t3/bots/contract/services/TopicBus") {}

export const topicBusLayer = Layer.effect(TopicBus, TopicBusLive.make).pipe(
  Layer.provideMerge(BotDatabase.layer),
);

// DD-782
export class BotRunService extends Context.Service<
  BotRunService,
  {
    readonly trigger: (
      botId: BotId,
      trigger: BotRunTrigger,
      input?: string,
    ) => Effect.Effect<BotRun, BotNotFoundError | BotBusyError>;
    readonly start: (
      id: BotRunId,
    ) => Effect.Effect<RunStartReceipt, BotRunNotFoundError | BotRunEndedError>;
    readonly finish: (
      id: BotRunId,
      summary: string,
    ) => Effect.Effect<void, BotRunNotFoundError | BotRunEndedError>;
    readonly get: (id: BotRunId) => Effect.Effect<BotRun, BotRunNotFoundError>;
    readonly listForBot: (botId: BotId, page: BotRunPage) => Effect.Effect<readonly BotRun[]>;
    readonly subscribe: (botId?: BotId) => Stream.Stream<BotRun>;
    // DD-786
    readonly awaitOutcome: (id: BotRunId) => Effect.Effect<BotRun, BotRunNotFoundError>;
  }
>()("t3/bots/contract/services/BotRunService") {}

export { botRunEnvForThread } from "../run/botRunEnv.ts";

// DD-783
export const ensureBotHomeProject = Effect.fn("Bots.ensureBotHomeProject")(function* (
  botId: BotId,
  displayName: string,
) {
  const folders = yield* ManagedProjectFolders;
  return yield* folders.ensureBotHomeProject(botId, displayName);
});

export { isBotHomeProject } from "../../project/ManagedProjectFolders.ts";

export class BotConversations extends Context.Service<
  BotConversations,
  {
    readonly open: (
      botId: BotId,
    ) => Effect.Effect<BotConversation, BotNotFoundError | BotDeletedError>;
    readonly listForBot: (botId: BotId) => Effect.Effect<readonly BotThreadLink[]>;
    readonly changes: Stream.Stream<void>;
  }
>()("t3/bots/contract/services/BotConversations") {}

export const botConversationsLayer = Layer.effect(BotConversations, Conversations.make).pipe(
  Layer.provide(BotDatabase.layer),
);

// DD-785
export class BotThreadGuard extends Context.Service<
  BotThreadGuard,
  {
    readonly actingBot: (callerThreadId: ThreadId) => Effect.Effect<BotId | null>;
    readonly check: (
      botId: BotId,
      threadId: ThreadId,
      action: BotThreadAction,
    ) => Effect.Effect<void, BotThreadNotLinkedError | BotThreadRunningError>;
    readonly recordLaunched: (botId: BotId, threadId: ThreadId) => Effect.Effect<BotThreadLink>;
    readonly handTo: (
      botId: BotId,
      threadId: ThreadId,
      by: { kind: "user" },
    ) => Effect.Effect<
      BotThreadLink,
      BotNotFoundError | BotDeletedError | BotHandoffThreadNotFoundError
    >;
    readonly attribution: (
      input: BotThreadAttributionInput,
    ) => Effect.Effect<BotThreadAttribution | null>;
  }
>()("t3/bots/contract/services/BotThreadGuard") {}

export const botThreadGuardLayer = Layer.effect(BotThreadGuard, ThreadGuard.make).pipe(
  Layer.provide(BotDatabase.layer),
);

export class BuiltInDesk extends Context.Service<
  BuiltInDesk,
  {
    // DD-786
    readonly listActivity: (
      filter: DeskFilter,
      page: DeskPage,
    ) => Effect.Effect<readonly ActivityItem[]>;
    readonly undo: (
      messageId: string,
    ) => Effect.Effect<ActivityItem, NotUndoableError | AlreadyUndoneError>;
    readonly listActivitySummaries: (
      filter: DeskFilter,
      page: DeskPage,
    ) => Effect.Effect<readonly ActivitySummary[]>;
    readonly getActivity: (messageId: string) => Effect.Effect<ActivityItem | null>;
    readonly activityRevision: () => Stream.Stream<number>;
    // DD-787
    readonly listInbox: (state: InboxState, page: DeskPage) => Effect.Effect<readonly InboxItem[]>;
    readonly decide: (
      messageId: string,
      decision: DecideInboxInput,
    ) => Effect.Effect<InboxItem, AlreadyDecidedError | ReasonRequiredError>;
    readonly pendingInboxCount: () => Stream.Stream<number>;
    readonly sourceOf: (messageId: string) => Effect.Effect<InboxSource>;
  }
>()("t3/bots/contract/services/BuiltInDesk") {}

// DD-788
export const pluginBotCapabilities = (): { bus: PluginBotBus; bots: PluginBots } => ({
  bus: { publish: reject, subscribe: unsupported, read: reject },
  bots: {
    list: reject,
    openConversation: reject,
    importTemplate: reject,
    create: reject,
    setEnabled: reject,
    runNow: reject,
    getRun: reject,
  },
});

export const templateLoaderLayer = Layer.effect(TemplateLoader, Templates.make).pipe(
  Layer.provide(ProcessRunner.layer),
);
export const botRegistryLayer = Layer.effect(
  BotRegistry,
  Effect.flatMap(TemplateLoader, Registry.make),
);

export const botManagementLayer = botRegistryLayer.pipe(
  Layer.provideMerge(templateLoaderLayer),
  Layer.provide(BotDatabase.layer),
);

export const botRunLayer = Layer.effect(BotRunService, Runs.make).pipe(
  Layer.provide(Layer.merge(botManagementLayer, BotDatabase.layer)),
);

export const builtInDeskLayer = Layer.provide(Desk.layer(BuiltInDesk), topicBusLayer);

export const layer = Layer.mergeAll(
  botManagementLayer,
  topicBusLayer,
  botRunLayer,
  botConversationsLayer,
  botThreadGuardLayer,
  builtInDeskLayer,
);
