import {
  EnvironmentId,
  ScheduledTaskDeleteInput,
  ScheduledTaskDeleteResult,
  ScheduledTaskError,
  ScheduledTaskGetWebhookDeliveryInput,
  ScheduledTaskGetWebhookDeliveryResult,
  ScheduledTaskId,
  ScheduledTaskListResult,
  ScheduledTaskListWebhookDeliveriesInput,
  ScheduledTaskListWebhookDeliveriesResult,
  ScheduledTaskMutationResult,
  ScheduledTaskRotateWebhookTokenInput,
  ScheduledTaskSetEnabledInput,
  ScheduledTaskUpsertInput,
  TeamId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import type * as PeerLinks from "../peer/PeerLinks.ts";
import { RunnerProviderBundle } from "./RunnerProviderCatalog.ts";

export const path = "/api/team/runner/scheduled-tasks";
export const requestJson = Schema.fromJsonString(
  Schema.Struct({
    teamId: TeamId,
    environmentId: EnvironmentId,
    command: Schema.Union([
      Schema.TaggedStruct("list", { ids: Schema.Array(ScheduledTaskId) }),
      Schema.TaggedStruct("checkBinding", { runnerHash: Schema.String }),
      Schema.TaggedStruct("upsert", {
        input: ScheduledTaskUpsertInput,
        id: ScheduledTaskId,
        provider: RunnerProviderBundle,
      }),
      Schema.TaggedStruct("setEnabled", { input: ScheduledTaskSetEnabledInput }),
      Schema.TaggedStruct("delete", { input: ScheduledTaskDeleteInput }),
      Schema.TaggedStruct("runNow", { id: ScheduledTaskId }),
      Schema.TaggedStruct("rotateWebhook", { input: ScheduledTaskRotateWebhookTokenInput }),
      Schema.TaggedStruct("listDeliveries", { input: ScheduledTaskListWebhookDeliveriesInput }),
      Schema.TaggedStruct("getDelivery", { input: ScheduledTaskGetWebhookDeliveryInput }),
    ]),
  }),
);
type Request = typeof requestJson.Type;
export const listJson = Schema.fromJsonString(ScheduledTaskListResult);
export const mutationJson = Schema.fromJsonString(ScheduledTaskMutationResult);
export const deleteJson = Schema.fromJsonString(ScheduledTaskDeleteResult);
export const deliveriesJson = Schema.fromJsonString(ScheduledTaskListWebhookDeliveriesResult);
export const deliveryJson = Schema.fromJsonString(ScheduledTaskGetWebhookDeliveryResult);
export const errorJson = Schema.fromJsonString(Schema.Struct({ message: Schema.String }));
const isTaskError = Schema.is(ScheduledTaskError);

export const call = Effect.fn("RunnerScheduledTasks.call")(
  function* (links: PeerLinks.PeerLinks["Service"], input: Request) {
    const peer = yield* links.resolve(input.environmentId);
    if (peer.link.access !== "full-access") {
      return yield* new ScheduledTaskError({
        message: "The runner requires a full-access peer link.",
      });
    }
    const client = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer));
    const response = yield* client
      .execute(
        HttpClientRequest.post(`${peer.url.replace(/\/+$/, "")}${path}`).pipe(
          HttpClientRequest.bearerToken(peer.token),
          HttpClientRequest.bodyText(
            yield* Schema.encodeEffect(requestJson)(input),
            "application/json",
          ),
        ),
      )
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.timeout(input.command._tag === "runNow" ? "40 seconds" : "10 seconds"),
      );
    const body = yield* response.text;
    if (response.status === 200) return body;
    return yield* new ScheduledTaskError({
      message: Schema.decodeOption(errorJson)(body).pipe(
        Option.map((error) => error.message),
        Option.getOrElse(() => "The attached runner refused the scheduled task request."),
      ),
    });
  },
  (effect) =>
    effect.pipe(
      Effect.mapError((cause) =>
        isTaskError(cause)
          ? cause
          : new ScheduledTaskError({
              message: "Could not contact the attached runner for scheduled tasks.",
            }),
      ),
    ),
);

export const decodeList = Schema.decodeUnknownEffect(listJson);
export const decodeMutation = Schema.decodeUnknownEffect(mutationJson);
export const decodeDelete = Schema.decodeUnknownEffect(deleteJson);
export const decodeDeliveries = Schema.decodeUnknownEffect(deliveriesJson);
export const decodeDelivery = Schema.decodeUnknownEffect(deliveryJson);
export const checkBinding = (
  links: PeerLinks.PeerLinks["Service"],
  target: Pick<Request, "teamId" | "environmentId">,
  runnerHash: string,
) =>
  call(links, { ...target, command: { _tag: "checkBinding", runnerHash } }).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
