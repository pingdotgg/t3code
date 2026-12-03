import type { MessagesTimelineRow } from "../../components/chat/MessagesTimeline.logic";

export function applyChatPresentationRows(
  rows: MessagesTimelineRow[],
  chatPresentation: boolean,
): MessagesTimelineRow[] {
  if (!chatPresentation) return rows;
  let afterAgent = false;
  return rows.flatMap((row): MessagesTimelineRow[] => {
    if (row.kind === "working" || row.kind === "thinking") return [];
    if (row.kind === "event" || row.kind === "html-render" || row.kind === "mcp-app") {
      afterAgent = false;
    }
    if (row.kind !== "message") return [row];
    const fromAgent = row.message.role === "assistant";
    const follows = fromAgent && afterAgent;
    afterAgent = fromAgent;
    return [follows ? { ...row, followsAgentMessage: true } : row];
  });
}
