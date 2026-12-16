import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import {
  BotRecord,
  BotsMemoryDeleteAllInput,
  BotsMemoryDeleteInput,
  BotsMemoryListInput,
  BotsMemorySetRecordingInput,
  BotsMemoryUpdateInput,
  BotsDeleteInput,
  BotsListInput,
  BotsOpenRoomInput,
  BotsSendInput,
  BotsSendResult,
  BotsSetInput,
} from "./bots.ts";
import { clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import { AuthOrchestrationOperateScope, AuthSourceControlWriteScope } from "./auth.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";

const decodeSet = Schema.decodeUnknownExit(BotsSetInput);
const decodeSend = Schema.decodeExit(BotsSendInput);
const decodeSendResult = Schema.decodeUnknownExit(BotsSendResult);
const decodeList = Schema.decodeExit(BotsListInput);
const decodeDelete = Schema.decodeExit(BotsDeleteInput);
const decodeOpenRoom = Schema.decodeExit(BotsOpenRoomInput);

describe("Bots RPC contracts", () => {
  it("refuses a base git wouldn't take as a branch name, and an agent field it doesn't know", () => {
    const record = {
      project: "/repos/web",
      agent: { instanceId: "claudeAgent", model: "claude-sonnet-4-5" },
      instructions: "Keep docs accurate.",
    };
    for (const base of ["release.", "release/.hidden", "release.lock/x"]) {
      expect(Exit.isFailure(decodeSet({ name: "docs", record: { ...record, base } })), base).toBe(
        true,
      );
    }
    expect(
      Exit.isSuccess(decodeSet({ name: "docs", record: { ...record, base: "release/v1.2" } })),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeSet({ name: "docs", record: { ...record, agent: { ...record.agent, optons: [] } } }),
      ),
    ).toBe(true);
  });

  it("refuses a record or budget with a field it doesn't know, rather than saving its default", () => {
    const record = {
      project: "/repos/web",
      agent: { instanceId: "claudeAgent", model: "claude-sonnet-4-5", ceiling: true },
      instructions: "Keep docs accurate.",
    };
    expect(Exit.isSuccess(decodeSet({ name: "docs", record }))).toBe(true);
    expect(Exit.isFailure(decodeSet({ name: "docs", record: { ...record, lissten: false } }))).toBe(
      true,
    );
    expect(
      Exit.isFailure(decodeSet({ name: "docs", record: { ...record, budget: { dayusd: 5 } } })),
    ).toBe(true);
  });

  it("takes a record's machine pin and runsOn, and an old record without them", () => {
    const record = {
      project: "/repos/web",
      agent: { instanceId: "claudeAgent", model: "claude-sonnet-4-5", ceiling: true },
      instructions: "Keep docs accurate.",
    };
    // The old form: no pin, no platform, which means "auto" on any platform.
    expect(Exit.isSuccess(decodeSet({ name: "docs", record }))).toBe(true);
    for (const placement of [
      { machine: "environment-ultra" },
      { machine: "here" },
      { runsOn: "macos" },
      { runsOn: "linux", machine: "environment-ultra" },
    ]) {
      expect(
        Exit.isSuccess(decodeSet({ name: "docs", record: { ...record, ...placement } })),
        JSON.stringify(placement),
      ).toBe(true);
    }
    // A pinned pull request's acknowledgement of whose accounts push it, in the new form.
    expect(
      Exit.isSuccess(
        decodeSet({
          name: "docs",
          record: {
            ...record,
            deliver: "pr",
            machine: "environment-ultra",
            pushFrom: "environment-ultra",
          },
        }),
      ),
    ).toBe(true);
    for (const placement of [
      { machine: "" },
      { machine: "  " },
      { runsOn: "windows" },
      { pushFrom: "" },
    ]) {
      expect(
        Exit.isFailure(decodeSet({ name: "docs", record: { ...record, ...placement } })),
        JSON.stringify(placement),
      ).toBe(true);
    }
    // A stored record as listed, from before the fields and after.
    const listed = {
      name: "docs",
      ...record,
      base: "main",
      deliver: "answer",
      budget: { taskUsd: 1, dayUsd: 5 },
      listen: true,
    };
    const decodeRecord = Schema.decodeUnknownExit(BotRecord);
    expect(Exit.isSuccess(decodeRecord(listed))).toBe(true);
    const placed = decodeRecord({
      ...listed,
      deliver: "pr",
      machine: "environment-mac",
      runsOn: "macos",
      pushFrom: "environment-mac",
    });
    expect(Exit.isSuccess(placed) && placed.value).toMatchObject({
      machine: "environment-mac",
      runsOn: "macos",
      pushFrom: "environment-mac",
    });
  });

  it("validates BotsSetInput boundaries (name, project path, base branch, deliver, budget)", () => {
    const decode = decodeSet;
    const valid = {
      name: "docs",
      record: {
        project: "/repos/web",
        agent: { instanceId: "claudeAgent", model: "claude-sonnet-4-5", ceiling: true },
        instructions: "Keep docs accurate.",
        base: "main",
        deliver: "answer",
        budget: { taskUsd: 1, dayUsd: 5 },
        listen: true,
      },
    };

    expect(Exit.isSuccess(decode(valid))).toBe(true);
    expect(Exit.isSuccess(decode({ ...valid, record: { ...valid.record, notify: true } }))).toBe(
      true,
    );
    expect(Exit.isSuccess(decode({ ...valid, record: { ...valid.record, notify: false } }))).toBe(
      true,
    );
    expect(Exit.isFailure(decode({ ...valid, record: { ...valid.record, notify: "yes" } }))).toBe(
      true,
    );
    expect(
      Exit.isSuccess(
        decode({
          name: "triage-1",
          record: {
            project: "/repos/web",
            agent: { instanceId: "antigravity", model: "gemini-3-pro" },
            instructions: "Triage incoming reports.",
            budget: { taskUsd: "none", dayUsd: 5 },
          },
        }),
      ),
    ).toBe(true);

    // Invalid names (uppercase, trailing dash, reserved "all", blank)
    for (const badName of ["", "Docs", "docs-", "-docs", "all", "a".repeat(33), "has space"]) {
      expect(Exit.isFailure(decode({ ...valid, name: badName })), badName).toBe(true);
    }

    // Relative project path
    expect(Exit.isFailure(decode({ ...valid, record: { ...valid.record, project: "web" } }))).toBe(
      true,
    );

    // Blank instructions
    expect(
      Exit.isFailure(decode({ ...valid, record: { ...valid.record, instructions: "   " } })),
    ).toBe(true);

    // Invalid base branches
    for (const badBase of ["-flag", "../escape", "a..b", "a//b", "main/", "main.lock", ""]) {
      expect(
        Exit.isFailure(decode({ ...valid, record: { ...valid.record, base: badBase } })),
        badBase,
      ).toBe(true);
    }

    // Invalid deliver
    expect(
      Exit.isFailure(decode({ ...valid, record: { ...valid.record, deliver: "merge" } })),
    ).toBe(true);

    // Invalid budgets
    expect(
      Exit.isFailure(
        decode({ ...valid, record: { ...valid.record, budget: { taskUsd: 0, dayUsd: 5 } } }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decode({ ...valid, record: { ...valid.record, budget: { taskUsd: 0.005, dayUsd: 5 } } }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decode({ ...valid, record: { ...valid.record, budget: { taskUsd: 1, dayUsd: 0 } } }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decode({
          ...valid,
          record: { ...valid.record, budget: { taskUsd: "unlimited", dayUsd: 5 } },
        }),
      ),
    ).toBe(true);
  });

  it("validates BotsSendInput and refuses blank text and [bot report prefixes", () => {
    const decode = decodeSend;
    expect(Exit.isSuccess(decode({ project: "/repos/web", text: "@docs check README" }))).toBe(
      true,
    );
    expect(Exit.isSuccess(decode({ project: "/repos/web", text: "stop @all" }))).toBe(true);
    expect(Exit.isFailure(decode({ project: "/repos/web", text: "   \n  " }))).toBe(true);
    expect(Exit.isFailure(decode({ project: "/repos/web", text: "[bot report] @docs: hi" }))).toBe(
      true,
    );
    expect(Exit.isFailure(decode({ project: "/repos/web", text: "  [BOT REPORT] room: hi" }))).toBe(
      true,
    );
    expect(
      Exit.isFailure(decode({ project: "/repos/web", text: "\u200B[bot report] @docs: hi" })),
    ).toBe(true);
    expect(
      Exit.isFailure(decode({ project: "/repos/web", text: "［bot report］ @docs: hi" })),
    ).toBe(true);
    expect(Exit.isFailure(decode({ project: "/repos/web", text: "a".repeat(16_001) }))).toBe(true);
    expect(Exit.isSuccess(decode({ project: "/repos/web", text: "a".repeat(16_000) }))).toBe(true);
    expect(Exit.isFailure(decode({ project: "relative/path", text: "hello" }))).toBe(true);
    expect(Exit.isSuccess(decodeSendResult({ runId: "run-1", kind: "usage" }))).toBe(true);
  });

  it("validates BotsListInput, BotsDeleteInput, and BotsOpenRoomInput", () => {
    expect(Exit.isSuccess(decodeList({ project: "/repos/web" }))).toBe(true);
    expect(Exit.isSuccess(decodeList({ project: "C:\\repos\\web" }))).toBe(true);
    expect(Exit.isSuccess(decodeList({ project: "C:/repos/web" }))).toBe(true);
    expect(Exit.isSuccess(decodeList({ project: "\\\\wsl$\\Ubuntu\\repos\\web" }))).toBe(true);
    expect(Exit.isFailure(decodeList({ project: "C:repos\\web" }))).toBe(true);
    expect(Exit.isFailure(decodeList({ project: "web" }))).toBe(true);
    expect(Exit.isSuccess(decodeDelete({ project: "/repos/web", name: "docs" }))).toBe(true);
    expect(Exit.isFailure(decodeDelete({ project: "/repos/web", name: "all" }))).toBe(true);
    expect(Exit.isSuccess(decodeOpenRoom({ project: "/repos/web" }))).toBe(true);
    expect(Exit.isFailure(decodeOpenRoom({ project: "web" }))).toBe(true);
    expect(
      Exit.isSuccess(
        decodeSendResult({
          runId: "room-run-1",
          kind: "message",
          posted: false,
          postError: "thread locked",
        }),
      ),
    ).toBe(true);
  });

  it("registers the owner's memory RPCs, all at operate scope, as memory holds mail and calendar", () => {
    const memory = [
      WS_METHODS.botsMemoryList,
      WS_METHODS.botsMemoryUpdate,
      WS_METHODS.botsMemoryDelete,
      WS_METHODS.botsMemoryDeleteAll,
      WS_METHODS.botsMemorySetRecording,
    ];
    expect(memory).toEqual([
      "bots.memory.list",
      "bots.memory.update",
      "bots.memory.delete",
      "bots.memory.deleteAll",
      "bots.memory.setRecording",
    ]);
    for (const method of memory) {
      expect(WsRpcGroup.requests.has(method), method).toBe(true);
      expect(clientRpcRequiredScopes(method, {}), method).toEqual([AuthOrchestrationOperateScope]);
    }
  });

  it("decodes the memory RPCs' inputs: an edit with text, a delete-all only when confirmed", () => {
    const ok = (schema: Schema.Decoder<unknown>, input: unknown) =>
      Exit.isSuccess(Schema.decodeUnknownExit(schema)(input));
    expect(ok(BotsMemoryListInput, {})).toBe(true);
    expect(ok(BotsMemoryListInput, { bot: "docs", text: "standup", limit: 20 })).toBe(true);
    expect(ok(BotsMemoryListInput, { limit: 0 })).toBe(false);
    expect(ok(BotsMemoryUpdateInput, { key: "memory/items/x", text: "Standup at 9:30." })).toBe(
      true,
    );
    expect(ok(BotsMemoryUpdateInput, { key: "memory/items/x", text: "" })).toBe(false);
    expect(ok(BotsMemoryDeleteInput, { key: "memory/items/x" })).toBe(true);
    expect(ok(BotsMemoryDeleteAllInput, {})).toBe(false);
    expect(ok(BotsMemoryDeleteAllInput, { confirm: "yes" })).toBe(false);
    expect(ok(BotsMemoryDeleteAllInput, { confirm: "delete all memory" })).toBe(true);
    expect(ok(BotsMemorySetRecordingInput, { enabled: false })).toBe(true);
  });

  it("registers all five bots RPCs in WsRpcGroup and guards write methods", () => {
    for (const method of [
      WS_METHODS.botsList,
      WS_METHODS.botsSet,
      WS_METHODS.botsDelete,
      WS_METHODS.botsOpenRoom,
      WS_METHODS.botsSend,
    ]) {
      expect(WsRpcGroup.requests.has(method), method).toBe(true);
    }
    expect(clientRpcRequiredScopes(WS_METHODS.botsList, {})).toEqual([]);
    for (const writeMethod of [
      WS_METHODS.botsDelete,
      WS_METHODS.botsOpenRoom,
      WS_METHODS.botsSend,
    ]) {
      expect(clientRpcRequiredScopes(writeMethod, {})).toEqual([AuthOrchestrationOperateScope]);
    }
    const baseSet = {
      name: "docs",
      record: {
        project: "/repos/web",
        agent: { instanceId: "claudeAgent", model: "claude-sonnet-4-5", ceiling: true },
        instructions: "Keep docs right.",
      },
    };
    expect(clientRpcRequiredScopes(WS_METHODS.botsSet, baseSet)).toEqual([
      AuthOrchestrationOperateScope,
    ]);
    expect(
      clientRpcRequiredScopes(WS_METHODS.botsSet, {
        ...baseSet,
        record: { ...baseSet.record, deliver: "answer" },
      }),
    ).toEqual([AuthOrchestrationOperateScope]);
    expect(
      clientRpcRequiredScopes(WS_METHODS.botsSet, {
        ...baseSet,
        record: { ...baseSet.record, deliver: "branch" },
      }),
    ).toEqual([AuthOrchestrationOperateScope, AuthSourceControlWriteScope]);
    expect(
      clientRpcRequiredScopes(WS_METHODS.botsSet, {
        ...baseSet,
        record: { ...baseSet.record, deliver: "pr" },
      }),
    ).toEqual([AuthOrchestrationOperateScope, AuthSourceControlWriteScope]);
  });
});
