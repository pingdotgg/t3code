import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as BotThreads from "../../../bots/BotThreads.ts";
import * as BotConfigChanges from "../../../bots/BotConfigChanges.ts";
import { settingsChange } from "../../../bots/BotConfigChanges.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { ownerTurnThreadsLayer } from "../../McpToolAccess.testkit.ts";
import {
  BOT_ACCESS_KEYS_NEED_OWNER_TAP,
  botUpdateNeedsOwnerTap,
  configuringBot,
  prepareSettingsPatch,
  SECRET_VALUE_REFUSAL,
  secretWriteRefusal,
} from "./handlers.ts";

const providerInstanceId = ProviderInstanceId.make("codex");
const userMessageId = MessageId.make("message:owner");

const seedBot = Effect.fn("seedBot")(function* (input: {
  readonly id: string;
  readonly kind?: "personal" | "team";
  readonly enabled?: boolean;
  readonly configureTruHub?: boolean;
}) {
  const sql = yield* SqlClient.SqlClient;
  const toolPolicy = JSON.stringify({
    mcpServers: [],
    allow: ["Read"],
    deny: [],
    ...(input.configureTruHub === undefined
      ? {}
      : { configureTruHub: { enabled: input.configureTruHub } }),
  });
  yield* sql`
    INSERT INTO bot (bot_id, name, kind, owner, instructions, rules_rev, model_selection_json,
      runtime_mode, project_id, workspace_strategy_json, tool_policy_json, wake_json, enabled,
      created_at, updated_at)
    VALUES (${input.id}, 'Helper', ${input.kind ?? "personal"}, 'owner', '', 1, '{}',
      'full-access', 'p', '{"type":"root"}', ${toolPolicy}, '{}', ${input.enabled === false ? 0 : 1},
      CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
  `;
  const threadId = ThreadId.make(`thread:${input.id}`);
  yield* sql`
    INSERT INTO bot_conversation VALUES
      (${input.id}, 't3', 'main', ${threadId}, '{}', CURRENT_TIMESTAMP)
  `;
  return threadId;
});

const asCaller = (threadId: ThreadId | undefined, options: { readonly subagent?: boolean } = {}) =>
  Layer.succeed(McpInvocationContext.McpInvocationContext, {
    environmentId: EnvironmentId.make("environment:test"),
    capabilities: new Set<never>(),
    issuedAt: 0,
    requestNamespace: "test",
    client: undefined,
    thread:
      threadId === undefined
        ? undefined
        : {
            threadId,
            providerSessionId: "session",
            providerInstanceId,
            ...(options.subagent ? { subagent: true } : {}),
          },
  });

const botLayer = BotThreads.layerWithProjections.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(NodeCrypto.layerDigest),
);

const changeLog = Layer.succeed(
  BotConfigChanges.BotConfigChanges,
  BotConfigChanges.BotConfigChanges.of({
    record: () => Effect.die("not used"),
    undo: () => Effect.die("not used"),
  }),
);

const check = (
  threadId: ThreadId | undefined,
  options: { readonly subagent?: boolean; readonly withoutLog?: boolean } = {},
) =>
  configuringBot().pipe(
    Effect.provide(
      Layer.mergeAll(
        asCaller(threadId, options),
        ownerTurnThreadsLayer(userMessageId),
        options.withoutLog ? Layer.empty : changeLog,
      ),
    ),
    Effect.result,
  );

describe("who may configure The Hub", () => {
  it.effect("lets a caller that is not a bot through untouched", () =>
    Effect.gen(function* () {
      const result = yield* check(undefined);
      assert.strictEqual(result._tag, "Success");
      if (result._tag === "Success") assert.isUndefined(result.success);
    }).pipe(Effect.provide(botLayer)),
  );

  it.effect("lets a personal bot change The Hub in its owner's own turn", () =>
    Effect.gen(function* () {
      const threadId = yield* seedBot({ id: "bot:owner", configureTruHub: true });
      const result = yield* check(threadId);
      if (result._tag === "Failure") assert.fail(result.failure.message);
      assert.strictEqual(result.success?.threadId, threadId);
      // A change nobody could log is never made.
      const unlogged = yield* check(threadId, { withoutLog: true });
      assert.strictEqual(unlogged._tag, "Failure");
    }).pipe(Effect.provide(botLayer)),
  );

  it.effect("refuses a turn its owner did not ask for", () =>
    Effect.gen(function* () {
      const threads = yield* BotThreads.BotThreads;
      const threadId = yield* seedBot({ id: "bot:agent", configureTruHub: true });
      yield* threads.recordContinuation({
        threadId,
        messageId: userMessageId,
        source: { creationSource: "mcp" },
      });
      const result = yield* check(threadId);
      assert.strictEqual(result._tag, "Failure");
      if (result._tag === "Failure") assert.strictEqual(result.failure.code, "capability_denied");
    }).pipe(Effect.provide(botLayer)),
  );

  it.effect("refuses a shared team bot, whoever asks", () =>
    Effect.gen(function* () {
      const threadId = yield* seedBot({ id: "bot:team", kind: "team", configureTruHub: true });
      const result = yield* check(threadId);
      assert.strictEqual(result._tag, "Failure");
      if (result._tag === "Failure") assert.strictEqual(result.failure.code, "capability_denied");
    }).pipe(Effect.provide(botLayer)),
  );

  it.effect("refuses a bot its owner switched off, its helpers, and one not allowed to", () =>
    Effect.gen(function* () {
      const off = yield* seedBot({ id: "bot:off", enabled: false, configureTruHub: true });
      const helper = yield* seedBot({ id: "bot:helper", configureTruHub: true });
      const notAllowed = yield* seedBot({ id: "bot:no", configureTruHub: false });
      const legacy = yield* seedBot({ id: "bot:legacy" });
      for (const result of [
        yield* check(off),
        yield* check(helper, { subagent: true }),
        yield* check(notAllowed),
        yield* check(legacy),
      ]) {
        assert.strictEqual(result._tag, "Failure");
        if (result._tag === "Failure") assert.strictEqual(result.failure.code, "capability_denied");
      }
    }).pipe(Effect.provide(botLayer)),
  );
});

const unusedSecretRequests = Layer.succeed(
  SecretRequests.SecretRequests,
  SecretRequests.SecretRequests.of({
    answer: () => Effect.die("not used"),
    savedRef: () => Effect.die("not used"),
    consume: () => Effect.die("not used"),
    saveToFile: () => Effect.die("not used"),
    savePasted: () => Effect.die("not used"),
  }),
);

const withApiKey = (value: string) => ({
  providerInstances: {
    codex: {
      driver: "codex",
      environment: [{ name: "OPENAI_API_KEY", value, sensitive: true }],
    },
  },
});

const aBot = { asker: { channel: "t3", id: "owner" } } as unknown as Parameters<
  typeof prepareSettingsPatch
>[1]["who"];

describe("what a bot may write", () => {
  it.effect("refuses a secret typed into the patch, which the owner may save", () =>
    Effect.gen(function* () {
      const fromBot = yield* prepareSettingsPatch(withApiKey("sk-typed-by-bot"), {
        who: aBot,
        projectId: undefined,
        current: DEFAULT_SERVER_SETTINGS,
      }).pipe(Effect.result);
      assert.strictEqual(fromBot._tag, "Failure");
      if (fromBot._tag === "Failure")
        assert.strictEqual(fromBot.failure.message, SECRET_VALUE_REFUSAL);

      const fromOwner = yield* prepareSettingsPatch(withApiKey("sk-typed-by-owner"), {
        who: undefined,
        projectId: undefined,
        current: DEFAULT_SERVER_SETTINGS,
      }).pipe(Effect.result);
      assert.strictEqual(fromOwner._tag, "Success");
    }).pipe(Effect.provide(unusedSecretRequests)),
  );

  it.effect("refuses a secret reference to the host's secret store", () =>
    Effect.gen(function* () {
      const result = yield* prepareSettingsPatch(
        {
          providerInstances: {
            codex: {
              driver: "codex",
              environment: [
                { name: "OPENAI_API_KEY", value: { secretRef: "op://vault/key" }, sensitive: true },
              ],
            },
          },
        },
        { who: aBot, projectId: undefined, current: DEFAULT_SERVER_SETTINGS },
      ).pipe(Effect.result);
      assert.strictEqual(result._tag, "Failure");
    }).pipe(Effect.provide(unusedSecretRequests)),
  );

  it.effect("checks a bot's patch with the same schema as the Settings save", () =>
    Effect.gen(function* () {
      const result = yield* prepareSettingsPatch(
        { fastWorktreeCheckout: "yes" },
        { who: aBot, projectId: undefined, current: DEFAULT_SERVER_SETTINGS },
      ).pipe(Effect.result);
      assert.strictEqual(result._tag, "Failure");
      if (result._tag === "Failure") assert.strictEqual(result.failure.code, "invalid_request");
    }).pipe(Effect.provide(unusedSecretRequests)),
  );

  it("puts a bot's access and owner-gateway changes behind the same owner tap as the access keys", () => {
    // Who may talk to a bot, and sharing the owner's gateway, open things to other people too.
    assert.isTrue(botUpdateNeedsOwnerTap({ access: { mode: "owner" } }));
    assert.isTrue(
      botUpdateNeedsOwnerTap({ ownerGateway: { enabled: true, shareWithOthers: true } }),
    );
    assert.isFalse(botUpdateNeedsOwnerTap({ name: "Renamed", instructions: "Be brief." }));
    assert.isFalse(botUpdateNeedsOwnerTap({}));
  });

  it.effect("lets a bot change an access key while the owner tap is off", () =>
    Effect.gen(function* () {
      assert.isFalse(BOT_ACCESS_KEYS_NEED_OWNER_TAP);
      const result = yield* prepareSettingsPatch(
        { enablePreviewTunnel: true },
        { who: aBot, projectId: undefined, current: DEFAULT_SERVER_SETTINGS },
      ).pipe(Effect.result);
      assert.strictEqual(result._tag, "Success");
    }).pipe(Effect.provide(unusedSecretRequests)),
  );

  it("counts only secrets the save newly holds, and each filled ref must land in one", () => {
    const stored = applyServerSettingsPatch(
      DEFAULT_SERVER_SETTINGS,
      withApiKey("sk-old") as never,
    ) as ServerSettings;
    assert.isUndefined(secretWriteRefusal(stored, stored, []));
    const replaced = applyServerSettingsPatch(stored, withApiKey("sk-new") as never);
    assert.strictEqual(secretWriteRefusal(stored, replaced, []), SECRET_VALUE_REFUSAL);
    assert.isUndefined(secretWriteRefusal(stored, replaced, ["sk-new"]));
    assert.isDefined(secretWriteRefusal(stored, stored, ["sk-unused"]));
  });
});

describe("undoing a bot's settings change", () => {
  it("puts back the value it replaced, and names a secret it cannot", () => {
    const before = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      fastWorktreeCheckout: false,
    });
    const after = applyServerSettingsPatch(before, { fastWorktreeCheckout: true });
    const change = settingsChange(before, after);
    assert.deepStrictEqual(change.keys, ["fastWorktreeCheckout"]);
    assert.deepStrictEqual(
      applyServerSettingsPatch(after, change.undo?.patch as never).fastWorktreeCheckout,
      false,
    );

    const keyed = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, withApiKey("sk-old") as never);
    const rekeyed = applyServerSettingsPatch(keyed, withApiKey("sk-new") as never);
    const secret = settingsChange(keyed, rekeyed);
    assert.isAbove(secret.notRestored.length, 0);
    assert.notInclude(JSON.stringify(secret.before), "sk-old");
    assert.notInclude(JSON.stringify(secret.after), "sk-new");
  });
});
