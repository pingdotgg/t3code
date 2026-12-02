import { isSideChatThread, OrchestratorMcpFailure, TurnItemId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import {
  hasUnrenderedPictureMath,
  lessonCardAnswers,
  openLessonCardItemId,
  statesAnswer,
} from "@t3tools/shared/quizCard";
import { lessonCardFromToolItem } from "@t3tools/shared/toolOutput";

import * as HtmlRender from "../../../htmlRender/HtmlRender.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import { HtmlPreviewToolkit, HtmlRenderToolkit, type HtmlToolkit } from "./tools.ts";

const INVALID_PAGE_ERRORS = new Set([
  "HtmlRenderFileError",
  "HtmlRenderFileTooLargeError",
  "HtmlRenderImagesNotFoundError",
  "HtmlRenderImageTooLargeError",
  "HtmlRenderPageTooLargeError",
  "HtmlRenderViewportHeightError",
]);

const toFailure = (error: { readonly _tag: string; readonly message: string }) =>
  new OrchestratorMcpFailure({
    code: INVALID_PAGE_ERRORS.has(error._tag) ? "invalid_request" : "orchestration_error",
    message: error.message,
  });

// The server reads the file for the caller, so only a thread that reads files without asking may
// pass a path; a supervised thread passes the HTML its provider already let it read.
const pageSource = Effect.fn("HtmlToolkit.pageSource")(function* (input: {
  readonly html?: string | undefined;
  readonly path?: string | undefined;
}) {
  if (input.html !== undefined && input.path === undefined) {
    return { html: input.html } satisfies HtmlRender.HtmlRenderSource;
  }
  if (input.path === undefined || input.html !== undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Pass exactly one of html or path.",
    });
  }
  const { limits } = yield* loadCaller();
  if (limits.runtimeMode !== "full-access") {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Pass html instead of path: only full-access threads may pass a path.",
    });
  }
  return { path: input.path } satisfies HtmlRender.HtmlRenderSource;
});

// Lesson pictures are plain HTML, so TeX shows raw; other threads may draw code or paths.
const refuseLessonPictureMath = Effect.fn("HtmlToolkit.refuseLessonPictureMath")(function* (
  html: string,
) {
  if (!hasUnrenderedPictureMath(html)) return;
  const { caller } = yield* loadCaller();
  if (caller === undefined || (!caller.tags?.includes("lesson") && !isSideChatThread(caller)))
    return;
  return yield* new OrchestratorMcpFailure({
    code: "invalid_request",
    message:
      'Pictures do not render TeX; write labels as plain words or Unicode, or use <sub>/<sup> in HTML (<tspan baseline-shift="sub"> in SVG). Then call html_render again.',
  });
});

// A side chat's picture must not show the answer to the card still open in its lesson.
const refuseOpenCardSpoiler = Effect.fn("HtmlToolkit.refuseOpenCardSpoiler")(function* (
  html: string,
) {
  const { caller, threads } = yield* loadCaller();
  const lessonThreadId = caller?.sideChat?.lessonThreadId;
  if (caller === undefined || lessonThreadId === undefined) return;
  const card = yield* Effect.gen(function* () {
    const { messages } = yield* threads.getProjectThreadRecords(
      { projectId: caller.projectId, threadId: lessonThreadId },
      ["messages"],
    );
    const itemId = openLessonCardItemId(messages);
    if (itemId === undefined) return undefined;
    const { item } = yield* threads.getTurnItem({
      threadId: lessonThreadId,
      itemId: TurnItemId.make(itemId),
    });
    return item?.type === "dynamic_tool" ? lessonCardFromToolItem(item) : undefined;
  }).pipe(Effect.orElseSucceed(() => undefined));
  if (card === undefined || !lessonCardAnswers(card).some((answer) => statesAnswer(html, answer)))
    return;
  return yield* new OrchestratorMcpFailure({
    code: "invalid_request",
    message:
      "Not shown: this picture states the answer to the card the learner still has open in the lesson. Draw it again without that answer, and don't give it in words either.",
  });
});

const handlers = {
  // Local-file access limits this host browser to T3-launched agents.
  html_preview: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const source = yield* pageSource(input);
      const { png, ...preview } = yield* htmlRender
        .preview({
          ...source,
          threadId: scope.thread?.threadId,
          width: input.width,
          appearance: input.appearance,
        })
        .pipe(Effect.mapError(toFailure));
      return {
        ...preview,
        screenshot: {
          mimeType: "image/png" as const,
          data: png,
          width: preview.width,
          height: preview.capturedHeight,
        },
      };
    }),
  ),
  html_render: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "html_render");
      const htmlRender = yield* HtmlRender.HtmlRender;
      const source = yield* pageSource(input);
      if (input.html !== undefined) {
        yield* refuseLessonPictureMath(input.html);
        yield* refuseOpenCardSpoiler(input.html);
      }
      const reference = yield* htmlRender
        .publish({ ...source, threadId: thread.threadId, title: input.title, height: input.height })
        .pipe(Effect.mapError(toFailure));
      return {
        htmlRender: { ...reference, ...(input.forCard ? { forCard: input.forCard } : {}) },
        message:
          "Shown to the reader above your reply. Don't mention or describe the page; reply with only what it doesn't already say.",
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof HtmlToolkit.tools>;

export const layerPreview = McpToolAccess.toLayer(HtmlPreviewToolkit, {
  html_preview: handlers.html_preview,
});

export const layerRender = McpToolAccess.toLayer(HtmlRenderToolkit, {
  html_render: handlers.html_render,
});
