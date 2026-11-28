// @effect-diagnostics-next-line nodeBuiltinImport:off -- Compare the binding digest without sending the credential.
import * as NodeCrypto from "node:crypto";
import { makeTeamProviderInstanceId, ScheduledTaskError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { ScheduledTaskService } from "../scheduledTasks/ScheduledTaskService.ts";
import { readRunnerBinding } from "./RunnerBinding.ts";
import { syncRunnerProvider } from "./RunnerProviderSetup.ts";
import {
  deleteJson,
  deliveriesJson,
  deliveryJson,
  errorJson,
  listJson,
  mutationJson,
  path,
  requestJson,
} from "./RunnerScheduledTasks.ts";
import { TeamRepository } from "./TeamRepository.ts";

const encodeError = Schema.encodeSync(errorJson);
const isTaskError = Schema.is(ScheduledTaskError);
const headers = { "cache-control": "no-store" };

const handle = Effect.fn("RunnerScheduledTasks.handle")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const forbidden = () => HttpServerResponse.empty({ status: 403, headers });
  if (request.headers.origin !== undefined) return forbidden();
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const caller = yield* auth.authenticateMcpClient(request).pipe(Effect.option);
  if (Option.isNone(caller) || !caller.value.peerLink || caller.value.access !== "full-access")
    return forbidden();
  const body = Schema.decodeOption(requestJson)(
    yield* request.text.pipe(Effect.orElseSucceed(() => "")),
  );
  if (Option.isNone(body)) return HttpServerResponse.empty({ status: 400, headers });
  const input = body.value;
  const store = yield* ServerSecretStore.ServerSecretStore;
  const binding = yield* readRunnerBinding(store).pipe(Effect.option);
  const installed = Option.flatten(binding);
  if (
    Option.isNone(installed) ||
    installed.value.teamId !== input.teamId ||
    installed.value.environmentId !== input.environmentId ||
    installed.value.peerSessionId !== caller.value.sessionId
  )
    return forbidden();
  const command = input.command;
  if (command._tag === "checkBinding") {
    const hash = NodeCrypto.createHash("sha256").update(installed.value.runnerSecret).digest();
    return /^[a-f0-9]{64}$/.test(command.runnerHash) &&
      NodeCrypto.timingSafeEqual(hash, Buffer.from(command.runnerHash, "hex"))
      ? HttpServerResponse.text("{}", { headers })
      : forbidden();
  }
  const repository = yield* TeamRepository;
  const scheduler = yield* ScheduledTaskService;
  const result = yield* Effect.result(
    Effect.gen(function* () {
      if (command._tag === "list") {
        const ids = new Set(command.ids);
        const list = yield* scheduler.list();
        const tasks = yield* Effect.filter(list.tasks, (task) =>
          ids.has(task.id)
            ? repository
                .getRunnerTaskTeam(task.id)
                .pipe(Effect.map((teamId) => teamId === input.teamId))
            : Effect.succeed(false),
        );
        return yield* Schema.encodeEffect(listJson)({ ...list, tasks });
      }
      const id =
        command._tag === "upsert" || command._tag === "runNow" ? command.id : command.input.id;
      const registered = yield* repository.getRunnerTaskTeam(id);
      if (
        registered !== input.teamId &&
        !(
          command._tag === "upsert" &&
          registered === null &&
          (yield* repository.registerRunnerTask(id, input.teamId))
        )
      )
        return yield* new ScheduledTaskError({
          message: "The runner task does not belong to this team.",
        });
      switch (command._tag) {
        case "upsert":
          if (
            !command.provider.provider.enabled ||
            command.provider.provider.teamId !== input.teamId ||
            makeTeamProviderInstanceId(
              input.teamId,
              command.provider.provider.providerInstanceId,
            ) !== command.input.modelSelection.instanceId
          ) {
            return yield* new ScheduledTaskError({
              message: "The provider does not match the scheduled task's team.",
            });
          }
          yield* syncRunnerProvider(store, command.provider);
          return yield* Schema.encodeEffect(mutationJson)(
            yield* scheduler.upsert({ ...command.input, id }),
          );
        case "setEnabled":
          return yield* Schema.encodeEffect(mutationJson)(
            yield* scheduler.setEnabled(command.input),
          );
        case "delete":
          return yield* Schema.encodeEffect(deleteJson)(yield* scheduler.delete(command.input));
        case "runNow":
          return yield* Schema.encodeEffect(mutationJson)(yield* scheduler.runNow({ id }));
        case "rotateWebhook":
          return yield* Schema.encodeEffect(mutationJson)(
            yield* scheduler.rotateWebhookToken(command.input),
          );
        case "listDeliveries":
          return yield* Schema.encodeEffect(deliveriesJson)(
            yield* scheduler.listWebhookDeliveries(command.input),
          );
        case "getDelivery":
          return yield* Schema.encodeEffect(deliveryJson)(
            yield* scheduler.getWebhookDelivery(command.input),
          );
      }
    }),
  );
  return result._tag === "Success"
    ? HttpServerResponse.text(result.success, { contentType: "application/json", headers })
    : HttpServerResponse.text(
        encodeError({
          message: isTaskError(result.failure)
            ? result.failure.message
            : "Could not process the attached runner schedule request.",
        }),
        { status: 400, contentType: "application/json", headers },
      );
});

export const layer = HttpRouter.add("POST", path, handle());
