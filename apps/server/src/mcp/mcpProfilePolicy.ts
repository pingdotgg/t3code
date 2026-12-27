import { ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { ThreadToolOverrides } from "@t3tools/contracts/agentTools";
import { applyThreadToolOverrides } from "@t3tools/shared/agentTools";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Schema from "effect/Schema";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

export type McpProfileAccess =
  | string
  | null
  | {
      readonly profileId: string;
      readonly servers: ReadonlySet<string>;
      readonly disabledSkills: ReadonlyArray<string>;
    };

export function profileAllowsServer(
  settings: ServerSettings,
  name: string,
  access: McpProfileAccess | undefined,
) {
  if (access === null || (typeof access === "object" && !access.servers.has(name))) return false;
  const profileId = typeof access === "object" ? access.profileId : access;
  const scopes = settings.mcpProfileScopes;
  if (scopes === undefined) return true;
  if (!Object.hasOwn(scopes, name)) return false;
  const scope = scopes[name];
  if (scope === "global") return true;
  return Array.isArray(scope) && profileId !== undefined && scope.includes(profileId);
}

export function profileDisabledSkills(
  settings: ServerSettings,
  access: McpProfileAccess | undefined,
) {
  const profileId = access && typeof access === "object" ? access.profileId : access;
  const inherited = access && typeof access === "object" ? access.disabledSkills : [];
  return [
    ...inherited,
    ...Object.entries(settings.skillProfileScopes ?? {}).flatMap(([name, scope]) =>
      profileId !== null &&
      (scope === "global" ||
        (typeof scope !== "string" && profileId !== undefined && scope.includes(profileId)))
        ? []
        : [name],
    ),
  ];
}

const decodeOverrides = Schema.decodeUnknownOption(Schema.fromJsonString(ThreadToolOverrides));

export const projectsForMcpRequest = Effect.fn("McpProfilePolicy.projects")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId | undefined,
) {
  const rows = yield* sql<{ project_id: string }>`
    SELECT project_id FROM profile_projects
    WHERE profile_id = CASE WHEN ${threadId ?? null} IS NULL THEN 'default'
      ELSE (SELECT profile_id FROM workspace_profile_threads WHERE thread_id = ${threadId ?? null}) END
  `.pipe(Effect.orElseSucceed(() => []));
  return new Set(rows.map(({ project_id }) => ProjectId.make(project_id)));
});

// Resolve from the server's projection on each request, never a client-supplied profile.
export const makeMcpProfileLookup = Effect.gen(function* () {
  const client = yield* Effect.serviceOption(SqlClient.SqlClient);
  return Effect.fn("McpProfilePolicy.lookup")(function* (
    settings: ServerSettings,
    threadId: ThreadId | undefined,
  ): Effect.fn.Return<McpProfileAccess | undefined> {
    if (threadId === undefined) return undefined;
    const unscoped =
      settings.mcpProfileScopes === undefined && settings.skillProfileScopes === undefined;
    if (Option.isNone(client)) return unscoped ? undefined : null;
    // One snapshot for every ancestor. Missing parents, cycles and excessive nesting deny access.
    const read = yield* client.value<{
      depth: number;
      profile_id: string;
      project_id: string;
      parent_id: string | null;
      overrides: string | null;
    }>`
      WITH RECURSIVE lineage(id, depth) AS (
        SELECT ${threadId}, 0 UNION ALL
        SELECT json_extract(t.payload_json, '$.lineage.parentThreadId'), l.depth + 1
        FROM lineage l JOIN orchestration_v2_projection_threads t ON t.thread_id = l.id
        WHERE l.depth < 32 AND json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
      )
      SELECT l.depth, p.profile_id, t.project_id,
        CASE WHEN json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
          THEN coalesce(json_extract(t.payload_json, '$.lineage.parentThreadId'), '') END AS parent_id,
        json_extract(t.payload_json, '$.toolOverrides') AS overrides
      FROM lineage l JOIN orchestration_v2_projection_threads t ON t.thread_id = l.id
      JOIN profile_projects p ON p.project_id = t.project_id
      WHERE t.deleted_at IS NULL ORDER BY l.depth
    `.pipe(Effect.option);
    if (Option.isNone(read)) return null;
    const rows = read.value;
    const thread = rows[0];
    // Without any scopes a thread that has no profile keeps its pre-profile access.
    if (!thread && unscoped) return undefined;
    if (!thread || rows.at(-1)?.parent_id !== null || rows.at(-1)?.depth !== rows.length - 1)
      return null;
    if (rows.length === 1) return thread.profile_id;
    const project = resolveProjectSettings(settings, ProjectId.make(thread.project_id)).settings;
    const servers = new Set(Object.keys(project.mcpServers));
    const skills = new Set<string>();
    for (const ancestor of rows.slice(1)) {
      if (ancestor.project_id !== thread.project_id || ancestor.profile_id !== thread.profile_id)
        return null;
      const overrides =
        ancestor.overrides === null ? Option.some(undefined) : decodeOverrides(ancestor.overrides);
      if (Option.isNone(overrides)) return null;
      const effective = applyThreadToolOverrides(project, overrides.value);
      for (const name of servers) if (!effective.mcpServers[name]?.enabled) servers.delete(name);
      for (const name of effective.disabledSkills) skills.add(name);
    }
    return { profileId: thread.profile_id, servers, disabledSkills: [...skills] };
  });
});
