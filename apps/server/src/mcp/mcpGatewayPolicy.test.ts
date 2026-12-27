import { assert, it } from "@effect/vitest";
import { ThreadId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { runMigrations } from "../persistence/Migrations.ts";
import { makeMcpProfileLookup, projectsForMcpRequest } from "./mcpProfilePolicy.ts";
import { McpServerName } from "@t3tools/contracts/agentTools";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";

import { gatewayCandidate, gatewayStillAllows } from "./mcpGatewayPolicy.ts";
import { listAgentTools, resolveAgentTools } from "./resolveAgentTools.ts";

const settingsWith = (url: string, authorization: string) => ({
  ...DEFAULT_SERVER_SETTINGS,
  mcpServers: {
    [McpServerName.make("notes")]: {
      enabled: true,
      transport: {
        type: "http" as const,
        url,
        headers: [{ name: "Authorization", value: authorization, sensitive: true }],
      },
    },
  },
});

const routed = {
  name: McpServerName.make("notes"),
  transport: {
    type: "http" as const,
    url: "https://notes.example/mcp",
    headers: [{ name: "Authorization", value: "Bearer abc123", sensitive: true }],
  },
};

it.effect(
  "intersects ancestor grants on each call and denies invalid or cross-profile lineage",
  () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const lookup = yield* makeMcpProfileLookup;
      const config = {
        ...settingsWith(routed.transport.url, "Bearer abc123"),
        mcpProfileScopes: { notes: ["idbot"] },
      };
      yield* sql`INSERT INTO projection_projects (project_id,title,workspace_root,scripts_json,created_at,updated_at)
      VALUES ('p','Bot','/bot','[]','2026-02-01','2026-02-01'),('q','Personal','/personal','[]','2026-02-01','2026-02-01')`;
      yield* sql`INSERT INTO workspace_profiles (id, name, position, settings_json) VALUES ('idbot', 'IdBot', 1, '{}')`;
      yield* sql`UPDATE profile_projects SET profile_id = 'idbot' WHERE project_id = 'p'`;
      const child = (parentThreadId: string) =>
        JSON.stringify({ lineage: { relationshipToParent: "subagent", parentThreadId } });
      yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('root','p','Bot','codex','default','default','2026-02-01','2026-02-01','{}'),
             ('child','p','Child','codex','default','default','2026-02-01','2026-02-01',${child("root")}),
             ('leaf','p','Leaf','codex','default','default','2026-02-01','2026-02-01',${child("child")}),
             ('other','q','Other','codex','default','default','2026-02-01','2026-02-01','{}')`;
      const leaf = ThreadId.make("leaf");
      assert.deepEqual([...(yield* projectsForMcpRequest(sql, leaf))], ["p"]);
      assert.deepEqual([...(yield* projectsForMcpRequest(sql, undefined))], ["q"]);
      assert.equal((yield* projectsForMcpRequest(sql, ThreadId.make("missing"))).size, 0);
      const thread = {
        projectId: ProjectId.make("p"),
        toolOverrides: { mcpServers: { notes: true } },
      };
      assert.isTrue(gatewayStillAllows(config, thread, routed, yield* lookup(config, leaf)));
      const revoked = JSON.stringify({
        toolOverrides: { mcpServers: { notes: false }, skills: { shell: false } },
      });
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json=${revoked} WHERE thread_id='root'`;
      const restricted = yield* lookup(config, leaf);
      assert.isFalse(gatewayStillAllows(config, thread, routed, restricted));
      assert.deepEqual(
        resolveAgentTools(config, thread.projectId, thread.toolOverrides, restricted)
          .disabledSkills,
        ["shell"],
      );
      for (const id of ["other", "missing", "leaf"]) {
        yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json=${child(id)} WHERE thread_id='child'`;
        assert.isNull(yield* lookup(config, leaf));
      }
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it("uses the same allowlist for discovery, sign-in, session startup and each routed call", () => {
  const thread = { projectId: null, toolOverrides: { mcpServers: { notes: true } } };
  const configured = settingsWith(routed.transport.url, "Bearer abc123");
  const settings = { ...configured, mcpProfileScopes: { notes: ["idbot", "vylo"] } };
  for (const profileId of ["idbot", "vylo", "personal", undefined]) {
    const allowed = profileId === "idbot" || profileId === "vylo";
    const list = listAgentTools({
      settings,
      profileId,
      projectId: null,
      overrides: thread.toolOverrides,
      providers: [],
    });
    assert.equal(list.mcpServers.length, Number(allowed));
    assert.equal(
      resolveAgentTools(settings, null, thread.toolOverrides, profileId).servers.length,
      Number(allowed),
    );
    assert.equal(gatewayCandidate(settings, thread, "notes", profileId) !== undefined, allowed);
    assert.equal(gatewayStillAllows(settings, thread, routed, profileId), allowed);
  }
  const revoked = { ...configured, mcpProfileScopes: { notes: ["vylo"] } };
  assert.isFalse(gatewayStillAllows(revoked, thread, routed, "idbot"));
  assert.isTrue(gatewayStillAllows(revoked, thread, routed, "vylo"));
  assert.isFalse(
    gatewayStillAllows({ ...configured, mcpProfileScopes: {} }, thread, routed, "idbot"),
  );
  assert.isFalse(
    gatewayStillAllows(
      { ...configured, mcpProfileScopes: { notes: "disabled" } },
      thread,
      routed,
      "idbot",
    ),
  );
  assert.isTrue(
    gatewayStillAllows(
      { ...configured, mcpProfileScopes: { notes: "global" } },
      thread,
      routed,
      "idbot",
    ),
  );
});

it.effect("denies an unknown thread once scopes exist, and any thread it cannot read", () =>
  Effect.gen(function* () {
    const lookup = yield* makeMcpProfileLookup;
    const settings = settingsWith(routed.transport.url, "Bearer abc123");
    const thread = ThreadId.make("unknown");
    // No tables yet, so the read fails.
    assert.isNull(yield* lookup(settings, thread));
    yield* runMigrations();
    assert.isUndefined(yield* lookup(settings, thread));
    assert.isNull(yield* lookup({ ...settings, mcpProfileScopes: { notes: "global" } }, thread));
    assert.isNull(yield* lookup({ ...settings, skillProfileScopes: { shell: "global" } }, thread));
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it("turns a scoped skill off outside its profiles, whatever the thread asks for", () => {
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    skillProfileScopes: { deploy: ["infra"], notes: "global", old: "disabled" } as const,
  };
  const wanted = { skills: { deploy: true, old: true } };
  const disabled = (access: string | null | undefined) =>
    resolveAgentTools(settings, null, wanted, access).disabledSkills.toSorted();
  assert.deepEqual(disabled("infra"), ["old"]);
  assert.deepEqual(disabled("personal"), ["deploy", "old"]);
  assert.deepEqual(disabled(undefined), ["deploy", "old"]);
  assert.deepEqual(disabled(null), ["deploy", "notes", "old"]);
});

it("allows a route whose config is the configured one with its references expanded", () => {
  const thread = { projectId: null };
  // Sessions route the expanded config; settings keep the references.
  assert.isTrue(
    gatewayStillAllows(settingsWith("${NOTES_URL}", "Bearer ${TOKEN}"), thread, routed),
  );
  assert.isTrue(
    gatewayStillAllows(settingsWith("https://notes.example/mcp", "Bearer abc123"), thread, routed),
  );
  // A changed literal ends the route, as before.
  assert.isFalse(
    gatewayStillAllows(settingsWith("https://notes.example/mcp", "Bearer other"), thread, routed),
  );
  assert.isFalse(
    gatewayStillAllows(settingsWith("${NOTES_URL}", "Token ${TOKEN}"), thread, routed),
  );
});
