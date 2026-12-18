import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { FileDiffContentsLoader, FileDiffMetadata } from "@pierre/diffs";
import {
  EnvironmentId,
  ProjectCodeQuery,
  type PullRequestRef,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useFeatureClient } from "@t3tools/plugin-api/feature-client";
import type {
  PullRequestCodePathOptions,
  PullRequestCodePosition,
  PullRequestCodeRevealResult,
  PullRequestCodeViewProps,
  PullRequestFeatureContext,
  PullRequestRead,
  PullRequestRevisionFile,
} from "@t3tools/plugin-api/ui";
import type { RegisteredPullRequestCodeView } from "@t3tools/plugin-api/ui-registry";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { AtomRegistry } from "effect/reactivity";
import { useContext, useInsertionEffect, useRef } from "react";

import { HostFeatureClientProvider } from "~/federation/featureClient";
import { useStableCallback } from "~/hooks/useStableCallback";
import { resolveFileDiffPath } from "~/lib/diffRendering";
import { useThreadShell } from "~/state/entities";
import { projectCode } from "~/state/projectCode";
import { serverEnvironment } from "~/state/server";
import { pullRequestFeatureScope } from "./pullRequestDetail.logic";

const decodeQuery = Schema.decodeUnknownOption(ProjectCodeQuery, { onExcessProperty: "error" });
const maxBytes = 1024 * 1024;

// A whole-PR file read follows the current head. Only trust its lines if the bytes
// still match the Git object in the displayed patch.
async function matchesBlob(bytes: Uint8Array, oid: string | undefined) {
  if (!oid || !/^[0-9a-f]{7,40}$/.test(oid) || !globalThis.crypto?.subtle) return false;
  const header = new TextEncoder().encode(`blob ${bytes.length}\0`);
  const blob = new Uint8Array(header.length + bytes.length);
  blob.set(header);
  blob.set(bytes, header.length);
  const digest = await crypto.subtle.digest("SHA-1", blob);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .startsWith(oid);
}

export function ActiveReviewLayout({
  layout,
  reference,
  loadedFiles,
  loadDiffFiles,
  onRevealLocation,
  threadRef,
  ...props
}: Omit<PullRequestCodeViewProps, "revealLocation" | "readRevisionFile" | "environmentId"> & {
  readonly environmentId: EnvironmentId;
  readonly reference: PullRequestRef;
  readonly loadedFiles: ReadonlyArray<FileDiffMetadata>;
  readonly loadDiffFiles: FileDiffContentsLoader;
  readonly layout: RegisteredPullRequestCodeView;
  readonly threadRef: ScopedThreadRef | null;
  readonly onRevealLocation: (
    path: string,
    position: PullRequestCodePosition | undefined,
    signal: AbortSignal,
    options?: PullRequestCodePathOptions,
  ) => Promise<PullRequestCodeRevealResult>;
}) {
  const linked = threadRef?.environmentId === props.environmentId ? threadRef : null;
  const thread = useThreadShell(linked);
  const host = reference.host ?? (URL.canParse(props.url) ? new URL(props.url).host : null);
  const scope =
    host === null
      ? null
      : pullRequestFeatureScope(props.environmentId, { ...reference, host }, linked, thread);
  const registry = useContext(RegistryContext);
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const canRead = useAtomValue(projectCode.query.permissionAtom(props.environmentId));
  const canQuery = canRead && config?.environment.capabilities.projectCode === true;
  const lifetime = useRef<AbortSignal | null>(null);
  const latestReveal = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- revoke retained callbacks before another review's layout effects run
  useInsertionEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller.signal;
    return () => {
      controller.abort();
      latestReveal.current?.abort();
    };
  }, []);
  const readRevisionFile = useStableCallback(
    async (path: string): Promise<PullRequestRevisionFile> => {
      const signal = lifetime.current;
      if (!signal || signal.aborted) return { status: "inactive" };
      const file = loadedFiles.find(
        (entry) => entry.type !== "deleted" && resolveFileDiffPath(entry) === path,
      );
      if (!file) return { status: "unavailable" };
      try {
        const { newFile } = await loadDiffFiles(file);
        const text = newFile.contents;
        if (text.length > maxBytes) return { status: "too-large" };
        const bytes = new TextEncoder().encode(text);
        if (bytes.length > maxBytes) return { status: "too-large" };
        const revision =
          props.commitOid ?? ((await matchesBlob(bytes, file.newObjectId)) ? props.headOid : null);
        return signal.aborted ? { status: "inactive" } : { status: "ok", revision, text };
      } catch {
        return { status: signal.aborted ? "inactive" : "failed" };
      }
    },
  );
  const revealLocation = useStableCallback<
    Parameters<PullRequestCodeViewProps["revealLocation"]>,
    Promise<PullRequestCodeRevealResult>
  >((path, position, options) => {
    if (!lifetime.current || lifetime.current.aborted) return Promise.resolve({ status: "stale" });
    latestReveal.current?.abort();
    const request = new AbortController();
    latestReveal.current = request;
    return onRevealLocation(path, position, request.signal, options);
  });
  const queryProjectCode = useStableCallback<
    Parameters<PullRequestRead>,
    ReturnType<PullRequestRead>
  >(async (input, signal) => {
    const active = lifetime.current;
    if (!active || active.aborted || signal.aborted) return { ok: false, code: "cancelled" };
    if (!canQuery) return { ok: false, code: "forbidden" };
    const parsed = decodeQuery(input);
    if (parsed._tag === "None") return { ok: false, code: "invalid-input" };
    const query = parsed.value;
    const target = {
      environmentId: props.environmentId,
      input: {
        projectId: reference.projectId,
        ...(scope && linked ? { threadId: linked.threadId } : {}),
        query,
      },
    };
    if (query.operation === "freshness" && !config?.environment.capabilities.projectCodeFreshness)
      return { ok: false, code: "incompatible" };
    if (query.operation === "affected" && !config?.environment.capabilities.projectCodeAffected)
      return { ok: false, code: "incompatible" };
    const atom = projectCode.query(target);
    const result = await Effect.runPromiseExit(
      AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true }).pipe(
        Effect.timeout("20 seconds"),
      ),
      { signal: AbortSignal.any([active, signal]) },
    );
    if (active.aborted || signal.aborted) return { ok: false, code: "cancelled" };
    if (!registry.get(projectCode.query.permissionAtom(props.environmentId)))
      return { ok: false, code: "forbidden" };
    return Exit.isSuccess(result)
      ? { ok: true, value: result.value }
      : { ok: false, code: "unavailable" };
  });
  const view = {
    ...props,
    readRevisionFile,
    revealLocation,
    queryProjectCode: canQuery ? queryProjectCode : undefined,
  };
  if (scope === null) return <layout.Component {...view} />;
  return (
    <HostFeatureClientProvider key={JSON.stringify(scope)} snapshot={scope}>
      <LinkedReviewLayout {...view} layout={layout} scope={scope} />
    </HostFeatureClientProvider>
  );
}

function LinkedReviewLayout({
  layout,
  scope,
  ...props
}: PullRequestCodeViewProps & {
  readonly layout: RegisteredPullRequestCodeView;
  readonly scope: PullRequestFeatureContext["scope"];
}) {
  const client = useFeatureClient();
  const config = useAtomValue(
    serverEnvironment.configValueAtom(EnvironmentId.make(scope.environmentId)),
  );
  const operations: PullRequestFeatureContext["operations"] = (
    config?.featurePlugins ?? []
  ).flatMap(({ pluginId, releaseId, hostApiVersion, operations }) => {
    const identity = { pluginId, releaseId, hostApiVersion };
    return operations
      .filter(
        (entry) => entry.access === "read" && client.availability(identity, entry, scope).available,
      )
      .map((entry) => ({
        ...identity,
        ...entry,
        read: (input: unknown, signal: AbortSignal) =>
          client.invoke(
            identity,
            { ...entry, input: Schema.Unknown, output: Schema.Unknown, error: Schema.Never },
            input,
            { scope, signal, deadlineMs: 20_000 },
          ),
      }));
  });
  return <layout.Component {...props} featureContext={{ scope, operations }} />;
}
