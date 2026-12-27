import type {
  ReadingFileQuery,
  ReadingMarkInput,
  ReadingTarget,
  ReadingTargetsQuery,
} from "@t3tools/contracts/pipelineReadingPath";
import type * as HttpClient from "effect/http/HttpClient";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { executeConnectedEnvironmentHttpRequest } from "./environmentHttpAuth.ts";
import { createEnvironmentCommand, createEnvironmentQueryAtomFamily } from "./runtime.ts";

function request<A, E, R>(
  input: Omit<
    Parameters<typeof executeConnectedEnvironmentHttpRequest<"pipelineReadingPath", A, E, R>>[0],
    "group"
  >,
) {
  return executeConnectedEnvironmentHttpRequest({ group: "pipelineReadingPath", ...input });
}

export function createPipelineReadingPathClient<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | HttpClient.HttpClient | R, E>,
) {
  return {
    targets: createEnvironmentQueryAtomFamily(runtime, {
      label: "reading-path:targets",
      idleTtlMs: 0,
      execute: (query: typeof ReadingTargetsQuery.Type) =>
        request({
          method: "GET",
          timeoutMs: 15_000,
          url: (urls) => urls.targets({ query }),
          request: ({ client, headers }) => client.targets({ query, headers }),
        }),
    }),
    load: createEnvironmentQueryAtomFamily(runtime, {
      label: "reading-path:load",
      idleTtlMs: 0,
      execute: (payload: ReadingTarget) =>
        request({
          method: "POST",
          timeoutMs: 65_000,
          url: (urls) => urls.load(),
          request: ({ client, headers }) => client.load({ payload, headers }),
        }),
    }),
    refresh: createEnvironmentCommand(runtime, {
      label: "reading-path:refresh",
      execute: (payload: ReadingTarget) =>
        request({
          method: "POST",
          timeoutMs: 65_000,
          url: (urls) => urls.refresh(),
          request: ({ client, headers }) => client.refresh({ payload, headers }),
        }),
    }),
    markRead: createEnvironmentCommand(runtime, {
      label: "reading-path:mark-read",
      execute: (payload: typeof ReadingMarkInput.Type) =>
        request({
          method: "POST",
          timeoutMs: 8_000,
          url: (urls) => urls.markRead(),
          request: ({ client, headers }) => client.markRead({ payload, headers }),
        }),
    }),
    file: createEnvironmentQueryAtomFamily(runtime, {
      label: "reading-path:file",
      idleTtlMs: 0,
      execute: (query: typeof ReadingFileQuery.Type) =>
        request({
          method: "GET",
          timeoutMs: 15_000,
          url: (urls) => urls.file({ query }),
          request: ({ client, headers }) => client.file({ query, headers }),
        }),
    }),
  };
}

export function parseReadingPullRequest(value: string) {
  const match = /^([A-Za-z0-9][A-Za-z0-9-]*\/(?!\.{1,2}#)[A-Za-z0-9_.-]+)#([1-9][0-9]*)$/.exec(
    value.trim(),
  );
  const pullNumber = Number(match?.[2]);
  if (!match?.[1] || !Number.isSafeInteger(pullNumber) || match[1].length > 201) return null;
  return { repoSlug: match[1].toLowerCase(), pullNumber };
}
