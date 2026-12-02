import { assert, it } from "@effect/vitest";
import { KinOrgId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../../persistence/Sqlite.ts";
import * as KinPersistence from "../persistence/KinPersistence.ts";
import { listScheduleStates } from "./kinSchedules.ts";

const layer = KinPersistence.layer.pipe(Layer.provideMerge(Sqlite.layerMemory));
const orgId = KinOrgId.make("company");
const stamp = "2026-11-16T00:00:00.000Z";
const next = "2026-11-17T09:00:00.000Z";

it.effect("reads the schedule switch and only an eligible native next slot", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO kin_orgs VALUES (${orgId}, 'Invented Company', ${stamp})`;
    yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at, access)
      VALUES ('owner', ${orgId}, 'owner', 'Owner', ${stamp}, 'owner'),
        ('setter', ${orgId}, 'setter', 'Setter', ${stamp}, 'co_owner')`;
    yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, last_seq, created_at)
      VALUES ('chat', ${orgId}, 'team_group', 0, ${stamp})`;
    for (const [id, retiredAt] of [
      ["lead", null],
      ["retired", stamp],
    ] as const) {
      yield* sql`INSERT INTO kin_agents
          (agent_id, org_id, display_name, role, owner_person_id, created_at, retired_at)
        VALUES (${id}, ${orgId}, ${id}, 'lead', 'owner', ${stamp}, ${retiredAt})`;
      yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level_since, models_json,
          worker_projects_json, owner_chat_id, domain)
        VALUES (${id}, ${orgId}, ${id}, 0, '{}', '[]', 'chat', ${id})`;
    }
    const seed = Effect.fn("ScheduleLiveTest.seed")(function* (input: {
      id: string;
      native: number | null;
      pending: number | null;
      deleted: boolean;
      agent: string;
      audience?: "shared";
    }) {
      yield* sql`INSERT INTO kin_schedules (task_id, org_id, schedule_id, agent_id, chat_id,
          source_event, said_by, audience, content_sha256, inbox_thread_id, created_at, updated_at,
          pending_enabled, deleted_at, check_in)
        VALUES (${input.id}, ${orgId}, ${input.id}, ${input.agent}, 'chat', 'event', 'setter',
          ${input.audience ?? "owner_only"}, 'hash', 'inbox', 0, 0, ${input.pending},
          ${input.deleted ? 1 : null}, 1)`;
      if (input.native === null) return;
      yield* sql`INSERT INTO scheduled_tasks (task_id, title, prompt, enabled, schedule_json,
          project_id, workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
          created_by, creation_source, created_at, updated_at, last_run_status, run_count, next_run_at)
        VALUES (${input.id}, ${input.id}, 'Check in', ${input.native},
          '{"type":"fixed_time","timeOfDay":"09:00"}', 'project', '{}', '{}', 'approval-required',
          'plan', 'system', 'server', ${stamp}, ${stamp}, 'never', 0, ${next})`;
    });

    const expected = new Map<string, { on: boolean; live: boolean; nextRunAt: string | null }>();
    for (const [native, pending, on, hasSlot] of [
      [0, null, false, false],
      [0, 0, false, false],
      [0, 1, true, false],
      [1, null, true, true],
      [1, 0, false, false],
      [1, 1, true, true],
    ] as const)
      for (const deleted of [false, true])
        for (const agent of ["lead", "retired"]) {
          const id = `${native}-${pending}-${deleted}-${agent}`;
          yield* seed({ id, native, pending, deleted, agent });
          expected.set(id, {
            on: !deleted && on,
            live: !deleted && agent === "lead" && on,
            nextRunAt: !deleted && agent === "lead" && hasSlot ? next : null,
          });
        }
    yield* seed({ id: "missing", native: null, pending: 1, deleted: false, agent: "lead" });
    expected.set("missing", { on: false, live: false, nextRunAt: null });
    yield* seed({
      id: "room",
      native: 1,
      pending: null,
      deleted: false,
      agent: "lead",
      audience: "shared",
    });
    expected.set("room", { on: true, live: true, nextRunAt: next });
    const actual = yield* listScheduleStates(sql, orgId);
    assert.deepEqual(
      new Map(
        actual.map(({ row, on, live, nextRunAt }) => [row.scheduleId, { on, live, nextRunAt }]),
      ),
      expected,
    );

    yield* sql`UPDATE kin_people SET access = 'member' WHERE person_id = 'setter'`;
    const [demoted] = yield* listScheduleStates(sql, orgId, "room");
    assert.include(demoted, { on: true, live: false, nextRunAt: null });
    yield* sql`UPDATE kin_people SET access = 'co_owner', removed_at = 1
      WHERE person_id = 'setter'`;
    const [removed] = yield* listScheduleStates(sql, orgId, "room");
    assert.include(removed, { on: true, live: false, nextRunAt: null });

    yield* sql`INSERT INTO kin_org_state (org_id, paused, paused_at, paused_by)
      VALUES (${orgId}, 1, 1, 'owner')`;
    const [stopped] = yield* listScheduleStates(sql, orgId, "1-null-false-lead");
    assert.include(stopped, { on: true, live: false, nextRunAt: null });
  }).pipe(Effect.provide(layer)),
);
