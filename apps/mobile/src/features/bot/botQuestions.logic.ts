import type { BotQuestion, BotQuestionGroups } from "@t3tools/client-runtime/state/bot-work";

function compareQuestionId(left: BotQuestion["id"], right: BotQuestion["id"]): number {
  const leftNumber = Number(left);
  const rightNumber = Number(right);
  if (Number.isFinite(leftNumber) && Number.isFinite(rightNumber) && leftNumber !== rightNumber) {
    return leftNumber - rightNumber;
  }
  const leftKey = String(left);
  const rightKey = String(right);
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
}

/**
 * Orders open and closed questions chronologically for inline timeline cards, breaking same-timestamp
 * ties by question id. Uses `.sort()` on a fresh array because Hermes lacks `toSorted`.
 */
export function orderBotQuestionsForTimeline(
  groups: BotQuestionGroups,
): ReadonlyArray<BotQuestion> {
  return [...groups.pending, ...groups.closed].sort((left, right) => {
    const leftTime = Date.parse(left.askedAt);
    const rightTime = Date.parse(right.askedAt);
    if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) {
      return leftTime - rightTime;
    }
    return compareQuestionId(left.id, right.id);
  });
}
