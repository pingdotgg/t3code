import type { Toolkit } from "effect/ai";
import type { T3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import type { AttachmentToolkit } from "./attachment/tools.ts";
import type {
  DeviceScreenshotToolkit,
  DeviceStandardToolkit,
  DeviceToolkit,
} from "./device/tools.ts";
import type { EnvironmentToolkit } from "./environment/tools.ts";
import type { FeedbackToolkit } from "./feedback/tools.ts";
import type { HtmlPreviewToolkit, HtmlRenderToolkit, HtmlToolkit } from "./html/tools.ts";
import type { IssuesToolkit } from "./issues/tools.ts";
import type { MessageToolkit } from "./message/tools.ts";
import type { OrchestratorToolkit } from "./orchestrator/tools.ts";
import type {
  PreviewSnapshotToolkit,
  PreviewStandardToolkit,
  PreviewToolkit,
} from "./preview/tools.ts";
import type { PreviewControlsToolkit } from "./previewControls/tools.ts";
import type { ProjectToolkit } from "./project/tools.ts";
import type { PullRequestsToolkit } from "./pullRequests/tools.ts";
import type { ThemeToolkit } from "./theme/tools.ts";
import type { ThreadToolkit } from "./thread/tools.ts";
import type { ToolSearchToolkit } from "./toolSearch/tools.ts";
import type { WorkflowToolkit } from "./workflow/tools.ts";
import type { WorktreeToolkit } from "./worktree/tools.ts";

type ToolNames<T> = T extends Toolkit.Toolkit<infer Tools> ? keyof Tools & string : never;

type ServedToolName = ToolNames<
  | typeof AttachmentToolkit
  | typeof DeviceScreenshotToolkit
  | typeof DeviceStandardToolkit
  | typeof DeviceToolkit
  | typeof EnvironmentToolkit
  | typeof FeedbackToolkit
  | typeof HtmlPreviewToolkit
  | typeof HtmlRenderToolkit
  | typeof HtmlToolkit
  | typeof IssuesToolkit
  | typeof MessageToolkit
  | typeof OrchestratorToolkit
  | typeof PreviewControlsToolkit
  | typeof PreviewSnapshotToolkit
  | typeof PreviewStandardToolkit
  | typeof PreviewToolkit
  | typeof ProjectToolkit
  | typeof PullRequestsToolkit
  | typeof ThemeToolkit
  | typeof ThreadToolkit
  | typeof ToolSearchToolkit
  | typeof WorkflowToolkit
  | typeof WorktreeToolkit
>;

type RequireNever<T extends never> = T;

/**
 * Fails to compile when a served tool has no entry in `T3_MCP_TOOLS`
 * (`packages/shared/src/t3McpToolPresentation.ts`); without one, its rows and
 * turn summaries fall back to generic copy.
 */
export type ToolsMissingPresentation = RequireNever<Exclude<ServedToolName, T3McpToolId>>;
