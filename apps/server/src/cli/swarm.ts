// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { SwarmAction } from "@t3tools/contracts/swarm";
import * as Effect from "effect/Effect";
import * as Command from "effect/cli/Command";
import * as Argument from "effect/cli/Argument";
import { projectLocationFlags } from "./config.ts";
import { withServiceRpc } from "./serviceRpc.ts";
import { printJson } from "./thread.ts";

const id = Argument.String("id").pipe(Argument.withDescription("Swarm id from akcode swarm list."));
const list = Command.make("list", projectLocationFlags).pipe(
  Command.withDescription("List swarm plans and runs, newest first."),
  Command.withHandler((flags) =>
    withServiceRpc(
      { ...flags, scopes: [AuthOrchestrationReadScope], clientLabel: "akcode swarm list" },
      (client) => client[WS_METHODS.swarmList]({}).pipe(Effect.flatMap(printJson)),
    ),
  ),
);
const status = Command.make("status", { ...projectLocationFlags, id }).pipe(
  Command.withDescription("Read the plan, usage holds, worker threads and results."),
  Command.withHandler((flags) =>
    withServiceRpc(
      { ...flags, scopes: [AuthOrchestrationReadScope], clientLabel: "akcode swarm status" },
      (client) => client[WS_METHODS.swarmGet]({ id: flags.id }).pipe(Effect.flatMap(printJson)),
    ),
  ),
);
const control = <A extends SwarmAction>(action: A, description: string) =>
  Command.make(action, { ...projectLocationFlags, id }).pipe(
    Command.withDescription(description),
    Command.withHandler((flags) =>
      withServiceRpc(
        {
          ...flags,
          scopes: [AuthOrchestrationOperateScope],
          clientLabel: `akcode swarm ${action}`,
        },
        (client) =>
          client[WS_METHODS.swarmControl]({ id: flags.id, action }).pipe(Effect.flatMap(printJson)),
      ),
    ),
  );
export const swarmCommand = Command.make("swarm").pipe(
  Command.withDescription("Review a /swarm proposal and manage its workers."),
  Command.withSubcommands([
    list,
    status,
    control("start", "Approve a proposed swarm and start workers."),
    control("pause", "Hold new workers while active runs finish."),
    control("resume", "Continue a paused swarm, including after a failed probe."),
    control("cancel", "Dismiss a plan or cancel queued and running tasks."),
  ]),
);
