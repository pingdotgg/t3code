import type { OrchestrationV2ConversationMessage, OrchestrationV2Run } from "@t3tools/contracts";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";

/** Each answered html_render page's attachment id, with the summary its answer showed. */
export type HtmlRenderAnswers = ReadonlyMap<string, string>;

let last: { readonly key: string; readonly answers: HtmlRenderAnswers } = {
  key: "[]",
  answers: new Map(),
};

/**
 * The pages this thread already answered. A queued answer counts until it is cancelled, which
 * reopens its page, as the server's one-answer check does. The map keeps its identity while the
 * answers stay the same, so callers can pass it to every timeline row on each streamed update.
 */
export function htmlRenderAnswers(
  projection: {
    readonly messages: ReadonlyArray<
      Pick<OrchestrationV2ConversationMessage, "role" | "runId" | "text" | "context">
    >;
    readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status">>;
  } | null,
): HtmlRenderAnswers {
  const entries: Array<[string, string]> = [];
  if (projection !== null) {
    let cancelled: Set<string> | undefined;
    for (const message of projection.messages) {
      if (message.role !== "user") continue;
      for (const record of message.context?.records ?? []) {
        if (record.kind !== "html-render-result" || !("pageId" in record)) continue;
        cancelled ??= new Set(
          projection.runs.flatMap((run) => (run.status === "cancelled" ? [run.id] : [])),
        );
        if (message.runId !== null && cancelled.has(message.runId)) continue;
        entries.push([
          record.pageId,
          replaceComposerContextReferences(message.text, () => "").trim(),
        ]);
      }
    }
  }
  const key = JSON.stringify(entries);
  if (key !== last.key) last = { key, answers: new Map(entries) };
  return last.answers;
}
