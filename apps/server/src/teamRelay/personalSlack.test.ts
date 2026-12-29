import { assert, it } from "@effect/vitest";
import { BotId } from "@t3tools/contracts/baseSchemas";
import type { TeamRelayStatus } from "@t3tools/contracts/teamRelay";
import { SignedHttpError } from "@t3tools/extension-api";
import type { SignedHttpClient } from "@t3tools/extension-api/server";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { makePersonalSlack } from "./personalSlack.ts";

const boundStatus = {
  state: "connected",
  url: "wss://relay.example.com",
  pubkey: "a".repeat(64),
  identity: {
    personId: "person-1",
    email: "braden@trulyfreehome.com",
    displayName: "Braden",
    orgRole: "admin",
  },
  truSphereBinding: {
    state: "bound",
    url: "https://trusphere.trulyfreehome.com",
  },
} as unknown as TeamRelayStatus;

it.effect(
  "manages status, connect validation, disconnect, and owned personal bot routine switches",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-12-28T22:00:00.000Z";
      const personalBot = BotId.make("bot-personal-1");
      const teamBot = BotId.make("bot-team-1");
      yield* sql`
      INSERT INTO bot (
        bot_id, name, kind, owner, instructions, rules_rev, model_selection_json,
        runtime_mode, project_id, workspace_strategy_json, tool_policy_json, wake_json,
        enabled, created_at, updated_at
      ) VALUES
        (${personalBot}, 'Inbox Triage', 'personal', 'owner', '', 1, '{}', 'approval-required', 'proj-1', '{"type":"root"}', '{"mcpServers":[],"allow":["*"],"deny":[]}', '{}', 1, ${now}, ${now}),
        (${teamBot}, 'Team Helper', 'team', 'owner', '', 1, '{}', 'approval-required', 'proj-1', '{"type":"root"}', '{"mcpServers":[],"allow":["*"],"deny":[]}', '{}', 1, ${now}, ${now})
    `;

      const requests: Array<{
        readonly method: string;
        readonly path: string;
        readonly json?: unknown;
      }> = [];
      let nextAuthorizeUrl =
        "https://api-trusphere.trulyfreehome.com/api/v1/connectors/slack/oauth/begin?ticket=abc1234567890123456789";

      const fakeClient = {
        baseUrl: Effect.succeedSome("https://trusphere.trulyfreehome.com"),
        json: (req: {
          readonly method: string;
          readonly path: string;
          readonly json?: unknown;
        }) => {
          requests.push(req);
          if (req.method === "GET") {
            return Effect.succeed({
              success: true,
              data: {
                connected: true,
                slackTeamId: "T01TEAM",
                slackUserId: "U01USER",
                scopes: ["im:read", "im:history", "search:read", "chat:write"],
                routineBotIds: [personalBot],
              },
            });
          }
          if (req.path.endsWith("/oauth")) {
            return Effect.succeed({ success: true, data: { authorizeUrl: nextAuthorizeUrl } });
          }
          if (req.method === "DELETE") {
            return Effect.succeed({
              success: true,
              data: {
                view: { connected: false, slackTeamId: null, slackUserId: null, scopes: [] },
              },
            });
          }
          if (req.path.endsWith("/routines")) {
            return Effect.succeed({
              success: true,
              data: { routineBotIds: [personalBot] },
            });
          }
          return Effect.fail(
            new SignedHttpError({ reason: "refused", message: "bad", status: 404 }),
          );
        },
      } as unknown as SignedHttpClient;

      const personalSlack = makePersonalSlack(Effect.succeed(boundStatus), fakeClient, sql);

      const status = yield* personalSlack({ action: "status" });
      assert.isTrue("connected" in status && status.connected);

      const connect = yield* personalSlack({ action: "connect" });
      assert.isTrue("authorizeUrl" in connect && connect.authorizeUrl === nextAuthorizeUrl);

      // Rejects untrusted OAuth authorize origin.
      nextAuthorizeUrl =
        "https://evil.example/api/v1/connectors/slack/oauth/begin?ticket=abc1234567890123456789";
      const badOrigin = yield* Effect.exit(personalSlack({ action: "connect" }));
      assert.isTrue(Exit.isFailure(badOrigin));

      // Allows personal bot routine toggle and forwards { botId, on }.
      const toggled = yield* personalSlack({
        action: "setRoutineAccess",
        botId: personalBot,
        enabled: true,
      });
      assert.isTrue("routineBotIds" in toggled && toggled.routineBotIds.includes(personalBot));
      assert.deepStrictEqual(requests.at(-1)?.json, { botId: personalBot, on: true });

      // Refuses team bot routine toggle before calling TruSphere.
      const countBeforeTeam = requests.length;
      const teamExit = yield* Effect.exit(
        personalSlack({ action: "setRoutineAccess", botId: teamBot, enabled: true }),
      );
      assert.isTrue(Exit.isFailure(teamExit));
      assert.strictEqual(requests.length, countBeforeTeam);

      // Disconnect clears routineBotIds.
      const disconnected = yield* personalSlack({ action: "disconnect" });
      assert.isTrue("connected" in disconnected && !disconnected.connected);
      assert.deepStrictEqual(
        "routineBotIds" in disconnected ? disconnected.routineBotIds : undefined,
        [],
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
