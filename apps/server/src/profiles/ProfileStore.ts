import {
  defaultProfileSettings,
  ProfileArchivePage,
  profileArchivePageSize,
  ProfileArchiveRequest,
  ProfileMutation,
  ProfileSettings,
  WorkspaceProfile,
} from "@t3tools/contracts/profiles";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

class ProfileStoreError extends Schema.TaggedError<ProfileStoreError>()("ProfileStoreError", {
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return this.reason;
  }
}

type Profiles = ReadonlyArray<WorkspaceProfile>;

export class ProfileStore extends Context.Service<
  ProfileStore,
  {
    readonly list: () => Effect.Effect<Profiles, ProfileStoreError>;
    readonly readArchive: (
      input: ProfileArchiveRequest,
    ) => Effect.Effect<ProfileArchivePage, ProfileStoreError>;
    readonly mutate: (input: ProfileMutation) => Effect.Effect<Profiles, ProfileStoreError>;
  }
>()("t3/profiles/ProfileStore") {}

const isProfileStoreError = Schema.is(ProfileStoreError);
const decodeProfiles = Schema.decodeUnknownEffect(Schema.Array(WorkspaceProfile));
const decodeMutation = Schema.decodeUnknownEffect(ProfileMutation);
const decodeArchiveRequest = Schema.decodeEffect(ProfileArchiveRequest);
const decodeArchivePage = Schema.decodeUnknownEffect(ProfileArchivePage);
const encodeSettings = Schema.encodeEffect(Schema.fromJsonString(ProfileSettings));
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const list = Effect.fn("ProfileStore.list")(
    function* () {
      const rows = yield* sql<{
        readonly archived: number;
        readonly settings: string;
        readonly projectIds: string;
      }>`
      SELECT id, name, description, icon, color, archived, created_at AS createdAt,
        updated_at AS updatedAt, settings_json AS settings,
        (SELECT json_group_array(project_id ORDER BY project_id) FROM profile_projects
          WHERE profile_id = p.id) AS projectIds
      FROM workspace_profiles p ORDER BY position, id
    `;
      const profiles = yield* Effect.forEach(rows, (row) =>
        Effect.gen(function* () {
          return {
            ...row,
            archived: row.archived === 1,
            settings:
              row.settings === "{}" ? defaultProfileSettings : yield* decodeJson(row.settings),
            projectIds: yield* decodeJson(row.projectIds),
          };
        }),
      );
      return yield* decodeProfiles(profiles);
    },
    Effect.mapError((cause) => new ProfileStoreError({ reason: "Cannot load profiles.", cause })),
  );

  const mutate = Effect.fn("ProfileStore.mutate")(
    function* (request: ProfileMutation) {
      const input = yield* decodeMutation(request);
      const now = DateTime.formatIso(yield* DateTime.now);
      const profiles = yield* list();
      if (input.action === "reorder") {
        const positions = new Map(input.ids.map((id, index) => [id, index]));
        if (
          positions.size !== profiles.length ||
          input.ids.length !== profiles.length ||
          profiles.some((p) => !positions.has(p.id))
        ) {
          return yield* new ProfileStoreError({ reason: "Expected each profile exactly once." });
        }
        for (const [id, position] of positions) {
          yield* sql`UPDATE workspace_profiles SET position = ${position}, updated_at = ${now} WHERE id = ${id}`;
        }
      } else if (input.action === "create") {
        yield* sql`
        INSERT INTO workspace_profiles (id, name, position, settings_json, created_at, updated_at)
        SELECT lower(hex(randomblob(16))), ${input.name.trim()}, max(position)+1,
          ${yield* encodeSettings(defaultProfileSettings)}, ${now}, ${now} FROM workspace_profiles
      `;
      } else {
        const profile = profiles.find((item) => item.id === input.id);
        if (!profile) return yield* new ProfileStoreError({ reason: "Unknown profile." });
        const id = profile.id;
        switch (input.action) {
          case "update":
            yield* sql`UPDATE workspace_profiles SET name = ${input.name.trim()},
            description = ${input.description}, icon = ${input.icon}, color = ${input.color},
            settings_json = ${yield* encodeSettings(input.settings)}, updated_at = ${now} WHERE id = ${id}`;
            break;
          case "duplicate":
            yield* sql`
            INSERT INTO workspace_profiles (id, name, position, description, icon, color,
              settings_json, created_at, updated_at)
            SELECT lower(hex(randomblob(16))), ${profile.name.slice(0, 55) + " copy"},
              max(position)+1, ${profile.description}, ${profile.icon}, ${profile.color},
              ${yield* encodeSettings(profile.settings)}, ${now}, ${now} FROM workspace_profiles
          `;
            break;
          case "archive":
            if (id === "default" && input.archived) {
              return yield* new ProfileStoreError({ reason: "Default cannot be archived." });
            }
            yield* sql`UPDATE workspace_profiles SET archived = ${Number(input.archived)},
            updated_at = ${now} WHERE id = ${id}`;
            break;
          case "delete":
            if (id === "default" || profile.projectIds.length > 0) {
              return yield* new ProfileStoreError({
                reason: "Only empty non-default profiles can be deleted.",
              });
            }
            yield* sql`DELETE FROM workspace_profiles WHERE id = ${id}`;
            break;
          case "bindProject": {
            // Even an idle scheduled task could inherit new permissions on its next run.
            const moved = yield* sql`
            UPDATE profile_projects SET profile_id = ${id}
            WHERE project_id = ${input.projectId}
              AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_threads WHERE project_id = ${input.projectId})
              AND NOT EXISTS (SELECT 1 FROM scheduled_tasks WHERE project_id = ${input.projectId})
              AND EXISTS (SELECT 1 FROM projection_projects WHERE project_id = ${input.projectId} AND deleted_at IS NULL)
            RETURNING project_id
          `;
            if (profile.archived || moved.length !== 1) {
              return yield* new ProfileStoreError({
                reason: "Choose an active profile and an empty project.",
              });
            }
            yield* sql`UPDATE workspace_profiles SET updated_at = ${now} WHERE id = ${id}`;
            break;
          }
        }
      }
      return yield* list();
    },
    sql.withTransaction,
    Effect.mapError((cause) =>
      isProfileStoreError(cause)
        ? cause
        : new ProfileStoreError({ reason: "Cannot save profile.", cause }),
    ),
  );

  const readArchive = Effect.fn("ProfileStore.readArchive")(
    function* (input: ProfileArchiveRequest) {
      const request = yield* decodeArchiveRequest(input);
      // Hermes session IDs are local to a profile. The same source hash can exist in several imports.
      const filter =
        request.view === "messages"
          ? sql`a.kind IN ('user','assistant','summary')
          AND a.source_id >= ${request.sessionId + "/"} AND a.source_id < ${request.sessionId + "0"}
          AND EXISTS (SELECT 1 FROM hermes_archive s WHERE s.profile_id=a.profile_id AND s.kind='session' AND s.source_id=${request.sessionId})`
          : request.view === "tools"
            ? sql`a.kind IN ('skill','mcp')`
            : sql`a.kind='session'`;
      const order =
        request.view === "messages"
          ? sql`a.recorded_at, CAST(substr(a.source_id,66) AS INTEGER), a.source_id`
          : request.view === "tools"
            ? sql`a.kind, a.body COLLATE NOCASE, a.source_id`
            : sql`a.recorded_at DESC, a.source_id`;
      const rows = yield* sql`
      SELECT a.kind, a.source_id AS id, a.body AS text, a.recorded_at AS recordedAt
      FROM hermes_archive a JOIN workspace_profiles p ON p.id=a.profile_id
      WHERE a.profile_id=${request.profileId} AND p.archived=0 AND ${filter}
      ORDER BY ${order} LIMIT ${profileArchivePageSize + 1} OFFSET ${request.offset}
    `;
      return yield* decodeArchivePage({
        entries: rows.slice(0, profileArchivePageSize),
        more: rows.length > profileArchivePageSize,
      });
    },
    Effect.mapError(
      (cause) => new ProfileStoreError({ reason: "Cannot read the Hermes archive.", cause }),
    ),
  );

  return ProfileStore.of({ list, mutate, readArchive });
});

export const layer = Layer.effect(ProfileStore, make);
