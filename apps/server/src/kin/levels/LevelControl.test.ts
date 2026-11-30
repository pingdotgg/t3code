import { pairSession } from "../auth/ProofKeySessions.testkit.ts";
import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  AuthSessionId,
  AuthStandardClientScopes,
  KinAgentId,
  KinLevelRpcs,
  KinOrgId,
  KinPersonId,
  RpcScopeAuthorization,
  WsRpcGroup,
  WS_METHODS,
} from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcTest from "effect/rpc/RpcTest";
import * as SqlClient from "effect/sql/SqlClient";

import * as RpcAuthorization from "../../auth/RpcAuthorization.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as Chat from "../chat/layer.ts";
import { KinChatHub } from "../chat/KinChatHub.ts";
import { KinChatService } from "../chat/KinChatService.ts";
import * as Repository from "../chat/KinChatRepository.ts";
import { KinIdentity } from "../chat/KinIdentity.ts";
import * as Kin from "../layer.ts";
import * as KeySeal from "../approvals/KeySeal.ts";
import { makeKinHandlers } from "../rpcHandlers.ts";
import { kinHostDependencies } from "../lead/layer.testkit.ts";

const session = {
  sessionId: AuthSessionId.make("owner-session"),
  subject: "browser",
  method: "browser-session-cookie" as const,
  scopes: AuthStandardClientScopes,
};
const agentId = KinAgentId.make("lead");
const memberId = KinPersonId.make("priya");
const root = Kin.layerWithSeal(KeySeal.layerTest()).pipe(
  Layer.provideMerge(kinHostDependencies),
  Layer.provideMerge(Chat.layer),
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ KIN_ENABLED: true }))),
  Layer.provideMerge(Sqlite.layerMemory),
);
const probe = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<RpcGroup.Rpcs<typeof WsRpcGroup>["_tag"], typeof WS_METHODS.serverProbe> =>
      tag !== WS_METHODS.serverProbe,
  ),
);
const rpcs = RpcGroup.make(...KinLevelRpcs, ...probe.requests.values()).middleware(
  RpcScopeAuthorization,
);

const clientFor = (
  handlers: Effect.Success<ReturnType<typeof makeKinHandlers>>,
  scopes: ReadonlyArray<(typeof AuthStandardClientScopes)[number]> = AuthStandardClientScopes,
) =>
  RpcTest.makeClient(rpcs).pipe(
    Effect.provide(
      Layer.merge(
        rpcs.toLayer({ ...handlers, "server.probe": () => Effect.succeed({}) }),
        RpcAuthorization.layer(scopes),
      ),
    ),
  );

/** An L0 lead and its owner's direct chat, which works at L2. */
const seed = Effect.gen(function* () {
  const kin = yield* Kin.KinServer;
  const services = Option.getOrThrow(kin.services);
  const identity = Context.get(services, KinIdentity);
  const chat = Context.get(services, KinChatService);
  const repo = yield* Repository.KinChatRepository;
  const sql = yield* SqlClient.SqlClient;
  yield* pairSession(session.sessionId);
  const [owner] = yield* identity.resolve(session);
  assert.isDefined(owner);
  const { orgId } = owner;
  const at = "1970-01-01T00:00:00.000Z";
  yield* repo.insertAgent({
    orgId,
    agentId,
    displayName: "Lead",
    role: "lead",
    ownerPersonId: owner.personId,
    createdAt: at,
  });
  const direct = yield* chat.createDirect(owner, { orgId, agentId });
  yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level, level_since, models_json, worker_projects_json, owner_chat_id)
    VALUES (${agentId}, ${orgId}, 'Lead', 'L0', 0, '{}', '[]', ${direct.chatId})`;
  yield* repo.insertPerson({
    orgId,
    personId: memberId,
    handle: "priya",
    displayName: "Priya",
    githubLogin: null,
    createdAt: at,
  });
  const lead = { orgId, agentId };
  const handlers = yield* makeKinHandlers(session);
  const memberHandlers = yield* makeKinHandlers(session).pipe(
    Effect.provideService(Kin.KinServer, {
      ...kin,
      services: Option.some(
        Context.add(services, KinIdentity, {
          ...identity,
          resolve: () => Effect.succeed([{ _tag: "person", orgId, personId: memberId }]),
        }),
      ),
    }),
  );
  return {
    lead,
    direct,
    sql,
    client: yield* clientFor(handlers),
    member: yield* clientFor(memberHandlers),
    readOnly: yield* clientFor(handlers, [AuthOrchestrationReadScope]),
  };
});

it.effect("only an authorized owner reads and lowers the stored level and a direct chat cap", () =>
  Effect.gen(function* () {
    const { lead, client, member, readOnly, direct, sql } = yield* seed;
    assert.deepStrictEqual(yield* client["kin.levels.get"](lead), {
      ...lead,
      level: "L0",
      levelSince: "1970-01-01T00:00:00.000Z",
      chats: [{ chatId: direct.chatId, level: "L2", levelSince: "1970-01-01T00:00:00.000Z" }],
      pendingRaises: [],
    });
    yield* sql`UPDATE kin_leads SET level = 'L2' WHERE org_id = ${lead.orgId} AND agent_id = ${lead.agentId}`;
    const chatCap = { ...lead, chatId: direct.chatId, level: "L1" } as const;
    for (const denied of [member, readOnly]) {
      assert.include(yield* denied["kin.levels.get"](lead).pipe(Effect.flip), {
        _tag: "EnvironmentAuthorizationError",
      });
      assert.include(yield* denied["kin.levels.lower"](chatCap).pipe(Effect.flip), {
        _tag: "EnvironmentAuthorizationError",
      });
    }
    const capped = yield* client["kin.levels.lower"](chatCap);
    assert.strictEqual(capped.level, "L2");
    assert.include(capped.chats[0], { chatId: direct.chatId, level: "L1" });
    const lowered = yield* client["kin.levels.lower"]({ ...lead, level: "L1" });
    assert.strictEqual(lowered.level, "L1");
    assert.deepStrictEqual(yield* client["kin.levels.get"](lead), lowered);
    assert.include(yield* client["kin.levels.lower"](chatCap).pipe(Effect.flip), {
      reason: "invalid_state",
    });
    assert.include(
      yield* client["kin.levels.get"]({ orgId: KinOrgId.make("foreign"), agentId }).pipe(
        Effect.flip,
      ),
      { reason: "not_found" },
    );
  }).pipe(Effect.scoped, Effect.provide(root)),
);
