import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as HtmlRender from "../../../htmlRender/HtmlRender.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ToolFailures from "../../ToolFailures.ts";
import { loadCaller } from "../../threadAccess.ts";
import { HtmlPreviewToolkit, HtmlRenderToolkit, type HtmlToolkit } from "./tools.ts";

type HtmlError = Effect.Error<ReturnType<HtmlRender.HtmlRender["Service"]["preview" | "publish"]>>;

const toFailure = (error: HtmlError) => {
  const { message } = error;
  switch (error._tag) {
    case "HtmlRenderLocalImagesDeniedError":
      return new OrchestratorMcpFailure({ code: "capability_denied", message });
    case "HtmlRenderFileError":
    case "HtmlRenderFileNotFoundError":
    case "HtmlRenderFileTooLargeError":
    case "HtmlRenderImagesNotFoundError":
    case "HtmlRenderImageTooLargeError":
    case "HtmlRenderPageTooLargeError":
    case "HtmlRenderViewportHeightError":
      return new OrchestratorMcpFailure({ code: "invalid_request", message });
    case "HtmlRenderStoreError":
      return new OrchestratorMcpFailure({ code: "orchestration_error", message });
    case "PreviewBrowserInstallingError":
      return ToolFailures.orchestrationFailure("browser_install_pending", message);
    case "PreviewBrowserInstallError":
      return ToolFailures.orchestrationFailure("browser_install_failed", message);
    case "PreviewBrowserPathError":
      return ToolFailures.orchestrationFailure("browser_spawn", message);
    case "PreviewBrowserUnsupportedError":
      return ToolFailures.orchestrationFailure("browser_unsupported", message);
    case "PreviewBrowserRootError":
      return ToolFailures.orchestrationFailure("browser_root", message);
    case "PreviewBrowserSandboxError":
      return ToolFailures.orchestrationFailure("browser_sandbox", message);
    case "PreviewBrowserLibrariesError":
      return ToolFailures.orchestrationFailure("browser_libraries", message);
    case "HtmlRenderBrowserError":
      return ToolFailures.orchestrationFailure(error.stage, message);
  }
};

// The server reads the file, and each local image the page names, for the caller, so only a thread
// that reads files without asking may pass a path or name a local image; a supervised thread
// passes the HTML and image data its provider already let it read.
const pageSource = Effect.fn("HtmlToolkit.pageSource")(function* (input: {
  readonly html?: string | undefined;
  readonly path?: string | undefined;
}) {
  const { limits } = yield* loadCaller();
  const localImages = limits.runtimeMode === "full-access";
  // Some models fill the unused html with a space and repeat the call when it is refused.
  const html = input.path !== undefined && input.html?.trim() === "" ? undefined : input.html;
  if (html !== undefined && input.path === undefined) {
    return { html, localImages };
  }
  if (input.path === undefined || html !== undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Pass exactly one of html or path.",
    });
  }
  if (!localImages) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Pass html instead of path: only full-access threads may pass a path.",
    });
  }
  return { path: input.path, localImages };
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
      const reference = yield* htmlRender
        .publish({ ...source, threadId: thread.threadId, title: input.title, height: input.height })
        .pipe(Effect.mapError(toFailure));
      return {
        htmlRender: reference,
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
