// One event connector: a GitHub repository's webhook events triaged by a bot.
// The connector owns no delivery machinery of its own: it is an auditable
// wrapper over a webhook scheduled task, so verification, dedupe, filtering
// and dispatch all stay in ScheduledTaskService.
import {
  BotEventConnectorError,
  buildGitHubTriageFilters,
  buildGitHubTriagePromptTemplate,
  buildSampleGitHubWebhookPayload,
  DEFAULT_GITHUB_TRIAGE_SCOPE,
  GitHubEventConnector,
  type BotEventConnectorDeleteInput,
  type BotEventConnectorDeleteResult,
  type BotEventConnectorListInput,
  type BotEventConnectorListResult,
  type BotEventConnectorTestInput,
  type BotEventConnectorTestResult,
  type BotEventConnectorUpsertInput,
  type BotEventConnectorUpsertResult,
  type EventConnectorDeliveryOutcome,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import {
  describeFailedWebhookFilter,
  findFailedWebhookFilter,
} from "../scheduledTasks/webhookFilter.ts";
import { renderWebhookPrompt, type WebhookRequest } from "../scheduledTasks/webhookTemplate.ts";
import { BotStore } from "./BotStore.ts";
import * as CollectionStore from "./collectionStore.ts";

const connectorError = (message: string, connectorId?: string) =>
  new BotEventConnectorError({
    message,
    ...(connectorId === undefined
      ? {}
      : { connectorId: connectorId as GitHubEventConnector["id"] }),
  });

export class EventConnectorService extends Context.Service<
  EventConnectorService,
  {
    readonly list: (
      input: BotEventConnectorListInput,
    ) => Effect.Effect<BotEventConnectorListResult, BotEventConnectorError>;
    readonly subscribeList: (
      input: BotEventConnectorListInput,
    ) => Stream.Stream<BotEventConnectorListResult, BotEventConnectorError>;
    readonly upsert: (
      input: BotEventConnectorUpsertInput,
    ) => Effect.Effect<BotEventConnectorUpsertResult, BotEventConnectorError>;
    readonly delete: (
      input: BotEventConnectorDeleteInput,
    ) => Effect.Effect<BotEventConnectorDeleteResult, BotEventConnectorError>;
    readonly sendTestEvent: (
      input: BotEventConnectorTestInput,
    ) => Effect.Effect<BotEventConnectorTestResult, BotEventConnectorError>;
  }
>()("simplycode/bots/EventConnectorService") {}

const decodeConnector = Schema.decodeUnknownEffect(GitHubEventConnector);

export const layer = Layer.effect(
  EventConnectorService,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const settings = yield* ServerSettings.ServerSettingsService;
    const botStore = yield* BotStore;
    const random = yield* SecureRandom.SecureRandom;
    const scheduledTasks = yield* ScheduledTasks.ScheduledTaskService;
    const store = yield* CollectionStore.makeCollectionStore({
      directory: path.join(config.baseDir, "event-connectors"),
      kind: "event connector",
      decode: decodeConnector,
      decodeId: (value) =>
        value.trim().length > 0 ? (value as GitHubEventConnector["id"]) : undefined,
    });

    const requireEnabled = Effect.fn("EventConnectorService.requireEnabled")(function* () {
      const current = yield* settings.getSettings.pipe(
        Effect.mapError((error) => connectorError(error.message)),
      );
      if (!current.botEventConnectorEnabled) {
        return yield* connectorError(
          "GitHub event connectors are off. Turn on the bot event connector lab first.",
        );
      }
    });

    const sortedList = (items: ReadonlyArray<GitHubEventConnector>) =>
      [...items].toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));

    return EventConnectorService.of({
      list: Effect.fn("EventConnectorService.list")(function* () {
        const items = yield* store.items();
        return { connectors: sortedList(items) } satisfies BotEventConnectorListResult;
      }),
      subscribeList: () =>
        store.changes.pipe(
          Stream.map((current) => ({
            connectors: sortedList([...current.items.values()]),
          })),
        ),
      upsert: Effect.fn("EventConnectorService.upsert")(function* (input) {
        yield* requireEnabled();
        const bot = yield* botStore.find(input.botId);
        if (bot === undefined) {
          return yield* connectorError(`Bot ${input.botId} does not exist.`);
        }
        const existing = input.id === undefined ? undefined : yield* store.find(input.id);
        const now = DateTime.formatIso(yield* DateTime.now);
        const mutation = yield* scheduledTasks
          .upsert({
            ...(existing?.scheduledTaskId === undefined ? {} : { id: existing.scheduledTaskId }),
            title: input.name,
            prompt: buildGitHubTriagePromptTemplate(input.repository),
            enabled: input.enabled,
            schedule: {
              type: "webhook",
              signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" },
              dedupe: { replayKey: "{{headers.x-github-delivery}}" },
              filters: buildGitHubTriageFilters(input.repository, input.events),
            },
            projectId: bot.projectId,
            botId: bot.id,
            workspaceStrategy: bot.workspaceStrategy,
            modelSelection: bot.modelSelection,
            runtimeMode: "approval-required",
            interactionMode: bot.interactionMode,
          })
          .pipe(Effect.mapError((error) => connectorError(error.message)));
        const connector: GitHubEventConnector = {
          id: existing?.id ?? input.id ?? (yield* store.allocateId(input.name)),
          name: input.name,
          botId: bot.id,
          projectId: bot.projectId,
          repository: input.repository,
          accountLabel: input.accountLabel,
          scopeSummary: DEFAULT_GITHUB_TRIAGE_SCOPE as GitHubEventConnector["scopeSummary"],
          events: [...input.events],
          scheduledTaskId: mutation.task.id,
          enabled: input.enabled,
          lastDelivery: existing?.lastDelivery ?? null,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        };
        yield* store
          .write(connector)
          .pipe(Effect.mapError((error) => connectorError(error.message)));
        return { connector } satisfies BotEventConnectorUpsertResult;
      }),
      delete: Effect.fn("EventConnectorService.delete")(function* (input) {
        const existing = yield* store.find(input.id);
        if (existing === undefined) {
          return yield* connectorError("Event connector not found.", input.id);
        }
        yield* store
          .remove(input.id)
          .pipe(Effect.mapError((error) => connectorError(error.message)));
        if (existing.scheduledTaskId !== undefined) {
          yield* scheduledTasks.delete({ id: existing.scheduledTaskId }).pipe(Effect.ignore);
        }
        return { id: input.id } satisfies BotEventConnectorDeleteResult;
      }),
      sendTestEvent: Effect.fn("EventConnectorService.sendTestEvent")(function* (input) {
        yield* requireEnabled();
        const existing = yield* store.find(input.id);
        if (existing === undefined) {
          return yield* connectorError("Event connector not found.", input.id);
        }
        const event = input.event ?? existing.events[0] ?? "issues";
        const deliveryId = Buffer.from(yield* random.randomBytes(8)).toString("hex");
        const sample = buildSampleGitHubWebhookPayload({
          repository: existing.repository,
          event,
          ...(input.sampleTitle === undefined ? {} : { title: input.sampleTitle }),
          ...(input.sampleBody === undefined ? {} : { body: input.sampleBody }),
          deliveryId,
        });
        // Fully local verification: the same filter and prompt rendering the
        // webhook route would apply, against a synthetic request. Nothing is
        // sent to GitHub or to the agent.
        const request: WebhookRequest = {
          method: "POST",
          path: "/webhook/test",
          query: "",
          headers: sample.headers,
          bodyText: sample.body,
        };
        const filters = buildGitHubTriageFilters(existing.repository, existing.events);
        const failedFilter = findFailedWebhookFilter(filters, request);
        const frameId = Buffer.from(yield* random.randomBytes(8)).toString("hex");
        const rendered = renderWebhookPrompt(
          buildGitHubTriagePromptTemplate(existing.repository),
          request,
          frameId,
        );
        const outcome: EventConnectorDeliveryOutcome = failedFilter ? "filtered" : "delivered";
        const summary = failedFilter
          ? describeFailedWebhookFilter(failedFilter)
          : `Test ${event} delivery would reach the bot.`;
        const now = DateTime.formatIso(yield* DateTime.now);
        const connector: GitHubEventConnector = {
          ...existing,
          lastDelivery: {
            deliveryId: deliveryId as GitHubEventConnector["id"],
            event,
            action: sample.action,
            receivedAt: now,
            outcome,
            summary,
            isTestEvent: true,
          },
          updatedAt: now,
        };
        yield* store
          .write(connector)
          .pipe(Effect.mapError((error) => connectorError(error.message)));
        return {
          connector,
          outcome,
          renderedPromptPreview: rendered.prompt,
          filteredReason: failedFilter ? describeFailedWebhookFilter(failedFilter) : null,
        } satisfies BotEventConnectorTestResult;
      }),
    });
  }),
);
