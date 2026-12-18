import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  resolveThreadActivityTimestamp,
  toSortableTimestamp,
} from "@t3tools/client-runtime/state/thread-sort";
import * as Schema from "effect/Schema";
import { type M, mSource, msg } from "gt-react-native";

import type { SavedRemoteConnection } from "../../lib/connection";
import { scopedProjectKey } from "../../lib/scopedEntities";

export interface ShareDpopKeyJwk {
  readonly kty: string;
  readonly crv: string;
  readonly x: string;
  readonly y: string;
  readonly d: string;
}

export interface ShareTargetsPayload {
  readonly version: 1;
  readonly defaultEnvironmentId: string | null;
  readonly environments: ReadonlyArray<{
    readonly environmentId: string;
    readonly label: string;
  }>;
  readonly projects: ReadonlyArray<{
    readonly environmentId: string;
    readonly projectId: string;
    readonly title: string;
  }>;
  readonly threads: ReadonlyArray<{
    readonly environmentId: string;
    readonly projectId: string;
    readonly threadId: string;
    readonly title: string;
    readonly projectTitle: string | null;
    readonly updatedAt: string | null;
  }>;
}

export interface ShareCredentialsPayload {
  readonly version: 1;
  readonly credentials: ReadonlyArray<{
    readonly environmentId: string;
    readonly httpOrigin: string;
    readonly authMethod: "bearer" | "dpop";
    readonly token: string;
    readonly dpopKey?: ShareDpopKeyJwk;
  }>;
}

const ShareHandoffFileSchema = Schema.Struct({
  name: Schema.String,
  mimeType: Schema.String,
  relativePath: Schema.String,
  sizeBytes: Schema.Number,
  isImage: Schema.Boolean,
});

const ShareHandoffPayloadSchema = Schema.Struct({
  version: Schema.Literal(1),
  createdAt: Schema.String,
  promptText: Schema.String,
  sharedUrl: Schema.optional(Schema.NullOr(Schema.String)),
  sharedText: Schema.optional(Schema.NullOr(Schema.String)),
  environmentId: Schema.optional(Schema.NullOr(Schema.String)),
  projectId: Schema.optional(Schema.NullOr(Schema.String)),
  threadId: Schema.optional(Schema.NullOr(Schema.String)),
  files: Schema.Array(ShareHandoffFileSchema),
});

export type ShareHandoffPayload = typeof ShareHandoffPayloadSchema.Type;

const decodeShareHandoffPayload = Schema.decodeUnknownSync(
  Schema.fromJsonString(ShareHandoffPayloadSchema),
);

const MAX_SHARED_THREADS = 12;

export function buildShareTargetsPayload(
  input: {
    readonly threads: ReadonlyArray<EnvironmentThreadShell>;
    readonly projects: ReadonlyArray<EnvironmentProject>;
    readonly savedConnectionsById: Readonly<Record<string, SavedRemoteConnection>>;
    readonly connectedEnvironmentIds?: ReadonlySet<string>;
    readonly defaultEnvironmentId?: string | null;
  },
  m: M = mSource,
): ShareTargetsPayload {
  const isConnected = (environmentId: string) =>
    input.connectedEnvironmentIds?.has(environmentId) ?? false;

  const environments = Object.values(input.savedConnectionsById)
    .map((connection) => ({
      environmentId: String(connection.environmentId),
      label: connection.environmentLabel,
    }))
    .sort((left, right) => {
      const connectedDiff =
        Number(isConnected(right.environmentId)) - Number(isConnected(left.environmentId));
      if (connectedDiff !== 0) return connectedDiff;
      return left.label.localeCompare(right.label);
    });

  const projectTitleByKey = new Map<string, string>();
  const isSyntheticNoProject = (title: string) => title.trim().toLowerCase() === "no project";
  const projects = input.projects
    .map((project) => {
      const envId = String(project.environmentId);
      const projId = String(project.id);
      projectTitleByKey.set(scopedProjectKey(project.environmentId, project.id), project.title);
      return {
        environmentId: envId,
        projectId: projId,
        title: project.title,
      };
    })
    .sort((left, right) => {
      const connectedDiff =
        Number(isConnected(right.environmentId)) - Number(isConnected(left.environmentId));
      if (connectedDiff !== 0) return connectedDiff;
      const syntheticDiff =
        Number(isSyntheticNoProject(left.title)) - Number(isSyntheticNoProject(right.title));
      if (syntheticDiff !== 0) return syntheticDiff;
      return left.title.localeCompare(right.title);
    });

  const untitledThreadLabel = m(msg("Untitled thread"));
  const threads = input.threads
    .filter(
      (thread) =>
        thread.deletedAt === null && thread.archivedAt === null && thread.sidebarHidden !== true,
    )
    .map((thread) => {
      const activityIso = resolveThreadActivityTimestamp(thread) ?? thread.updatedAt;
      return {
        environmentId: String(thread.environmentId),
        projectId: String(thread.projectId),
        threadId: String(thread.id),
        title: thread.title.trim() || untitledThreadLabel,
        projectTitle:
          projectTitleByKey.get(scopedProjectKey(thread.environmentId, thread.projectId)) ?? null,
        updatedAt: activityIso,
        sortMs: toSortableTimestamp(activityIso) ?? 0,
      };
    })
    .sort((left, right) => {
      const connectedDiff =
        Number(isConnected(right.environmentId)) - Number(isConnected(left.environmentId));
      if (connectedDiff !== 0) return connectedDiff;
      return right.sortMs - left.sortMs || left.threadId.localeCompare(right.threadId);
    })
    .slice(0, MAX_SHARED_THREADS)
    .map(({ sortMs: _sortMs, ...rest }) => rest);

  return {
    version: 1,
    defaultEnvironmentId: input.defaultEnvironmentId ?? environments[0]?.environmentId ?? null,
    environments,
    projects,
    threads,
  };
}

export function buildShareCredentialsPayload(input: {
  readonly savedConnectionsById: Readonly<Record<string, SavedRemoteConnection>>;
  readonly dpopPrivateJwk: ShareDpopKeyJwk | null;
}): ShareCredentialsPayload {
  const credentials: Array<ShareCredentialsPayload["credentials"][number]> = [];
  for (const connection of Object.values(input.savedConnectionsById)) {
    const httpOrigin = connection.httpBaseUrl.trim();
    if (httpOrigin.length === 0) continue;

    const usesDpop = connection.authenticationMethod === "dpop" || connection.relayManaged === true;
    if (usesDpop) {
      const token = connection.dpopAccessToken?.trim();
      if (token && input.dpopPrivateJwk) {
        credentials.push({
          environmentId: String(connection.environmentId),
          httpOrigin,
          authMethod: "dpop",
          token,
          dpopKey: input.dpopPrivateJwk,
        });
      }
      continue;
    }

    const bearer = connection.bearerToken?.trim();
    if (bearer) {
      credentials.push({
        environmentId: String(connection.environmentId),
        httpOrigin,
        authMethod: "bearer",
        token: bearer,
      });
    }
  }
  credentials.sort((left, right) => left.environmentId.localeCompare(right.environmentId));
  return {
    version: 1,
    credentials,
  };
}

export function parseShareHandoffPayload(raw: string): ShareHandoffPayload | null {
  try {
    return decodeShareHandoffPayload(raw);
  } catch {
    return null;
  }
}

export function composeHandoffDraftText(handoff: ShareHandoffPayload): string {
  const parts: string[] = [];
  const url = handoff.sharedUrl?.trim();
  if (url) parts.push(url);
  const sharedText = handoff.sharedText?.trim();
  if (sharedText && sharedText !== url) parts.push(sharedText);
  const prompt = handoff.promptText.trim();
  if (prompt) parts.push(prompt);
  return parts.join("\n\n");
}
