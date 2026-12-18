import { botThreadId, EnvironmentId, TurnItemId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  findLatestActiveBotAssistantItemId,
  formatBotAgentTextSnippet,
  resolveBotAgentText,
  resolveBotTarget,
  type BotTurnItemRow,
} from "./bot.ts";

describe("resolveBotTarget", () => {
  const laptop = EnvironmentId.make("environment-laptop");
  const server = EnvironmentId.make("environment-server");
  const desktop = EnvironmentId.make("environment-desktop");
  const target = (environmentId: EnvironmentId) => ({
    environmentId,
    threadId: botThreadId(environmentId),
  });

  it("prefers the chosen machine, then the primary, then the first that offers a bot", () => {
    const resolve = (input: {
      readonly chosen: EnvironmentId | null;
      readonly withBot: ReadonlyArray<EnvironmentId>;
    }) =>
      resolveBotTarget({
        chosenEnvironmentId: input.chosen,
        primaryEnvironmentId: laptop,
        environmentIds: [server, desktop, laptop],
        botOf: (environmentId) =>
          input.withBot.includes(environmentId)
            ? { threadId: botThreadId(environmentId), workspaceRoot: "/bot" }
            : undefined,
      });

    expect(resolve({ chosen: desktop, withBot: [server, desktop, laptop] })).toEqual(
      target(desktop),
    );
    expect(resolve({ chosen: desktop, withBot: [server, laptop] })).toEqual(target(laptop));
    expect(resolve({ chosen: null, withBot: [server, desktop, laptop] })).toEqual(target(laptop));
    expect(resolve({ chosen: null, withBot: [desktop, server] })).toEqual(target(server));
    expect(
      resolve({ chosen: EnvironmentId.make("environment-forgotten"), withBot: [desktop] }),
    ).toEqual(target(desktop));
    expect(resolve({ chosen: null, withBot: [] })).toBeNull();
  });
});

function userMessage(
  id: string,
  inputIntent: "turn_start" | "steer" = "turn_start",
): BotTurnItemRow {
  return { item: { id: TurnItemId.make(id), type: "user_message", inputIntent } };
}

function assistantMessage(id: string, text: string): BotTurnItemRow {
  return { item: { id: TurnItemId.make(id), type: "assistant_message", text } };
}

function reasoningItem(id: string, text: string): BotTurnItemRow {
  return { item: { id: TurnItemId.make(id), type: "reasoning", text } };
}

function commandItem(id: string): BotTurnItemRow {
  return { item: { id: TurnItemId.make(id), type: "command_execution" } };
}

describe("resolveBotAgentText", () => {
  it("strips markdown and skips fenced code blocks when extracting agent prose", () => {
    expect(
      formatBotAgentTextSnippet(
        "단축키 저장 코드를 확인했습니다.\n```bash\nvp test run apps/server/src/keybindings.test.ts\n```\n이제 [KeybindingsSettings.tsx](file:///tmp/a)를 수정하고 있습니다.",
        "assistant",
      ),
    ).toBe("이제 KeybindingsSettings.tsx를 수정하고 있습니다.");

    expect(
      formatBotAgentTextSnippet(
        "설정을 반영합니다:\n```sh\ngit status && vp run check",
        "assistant",
      ),
    ).toBe("설정을 반영합니다:");

    expect(formatBotAgentTextSnippet("원인을 찾았습니다.\n-", "assistant")).toBe(
      "원인을 찾았습니다.",
    );

    expect(
      formatBotAgentTextSnippet(
        "**Inspecting keybindings**\nLooking at line 1604\n**Checking mixed servers**\nComparing digests",
        "reasoning",
      ),
    ).toBe("Checking mixed servers");
  });

  it("ignores CLI commands and reads live streaming assistant text within the active turn", () => {
    const items = [
      userMessage("u1"),
      assistantMessage("a1", "이전 턴의 답변입니다."),
      userMessage("u2"),
      reasoningItem("r1", ""),
      assistantMessage("a2", "설정 파일을 확인하고 있습니다."),
      commandItem("c1"),
    ];

    const liveId = findLatestActiveBotAssistantItemId(items);
    expect(liveId).toBe("a2");
    expect(resolveBotAgentText(items, liveId, null)).toEqual({
      text: "설정 파일을 확인하고 있습니다.",
      hasReasoning: true,
      emotion: null,
    });

    expect(
      resolveBotAgentText(items, liveId, "설정 파일을 확인하고 있습니다.\n수정 후 검증 중입니다."),
    ).toEqual({
      text: "수정 후 검증 중입니다.",
      hasReasoning: true,
      emotion: null,
    });
  });

  it("falls back to earlier turn text while a new assistant message is blank and stops at turn boundaries", () => {
    const withBlankStream = [
      userMessage("u1"),
      reasoningItem("r1", "**단축키 마이그레이션 검토**\n세부 확인 중"),
      assistantMessage("a1", "   "),
    ];
    expect(resolveBotAgentText(withBlankStream, "a1", "   ")).toEqual({
      text: "단축키 마이그레이션 검토",
      hasReasoning: true,
      emotion: null,
    });

    const freshTurnOnlyCli = [
      userMessage("u1"),
      assistantMessage("a1", "이전 답변은 새 턴에 나오면 안 됩니다."),
      userMessage("u2"),
      commandItem("c1"),
    ];
    expect(findLatestActiveBotAssistantItemId(freshTurnOnlyCli)).toBeUndefined();
    expect(resolveBotAgentText(freshTurnOnlyCli, undefined, null)).toEqual({
      text: null,
      hasReasoning: false,
      emotion: null,
    });

    const steerKeepsTurn = [
      userMessage("u1"),
      assistantMessage("a1", "첫 분석 결과입니다."),
      userMessage("u2", "steer"),
      commandItem("c1"),
    ];
    expect(resolveBotAgentText(steerKeepsTurn, "a1", null)).toEqual({
      text: "첫 분석 결과입니다.",
      hasReasoning: false,
      emotion: null,
    });
  });

  it("captures the latest send_message emotion in the active turn even after a final assistant copy", () => {
    const items: ReadonlyArray<BotTurnItemRow> = [
      userMessage("u1"),
      {
        item: {
          id: TurnItemId.make("t1"),
          type: "dynamic_tool",
          status: "completed",
          toolName: "mcp__t3-code__send_message",
          output: { sentMessage: "확인 중이에요.", emotion: { label: "thinking" }, final: false },
        },
      },
      {
        item: {
          id: TurnItemId.make("t2"),
          type: "dynamic_tool",
          status: "completed",
          toolName: "mcp__t3-code__send_message",
          output: { sentMessage: "완료했어요!", emotion: { label: "happy" }, final: true },
        },
      },
      assistantMessage("a1", "완료했어요!"),
    ];
    expect(resolveBotAgentText(items, "a1", null)).toEqual({
      text: "완료했어요!",
      hasReasoning: false,
      emotion: "happy",
    });
  });
});
