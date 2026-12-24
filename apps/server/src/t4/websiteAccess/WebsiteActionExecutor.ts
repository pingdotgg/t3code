import type {
  PreviewAutomationError,
  PreviewAutomationSelectResult,
  PreviewAutomationSnapshotMetadata,
  PreviewAutomationStatus,
} from "@t3tools/contracts/previewAutomation";
import type { PreviewTabId } from "@t3tools/contracts/preview";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type WebsiteAction,
  WebsiteActionKind,
  type WebsiteCallerContext,
  type WebsiteGrant,
  type WebsiteHumanTakeoverKind,
  type WebsiteOrigin,
  type WebsiteUrl,
} from "@t3tools/contracts/websiteAccess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as PreviewAutomationBroker from "../../mcp/PreviewAutomationBroker.ts";

export class WebsiteActionExecutionError extends Schema.TaggedError<WebsiteActionExecutionError>()(
  "WebsiteActionExecutionError",
  {
    operation: WebsiteActionKind,
    reason: Schema.Literals(["host_unavailable", "navigation_failed", "action_failed", "timeout"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Website action "${this.operation}" failed (${this.reason}).`;
  }
}

export interface WebsiteExecutorActionRequest {
  readonly grant: WebsiteGrant;
  readonly caller: WebsiteCallerContext;
  readonly action: WebsiteAction;
  readonly targetUrl: WebsiteUrl;
  readonly allowedOrigins: ReadonlyArray<WebsiteOrigin>;
}

export interface WebsiteExecutorActionOutput {
  readonly finalUrl: string;
  readonly redirectChain?: ReadonlyArray<string>;
  readonly popupUrls?: ReadonlyArray<string>;
  readonly title: string | null;
  readonly text?: string;
  readonly accessibilityTree?: string;
  readonly selected?: ReadonlyArray<string>;
  readonly data?: unknown;
  readonly humanTakeoverDetected?: {
    readonly kind: WebsiteHumanTakeoverKind;
    readonly reason: string;
  };
}

export class WebsiteActionExecutor extends Context.Service<
  WebsiteActionExecutor,
  {
    readonly currentUrl: (input: {
      readonly grant: WebsiteGrant;
      readonly caller: WebsiteCallerContext;
    }) => Effect.Effect<Option.Option<string>, WebsiteActionExecutionError>;
    readonly execute: (
      request: WebsiteExecutorActionRequest,
    ) => Effect.Effect<WebsiteExecutorActionOutput, WebsiteActionExecutionError>;
  }
>()("t3/t4/websiteAccess/WebsiteActionExecutor") {}

const classifyBrokerError = (
  operation: WebsiteActionKind,
  error: PreviewAutomationError,
): WebsiteActionExecutionError => {
  switch (error._tag) {
    case "PreviewAutomationNoAvailableHostError":
    case "PreviewAutomationRemoteUnavailableError":
    case "PreviewAutomationUnavailableError":
    case "PreviewAutomationClientDisconnectedError":
      return new WebsiteActionExecutionError({
        operation,
        reason: "host_unavailable",
        cause: error,
      });
    case "PreviewAutomationTimeoutError":
      return new WebsiteActionExecutionError({
        operation,
        reason: "timeout",
        cause: error,
      });
    default:
      return new WebsiteActionExecutionError({
        operation,
        reason: "action_failed",
        cause: error,
      });
  }
};

const selectorFields = (action: WebsiteAction): { locator?: string; selector?: string } => {
  if (action.locator !== undefined) return { locator: action.locator };
  if (action.selector !== undefined) return { selector: action.selector };
  if (action.target !== undefined) return { locator: action.target };
  return {};
};

const stringifyAccessibilityTree = (tree: unknown): string | undefined => {
  if (tree === undefined || tree === null) return undefined;
  return typeof tree === "string" ? tree : JSON.stringify(tree);
};

const popupUrlsForTab = (
  status: PreviewAutomationStatus,
  ownerTabId: PreviewTabId | undefined,
): ReadonlyArray<string> => {
  if (ownerTabId === undefined || status.tabs === undefined) return [];
  const urls: string[] = [];
  for (const tab of status.tabs) {
    if (tab.openerTabId === ownerTabId && tab.url !== null && tab.url.length > 0) {
      urls.push(tab.url);
    }
  }
  return urls;
};

const makePreviewBrokerExecutor = Effect.gen(function* () {
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  // Tracks the active preview tab per grant so repeated actions reuse the signed-in session.
  const grantTabs = yield* Ref.make(new Map<string, PreviewTabId>());

  const buildScope = Effect.fn("WebsiteActionExecutor.buildScope")(function* (
    grant: WebsiteGrant,
    caller: WebsiteCallerContext,
  ): Effect.fn.Return<McpInvocationContext.McpThreadInvocationScope> {
    const environmentId = yield* environment.getEnvironmentId;
    const threadId = ThreadId.make(caller.threadId ?? `t4-website:${grant.id}`);
    return {
      environmentId,
      capabilities: new Set(["preview"]),
      issuedAt: 0,
      requestNamespace: `t4-website:${grant.id}`,
      thread: {
        threadId,
        providerSessionId: `t4-website:${grant.id}:${caller.agentId}`,
        providerInstanceId: ProviderInstanceId.make(caller.agentId),
      },
      client: undefined,
    };
  });

  const currentUrl: WebsiteActionExecutor["Service"]["currentUrl"] = Effect.fn(
    "WebsiteActionExecutor.currentUrl",
  )(function* ({ grant, caller }) {
    const tabId = (yield* Ref.get(grantTabs)).get(grant.id);
    if (tabId === undefined) return Option.none();
    const scope = yield* buildScope(grant, caller);
    const status = yield* broker
      .invoke<PreviewAutomationStatus>({
        scope,
        operation: "status",
        input: {},
        tabId,
        updateCurrentTab: false,
      })
      .pipe(Effect.option);
    if (Option.isNone(status) || status.value.url === null) {
      return Option.none();
    }
    return Option.some(status.value.url);
  });

  const ensureTab = Effect.fn("WebsiteActionExecutor.ensureTab")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    request: WebsiteExecutorActionRequest,
  ) {
    const existingTabId = (yield* Ref.get(grantTabs)).get(request.grant.id);
    if (existingTabId !== undefined) {
      const existingStatus = yield* broker
        .invoke<PreviewAutomationStatus>({
          scope,
          operation: "status",
          input: {},
          tabId: existingTabId,
          updateCurrentTab: false,
        })
        .pipe(Effect.option);
      if (Option.isSome(existingStatus) && existingStatus.value.tabId !== null) {
        if (request.action.url !== undefined && existingStatus.value.url !== request.targetUrl) {
          const navigated = yield* broker
            .invoke<PreviewAutomationStatus>({
              scope,
              operation: "navigate",
              input: { url: request.targetUrl },
              tabId: existingTabId,
              ...(request.action.timeoutMs === undefined
                ? {}
                : { timeoutMs: request.action.timeoutMs }),
            })
            .pipe(Effect.mapError((error) => classifyBrokerError(request.action.action, error)));
          return { tabId: existingTabId, status: navigated };
        }
        return { tabId: existingTabId, status: existingStatus.value };
      }
    }

    const opened = yield* broker
      .invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: {
          url: request.targetUrl,
          open: false,
          reuseExistingTab: false,
          profileId: request.grant.browserProfileId,
        },
        ...(request.action.timeoutMs === undefined ? {} : { timeoutMs: request.action.timeoutMs }),
      })
      .pipe(Effect.mapError((error) => classifyBrokerError(request.action.action, error)));
    if (opened.tabId !== null) {
      yield* Ref.update(grantTabs, (tabs) => {
        const next = new Map(tabs);
        next.set(request.grant.id, opened.tabId!);
        return next;
      });
    }
    return { tabId: opened.tabId ?? undefined, status: opened };
  });

  const execute: WebsiteActionExecutor["Service"]["execute"] = Effect.fn(
    "WebsiteActionExecutor.execute",
  )(function* (request) {
    const scope = yield* buildScope(request.grant, request.caller);
    const { tabId, status: initialStatus } = yield* ensureTab(scope, request);
    const { action } = request;
    const timeoutOpt = action.timeoutMs === undefined ? {} : { timeoutMs: action.timeoutMs };
    const tabOpt = tabId === undefined ? {} : { tabId };

    let selected: ReadonlyArray<string> | undefined;
    let text: string | undefined;
    let accessibilityTree: string | undefined;
    let title: string | null = initialStatus.title;
    let finalUrl = initialStatus.url ?? request.targetUrl;

    switch (action.action) {
      case "snapshot":
      case "read": {
        const snapshot = yield* broker
          .invoke<PreviewAutomationSnapshotMetadata>({
            scope,
            operation: "snapshot",
            input: { pixelsRequired: false },
            ...tabOpt,
            ...timeoutOpt,
          })
          .pipe(Effect.mapError((error) => classifyBrokerError(action.action, error)));
        finalUrl = snapshot.url;
        title = snapshot.title;
        text = snapshot.visibleText;
        if (action.action === "snapshot") {
          accessibilityTree = stringifyAccessibilityTree(snapshot.accessibilityTree);
        }
        break;
      }
      case "click": {
        yield* broker
          .invoke({
            scope,
            operation: "click",
            input: { ...selectorFields(action), ...timeoutOpt },
            ...tabOpt,
            ...timeoutOpt,
          })
          .pipe(Effect.mapError((error) => classifyBrokerError(action.action, error)));
        break;
      }
      case "fill": {
        yield* broker
          .invoke({
            scope,
            operation: "type",
            input: {
              ...selectorFields(action),
              text: action.value ?? "",
              clear: action.clear ?? true,
              ...timeoutOpt,
            },
            ...tabOpt,
            ...timeoutOpt,
          })
          .pipe(Effect.mapError((error) => classifyBrokerError(action.action, error)));
        break;
      }
      case "select": {
        const result = yield* broker
          .invoke<PreviewAutomationSelectResult>({
            scope,
            operation: "select",
            input: {
              ...selectorFields(action),
              values: action.values ?? [],
              ...timeoutOpt,
            },
            ...tabOpt,
            ...timeoutOpt,
          })
          .pipe(Effect.mapError((error) => classifyBrokerError(action.action, error)));
        selected = result.selected;
        break;
      }
      case "submit": {
        const target = selectorFields(action);
        if (target.locator !== undefined || target.selector !== undefined) {
          yield* broker
            .invoke({
              scope,
              operation: "click",
              input: { ...target, ...timeoutOpt },
              ...tabOpt,
              ...timeoutOpt,
            })
            .pipe(Effect.mapError((error) => classifyBrokerError(action.action, error)));
        } else {
          yield* broker
            .invoke({
              scope,
              operation: "press",
              input: { key: "Enter" },
              ...tabOpt,
              ...timeoutOpt,
            })
            .pipe(Effect.mapError((error) => classifyBrokerError(action.action, error)));
        }
        break;
      }
      case "scroll": {
        yield* broker
          .invoke({
            scope,
            operation: "scroll",
            input: {
              ...selectorFields(action),
              deltaX: action.deltaX ?? 0,
              deltaY: action.deltaY ?? 400,
            },
            ...tabOpt,
            ...timeoutOpt,
          })
          .pipe(Effect.mapError((error) => classifyBrokerError(action.action, error)));
        break;
      }
      case "wait": {
        yield* broker
          .invoke({
            scope,
            operation: "waitFor",
            input: {
              ...selectorFields(action),
              ...(action.text === undefined ? {} : { text: action.text }),
              ...timeoutOpt,
            },
            ...tabOpt,
            ...timeoutOpt,
          })
          .pipe(Effect.mapError((error) => classifyBrokerError(action.action, error)));
        break;
      }
      case "request-human-takeover":
        break;
    }

    const postStatus = yield* broker
      .invoke<PreviewAutomationStatus>({
        scope,
        operation: "status",
        input: {},
        ...tabOpt,
        updateCurrentTab: false,
      })
      .pipe(Effect.orElseSucceed(() => initialStatus));

    finalUrl = postStatus.url ?? finalUrl;
    title = postStatus.title ?? title;
    const popupUrls = popupUrlsForTab(postStatus, tabId);

    return {
      finalUrl,
      ...(popupUrls.length > 0 ? { popupUrls } : {}),
      title,
      ...(text === undefined ? {} : { text }),
      ...(accessibilityTree === undefined ? {} : { accessibilityTree }),
      ...(selected === undefined ? {} : { selected }),
    } satisfies WebsiteExecutorActionOutput;
  });

  return WebsiteActionExecutor.of({ currentUrl, execute });
});

export const layerPreviewBroker = Layer.effect(WebsiteActionExecutor, makePreviewBrokerExecutor);
