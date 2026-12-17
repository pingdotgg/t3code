import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2Run,
} from "@t3tools/contracts";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { htmlRenderAnswerWithdrawn } from "@t3tools/shared/htmlRender";

/** Each answered html_render page's attachment id, with the summary its answer showed. */
export type HtmlRenderAnswers = ReadonlyMap<string, string>;

type AnswerMessage = Pick<OrchestrationV2ConversationMessage, "text" | "context">;
type AnswerTurnItem =
  | (AnswerMessage &
      Pick<OrchestrationV2ConversationMessage, "runId"> & { readonly type: "user_message" })
  | { readonly type: Exclude<OrchestrationV2ProjectedTurnItem["item"]["type"], "user_message"> };

// Keyed by content so each mounted thread keeps its map while its answers stay the same.
const MAX_CACHED = 16;
const cache = new Map<string, HtmlRenderAnswers>();

/**
 * Pages answered in this thread (from `visibleTurnItems`, `messages`, and undelivered `pending`
 * entries), matching the server's withdrawal rule. Keeps map identity while answers stay unchanged.
 */
export function htmlRenderAnswers(
  projection: {
    readonly messages: ReadonlyArray<
      AnswerMessage & Pick<OrchestrationV2ConversationMessage, "role" | "runId">
    >;
    readonly visibleTurnItems?: ReadonlyArray<
      Pick<OrchestrationV2ProjectedTurnItem, "htmlRenderAnswer"> & { readonly item: AnswerTurnItem }
    >;
    readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status" | "startedAt">>;
  } | null,
  pending: ReadonlyArray<AnswerMessage> = [],
): HtmlRenderAnswers {
  const byPage = new Map<string, string>();
  const add = (message: AnswerMessage) => {
    for (const record of message.context?.records ?? []) {
      if (record.kind !== "html-render-result" || !("pageId" in record)) continue;
      byPage.set(record.pageId, replaceComposerContextReferences(message.text, () => "").trim());
    }
  };
  // Server truth goes last so it wins over a pending copy or a deduped turn item.
  pending.forEach(add);
  if (projection !== null) {
    let withdrawn: Set<string> | undefined;
    const isWithdrawn = (runId: string | null) => {
      if (runId === null) return false;
      withdrawn ??= new Set(
        projection.runs.flatMap((run) => (htmlRenderAnswerWithdrawn(run) ? [run.id] : [])),
      );
      return withdrawn.has(runId);
    };
    for (const row of projection.visibleTurnItems ?? []) {
      const { item, htmlRenderAnswer } = row;
      if (htmlRenderAnswer && !isWithdrawn(htmlRenderAnswer.runId)) {
        byPage.set(htmlRenderAnswer.pageId, htmlRenderAnswer.summary);
      }
      if (item.type !== "user_message" || item.context === undefined) continue;
      if (!isWithdrawn(item.runId)) add(item);
    }
    for (const message of projection.messages) {
      if (message.role !== "user" || message.context === undefined) continue;
      if (!isWithdrawn(message.runId)) add(message);
    }
  }
  const key = JSON.stringify([...byPage]);
  let answers = cache.get(key);
  if (answers === undefined) {
    answers = byPage;
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
    cache.set(key, answers);
  }
  return answers;
}
