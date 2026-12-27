import type { PipelineFeishuConfig } from "@t3tools/contracts/pipelineFeishu";
import type * as HttpClient from "effect/http/HttpClient";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { executeConnectedEnvironmentHttpRequest } from "./environmentHttpAuth.ts";
import { createEnvironmentCommand, createEnvironmentQueryAtomFamily } from "./runtime.ts";

function request<A, E, R>(
  input: Omit<
    Parameters<typeof executeConnectedEnvironmentHttpRequest<"pipelineFeishu", A, E, R>>[0],
    "group" | "timeoutMs"
  > & { readonly timeoutMs?: number },
) {
  return executeConnectedEnvironmentHttpRequest({
    group: "pipelineFeishu",
    timeoutMs: 8_000,
    ...input,
  });
}

export function createPipelineFeishuClient<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | HttpClient.HttpClient | R, E>,
) {
  return {
    config: createEnvironmentQueryAtomFamily(runtime, {
      label: "pipeline-feishu:config",
      execute: (_input: null) =>
        request({
          method: "GET",
          url: (urls) => urls.config(),
          request: ({ client, headers }) => client.config({ headers }),
        }),
    }),
    status: createEnvironmentQueryAtomFamily(runtime, {
      label: "pipeline-feishu:status",
      refreshIntervalMs: 5_000,
      execute: (_input: null) =>
        request({
          method: "GET",
          url: (urls) => urls.status(),
          request: ({ client, headers }) => client.status({ headers }),
        }),
    }),
    tickets: createEnvironmentQueryAtomFamily(runtime, {
      label: "pipeline-feishu:tickets",
      refreshIntervalMs: 10_000,
      execute: (_input: null) =>
        request({
          method: "GET",
          url: (urls) => urls.tickets(),
          request: ({ client, headers }) => client.tickets({ headers }),
        }),
    }),
    save: createEnvironmentCommand(runtime, {
      label: "pipeline-feishu:save",
      execute: (payload: PipelineFeishuConfig) =>
        request({
          method: "PUT",
          url: (urls) => urls.setConfig(),
          request: ({ client, headers }) => client.setConfig({ payload, headers }),
        }),
    }),
    testConnection: createEnvironmentCommand(runtime, {
      label: "pipeline-feishu:test-connection",
      execute: (_input: null) =>
        request({
          method: "POST",
          timeoutMs: 15_000,
          url: (urls) => urls.testConnection(),
          request: ({ client, headers }) => client.testConnection({ headers }),
        }),
    }),
    startThread: createEnvironmentCommand(runtime, {
      label: "pipeline-feishu:start-thread",
      execute: (id: string) =>
        request({
          method: "POST",
          timeoutMs: 30_000,
          url: (urls) => urls.startThread({ params: { id } }),
          request: ({ client, headers }) => client.startThread({ params: { id }, headers }),
        }),
    }),
    prepareThread: createEnvironmentCommand(runtime, {
      label: "pipeline-feishu:prepare-thread",
      execute: (id: string) =>
        request({
          method: "POST",
          url: (urls) => urls.prepareThread({ params: { id } }),
          request: ({ client, headers }) => client.prepareThread({ params: { id }, headers }),
        }),
    }),
  };
}
