import { TurnItemId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  findLatestActiveAssistantItemId,
  formatAgentTextSnippet,
  resolveBotAgentText,
  type BotTurnItemRow,
} from "./SidebarBotBand.logic";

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

describe("SidebarBotBand.logic", () => {
  it("strips markdown and skips fenced code blocks when extracting agent prose", () => {
    expect(
      formatAgentTextSnippet(
        "단축키 저장 코드를 확인했습니다.\n```bash\nvp test run apps/server/src/keybindings.test.ts\n```\n이제 [KeybindingsSettings.tsx](file:///tmp/a)를 수정하고 있습니다.",
        "assistant",
      ),
    ).toBe("이제 KeybindingsSettings.tsx를 수정하고 있습니다.");

    // While inside an unclosed code fence, keep the preceding prose line instead of code.
    expect(
      formatAgentTextSnippet("설정을 반영합니다:\n```sh\ngit status && vp run check", "assistant"),
    ).toBe("설정을 반영합니다:");

    // Avoid flashing a 1-3 char fragment right after a newline when a previous line exists.
    expect(formatAgentTextSnippet("원인을 찾았습니다.\n-", "assistant")).toBe("원인을 찾았습니다.");

    // Prefer the latest bold topic heading inside reasoning text.
    expect(
      formatAgentTextSnippet(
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

    const liveId = findLatestActiveAssistantItemId(items);
    expect(liveId).toBe("a2");
    expect(resolveBotAgentText(items, liveId, null)).toEqual({
      text: "설정 파일을 확인하고 있습니다.",
      hasReasoning: true,
    });

    // Live streamed text supersedes the held snapshot text.
    expect(
      resolveBotAgentText(items, liveId, "설정 파일을 확인하고 있습니다.\n수정 후 검증 중입니다."),
    ).toEqual({
      text: "수정 후 검증 중입니다.",
      hasReasoning: true,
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
    });

    const freshTurnOnlyCli = [
      userMessage("u1"),
      assistantMessage("a1", "이전 답변은 새 턴에 나오면 안 됩니다."),
      userMessage("u2"),
      commandItem("c1"),
    ];
    expect(findLatestActiveAssistantItemId(freshTurnOnlyCli)).toBeUndefined();
    expect(resolveBotAgentText(freshTurnOnlyCli, undefined, null)).toEqual({
      text: null,
      hasReasoning: false,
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
    });
  });
});
