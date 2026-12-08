import {
  BrowserNavigationTarget,
  clampedPositiveInt,
  NonNegativeInt,
  OrchestratorMcpFailure,
  PreviewAutomationDialogInput,
  PreviewAutomationDragInput,
  PreviewAutomationError,
  PreviewAutomationEvaluateInput,
  PreviewAutomationNavigateInput,
  PreviewAutomationOpenInput,
  PreviewAutomationResizeInput,
  PreviewAutomationSetColorSchemeInput,
  PreviewAutomationTabTargetInput,
  PreviewAutomationUploadInput,
  PreviewAutomationWaitForInput,
  PreviewTabId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ServerConfig from "../../../config.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PreviewManager from "../../../preview/Manager.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import { PreviewScreenshotSaveError } from "./screenshotArtifact.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  PreviewAutomationBroker.PreviewAutomationBroker,
];
const failure = Schema.Union([PreviewAutomationError, OrchestratorMcpFailure]);
const tab = PreviewAutomationTabTargetInput.fields;
const actionId = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(100));
const actions = Schema.Union([
  Schema.Struct({ op: Schema.Literal("click"), id: actionId }),
  Schema.Struct({ op: Schema.Literal("hover"), id: actionId }),
  Schema.Struct({ op: Schema.Literal("fill"), id: actionId, value: Schema.String }),
  Schema.Struct({
    op: Schema.Literal("type"),
    id: actionId,
    text: Schema.String,
    delay: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  }),
  Schema.Struct({
    op: Schema.Literal("press"),
    id: actionId,
    key: Schema.String.check(Schema.isNonEmpty()),
  }),
  Schema.Struct({
    op: Schema.Literal("select"),
    id: actionId,
    values: Schema.Union([Schema.String, Schema.Array(Schema.String).check(Schema.isMinLength(1))]),
  }),
]);

const controls = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("help") }),
  Schema.Struct({ kind: Schema.Literal("status") }),
  Schema.Struct({
    kind: Schema.Literal("list"),
    cursor: Schema.optional(NonNegativeInt),
    limit: Schema.optional(clampedPositiveInt(50)),
  }),
  Schema.Struct({ kind: Schema.Literal("close") }),
  PreviewAutomationNavigateInput.mapFields(
    ({ tabId: _tabId, ...fields }) => ({ kind: Schema.Literal("navigate"), ...fields }),
    { unsafePreserveChecks: true },
  ),
  PreviewAutomationResizeInput.mapFields(
    ({ tabId: _tabId, ...fields }) => ({ kind: Schema.Literal("resize"), ...fields }),
    { unsafePreserveChecks: true },
  ),
  PreviewAutomationSetColorSchemeInput.mapFields(({ tabId: _tabId, ...fields }) => ({
    kind: Schema.Literal("appearance"),
    ...fields,
  })),
  PreviewAutomationDialogInput.mapFields(({ tabId: _tabId, ...fields }) => ({
    kind: Schema.Literal("dialog"),
    ...fields,
  })),
  Schema.Struct({
    kind: Schema.Literal("diagnostics"),
    limit: Schema.optional(clampedPositiveInt(50)),
  }),
  Schema.Struct({ kind: Schema.Literal("recordingStart") }),
  Schema.Struct({ kind: Schema.Literal("recordingStop") }),
  PreviewAutomationUploadInput.mapFields(
    ({ tabId: _tabId, ...fields }) => ({ kind: Schema.Literal("upload"), ...fields }),
    { unsafePreserveChecks: true },
  ),
  PreviewAutomationDragInput.mapFields(({ tabId: _tabId, ...fields }) => ({
    kind: Schema.Literal("drag"),
    ...fields,
  })),
  PreviewAutomationEvaluateInput.mapFields(({ tabId: _tabId, ...fields }) => ({
    kind: Schema.Literal("evaluate"),
    ...fields,
  })),
  PreviewAutomationWaitForInput.mapFields(
    ({ tabId: _tabId, ...fields }) => ({ kind: Schema.Literal("waitFor"), ...fields }),
    { unsafePreserveChecks: true },
  ),
]);

const ControlInput = Schema.StructWithRest(
  Schema.Struct({
    kind: Schema.Literals(controls.members.map(({ fields }) => fields.kind.literal)),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
).pipe(Schema.decodeTo(controls));

const BrowserRunInput = Schema.Struct({
  ...tab,
  code: Schema.optional(
    Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(32_000)).annotate({
      description: "Async JavaScript with the Stagehand Playwright-shaped page. Return small JSON.",
    }),
  ),
  actions: Schema.optional(
    Schema.Array(actions).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
  ).annotate({
    description: "Run a batch on bracketed IDs from the latest browser_snapshot.",
  }),
  control: Schema.optional(ControlInput).annotate({
    description:
      "A panel control. Use on its own, with optional tabId. Pass {kind:'help'} for options.",
  }),
  url: PreviewAutomationOpenInput.fields.url,
  target: Schema.optional(BrowserNavigationTarget.members[1]),
  profileId: Schema.optional(Schema.Literal("incognito")).annotate({
    description: "New tabs use an isolated incognito profile.",
  }),
  background: Schema.optional(Schema.Boolean).annotate({ description: "Keep a new tab hidden." }),
  newTab: Schema.optional(Schema.Boolean).annotate({ description: "Create a separate tab." }),
  close: Schema.optional(Schema.Boolean).annotate({
    description: "Close the agent's tab after a successful run.",
  }),
}).check(
  Schema.makeFilter((input) => {
    if (input.code !== undefined && input.actions !== undefined) {
      return "Choose code or actions.";
    }
    if (
      input.control !== undefined &&
      (input.code !== undefined ||
        input.actions !== undefined ||
        input.close !== undefined ||
        input.url !== undefined ||
        input.target !== undefined ||
        input.newTab !== undefined ||
        input.background !== undefined ||
        input.profileId !== undefined)
    ) {
      return "Pass control on its own, with an optional tabId.";
    }
    if (input.url !== undefined && input.target !== undefined) {
      return "Choose url or target.";
    }
    if (input.tabId !== undefined && input.newTab === true) {
      return "Choose tabId or newTab.";
    }
    if (
      input.actions !== undefined &&
      (input.url !== undefined ||
        input.target !== undefined ||
        input.newTab === true ||
        input.profileId !== undefined ||
        input.background !== undefined)
    ) {
      return "Snapshot actions need the tab and page that supplied the IDs.";
    }
    return true;
  }),
);
export type BrowserRunInput = typeof BrowserRunInput.Type;

const BrowserRunTool = Tool.make("browser_run", {
  description:
    "Run code or snapshot actions in the Browser panel. Pass one of code, actions, or control. A first run opens a tab. Batch navigation, actions and extraction in one call, for example await page.goto(url, {waitUntil:'domcontentloaded'}); return await page.title(). Use control for tab status/list, viewport, appearance, dialogs, uploads, drag, or recording. With no code or actions, opens or shows the tab. Use close:true to close after returning evidence.",
  parameters: BrowserRunInput,
  success: Schema.Struct({
    tabId: Schema.optional(PreviewTabId),
    value: Schema.Unknown,
    closed: Schema.optional(Schema.Boolean),
    closeError: Schema.optional(Schema.String),
    recordingId: Schema.optional(Schema.String),
  }),
  failure,
  dependencies: [
    ...dependencies,
    PreviewManager.PreviewManager,
    ServerConfig.ServerConfig,
    FileSystem.FileSystem,
  ],
})
  .annotate(Tool.Title, "Run browser workflow")
  .annotate(Tool.OpenWorld, true)
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const BrowserSnapshotTool = Tool.make("browser_snapshot", {
  description:
    "Read a compact accessibility tree in the Browser panel. Use the bracketed IDs as browser_run action IDs. Refresh after navigation or a control handoff. Works while the user drives a streamed tab.",
  parameters: Schema.Struct({
    ...tab,
    includeIframes: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({ tabId: PreviewTabId, url: Schema.String, tree: Schema.String }),
  failure,
  dependencies,
})
  .annotate(Tool.Title, "Inspect browser page")
  .annotate(Tool.OpenWorld, true)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const BrowserScreenshotTool = Tool.make("browser_screenshot", {
  description:
    "See the rendered Browser tab. Set save:true for a local PNG path. Use includeImage:true with save to get both the path and image. Works while the user drives a streamed tab.",
  parameters: Schema.Struct({
    ...tab,
    fullPage: Schema.optional(Schema.Boolean),
    save: Schema.optional(Schema.Boolean),
    includeImage: Schema.optional(Schema.Boolean),
  }).check(
    Schema.makeFilter(
      ({ save, includeImage }) =>
        save === true || includeImage !== false || "Save the screenshot or include its image.",
    ),
  ),
  success: Schema.Struct({
    tabId: PreviewTabId,
    url: Schema.String,
    screenshotPath: Schema.optional(Schema.String),
    screenshot: Schema.optional(
      Schema.Struct({
        mimeType: Schema.Literal("image/png"),
        data: Schema.String,
        width: Schema.Int,
        height: Schema.Int,
      }),
    ),
  }),
  failure: Schema.Union([failure, PreviewScreenshotSaveError]),
  dependencies: [
    ...dependencies,
    ServerConfig.ServerConfig,
    FileSystem.FileSystem,
    Path.Path,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Capture browser screenshot")
  .annotate(Tool.OpenWorld, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const BrowserToolkit = Toolkit.make(
  BrowserRunTool,
  BrowserSnapshotTool,
  BrowserScreenshotTool,
);
