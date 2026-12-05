import type { OrchestrationV2ConversationMessage, OrchestrationV2Run } from "@t3tools/contracts";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { htmlRenderAnswerWithdrawn } from "@t3tools/shared/htmlRender";

/** Each answered html_render page's attachment id, with the summary its answer showed. */
export type HtmlRenderAnswers = ReadonlyMap<string, string>;

type AnswerMessage = Pick<OrchestrationV2ConversationMessage, "text" | "context">;

// Keyed by content so each mounted thread keeps its map while its answers stay the same.
const MAX_CACHED = 16;
const cache = new Map<string, HtmlRenderAnswers>();

/**
 * The pages this thread already answered, as the server's one-answer check sees them: an answer
 * counts until its queued run is cancelled or it is rolled back. `pending` adds messages a client
 * has not delivered yet. The map keeps its identity while the answers stay the same, so callers
 * can pass it to every timeline row on each streamed update.
 */
export function htmlRenderAnswers(
  projection: {
    readonly messages: ReadonlyArray<
      AnswerMessage & Pick<OrchestrationV2ConversationMessage, "role" | "runId">
    >;
    readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status" | "startedAt">>;
  } | null,
  pending: ReadonlyArray<AnswerMessage> = [],
): HtmlRenderAnswers {
  const entries: Array<[string, string]> = [];
  const add = (message: AnswerMessage) => {
    for (const record of message.context?.records ?? []) {
      if (record.kind !== "html-render-result" || !("pageId" in record)) continue;
      entries.push([
        record.pageId,
        replaceComposerContextReferences(message.text, () => "").trim(),
      ]);
    }
  };
  // Server truth goes last so it wins over a pending copy of the same page.
  pending.forEach(add);
  if (projection !== null) {
    let withdrawn: Set<string> | undefined;
    for (const message of projection.messages) {
      if (message.role !== "user" || message.context === undefined) continue;
      withdrawn ??= new Set(
        projection.runs.flatMap((run) => (htmlRenderAnswerWithdrawn(run) ? [run.id] : [])),
      );
      if (message.runId === null || !withdrawn.has(message.runId)) add(message);
    }
  }
  const key = JSON.stringify(entries);
  let answers = cache.get(key);
  if (answers === undefined) {
    answers = new Map(entries);
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
    cache.set(key, answers);
  }
  return answers;
}
