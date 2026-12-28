import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  CrystalAction,
  CrystalConfirm,
  PipelineGraphQuery,
  PipelineManualLink,
  PipelineReferenceSearch,
  ScratchCapture,
  ScratchPromote,
} from "@t3tools/contracts/pipelineKnowledge";
import type * as HttpClient from "effect/http/HttpClient";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { executeConnectedEnvironmentHttpRequest } from "./environmentHttpAuth.ts";
import { createEnvironmentCommand, createEnvironmentQueryAtomFamily } from "./runtime.ts";

export function shortLabel(text: string, limit: number) {
  const characters = Array.from(text.replace(/\s+/g, " ").trim());
  return characters.length <= limit
    ? characters.join("")
    : characters.slice(0, limit - 1).join("") + "…";
}

function request<A, E, R>(
  input: Omit<
    Parameters<typeof executeConnectedEnvironmentHttpRequest<"pipelineKnowledge", A, E, R>>[0],
    "group" | "timeoutMs"
  >,
  timeoutMs = 8_000,
) {
  return executeConnectedEnvironmentHttpRequest({
    group: "pipelineKnowledge",
    timeoutMs,
    ...input,
  });
}

export function createPipelineKnowledgeClient<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | HttpClient.HttpClient | R, E>,
) {
  return {
    search: createEnvironmentQueryAtomFamily(runtime, {
      label: "pipeline-knowledge:search",
      idleTtlMs: 0,
      execute: (query: typeof PipelineReferenceSearch.Type) =>
        request({
          method: "GET",
          url: (urls) => urls.search({ query }),
          request: ({ client, headers }) => client.search({ query, headers }),
        }),
    }),
    overview: createEnvironmentQueryAtomFamily(runtime, {
      label: "pipeline-knowledge:overview",
      execute: (_input: Record<string, never>) =>
        request({
          method: "GET",
          url: (urls) => urls.overview(),
          request: ({ client, headers }) => client.overview({ headers }),
        }),
    }),
    crystal: createEnvironmentQueryAtomFamily(runtime, {
      label: "pipeline-knowledge:crystal",
      execute: (id: string) =>
        request({
          method: "GET",
          url: (urls) => urls.crystal({ params: { id } }),
          request: ({ client, headers }) => client.crystal({ params: { id }, headers }),
        }),
    }),
    graph: createEnvironmentQueryAtomFamily(runtime, {
      label: "pipeline-knowledge:graph",
      execute: (query: typeof PipelineGraphQuery.Type) =>
        request({
          method: "GET",
          url: (urls) => urls.graph({ query }),
          request: ({ client, headers }) => client.graph({ query, headers }),
        }),
    }),
    scratch: createEnvironmentQueryAtomFamily(runtime, {
      label: "pipeline-knowledge:scratch",
      execute: (query: { readonly threadId?: ThreadId }) =>
        request({
          method: "GET",
          url: (urls) => urls.scratch({ query }),
          request: ({ client, headers }) => client.scratch({ query, headers }),
        }),
    }),
    crystalAction: createEnvironmentCommand(runtime, {
      label: "pipeline-knowledge:crystal-action",
      execute: (payload: typeof CrystalAction.Type) =>
        request(
          {
            method: "POST",
            url: (urls) => urls.crystalAction(),
            request: ({ client, headers }) => client.crystalAction({ payload, headers }),
          },
          payload.action === "prefill" ? 55_000 : undefined,
        ),
    }),
    confirm: createEnvironmentCommand(runtime, {
      label: "pipeline-knowledge:confirm",
      execute: ({
        id,
        payload,
      }: {
        readonly id: string;
        readonly payload: typeof CrystalConfirm.Type;
      }) =>
        request({
          method: "POST",
          url: (urls) => urls.confirm({ params: { id } }),
          request: ({ client, headers }) => client.confirm({ params: { id }, payload, headers }),
        }),
    }),
    capture: createEnvironmentCommand(runtime, {
      label: "pipeline-knowledge:capture",
      execute: (payload: typeof ScratchCapture.Type) =>
        request({
          method: "POST",
          url: (urls) => urls.capture(),
          request: ({ client, headers }) => client.capture({ payload, headers }),
        }),
    }),
    promote: createEnvironmentCommand(runtime, {
      label: "pipeline-knowledge:promote",
      execute: ({
        id,
        payload,
      }: {
        readonly id: string;
        readonly payload: typeof ScratchPromote.Type;
      }) =>
        request({
          method: "POST",
          url: (urls) => urls.promote({ params: { id } }),
          request: ({ client, headers }) => client.promote({ params: { id }, payload, headers }),
        }),
    }),
    removeScratch: createEnvironmentCommand(runtime, {
      label: "pipeline-knowledge:remove-scratch",
      execute: (id: string) =>
        request({
          method: "DELETE",
          url: (urls) => urls.removeScratch({ params: { id } }),
          request: ({ client, headers }) => client.removeScratch({ params: { id }, headers }),
        }),
    }),
    setLink: createEnvironmentCommand(runtime, {
      label: "pipeline-knowledge:set-link",
      execute: ({
        remove,
        ...payload
      }: typeof PipelineManualLink.Type & { readonly remove?: boolean }) =>
        remove
          ? request({
              method: "DELETE",
              url: (urls) => urls.removeLink({ query: payload }),
              request: ({ client, headers }) => client.removeLink({ query: payload, headers }),
            })
          : request({
              method: "POST",
              url: (urls) => urls.addLink(),
              request: ({ client, headers }) => client.addLink({ payload, headers }),
            }),
    }),
  };
}
