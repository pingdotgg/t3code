import { BUILTIN_BROWSER_HOST_ID } from "@t3tools/contracts/externalBrowser";
import type { PreviewTabId } from "@t3tools/contracts/preview";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  type BrowserNavigationTarget,
  type PreviewAutomationActBatchStep,
  type PreviewAutomationActInput,
  PreviewAutomationActInputs,
  type PreviewAutomationAction,
  type PreviewAutomationCompactSnapshot,
  type PreviewAutomationError,
  PreviewAutomationEvaluateInput,
  PreviewAutomationNavigateInput,
  type PreviewAutomationOpenInput,
  type PreviewAutomationOperation,
  type PreviewAutomationSnapshot,
  type PreviewAutomationSnapshotMetadata,
  type PreviewAutomationStatus,
  PreviewAutomationWaitForInput,
} from "@t3tools/contracts/previewAutomation";
import type { ToolActivityIcon } from "@t3tools/contracts/providerRuntime";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  externalBrowserAccess,
  forExternalBrowser,
  isLoopbackNavigation,
  listExternalHostsFor,
  type PreviewHost,
  resolvePreviewHost,
} from "./browserHost.ts";

export class PreviewActionModifiersError extends Schema.TaggedError<PreviewActionModifiersError>()(
  "PreviewActionModifiersError",
  { action: Schema.String },
) {
  override get message(): string {
    return `${this.action} does not take modifiers; only press does.`;
  }
}

export class PreviewHandoffUnavailableError extends Schema.TaggedError<PreviewHandoffUnavailableError>()(
  "PreviewHandoffUnavailableError",
  {},
) {
  override get message(): string {
    return "handoff hands a tab to the person at the user's own browser. T3's built-in preview has no one there: ask the user in chat instead.";
  }
}

type PreviewActionError =
  | PreviewAutomationError
  | OrchestratorMcpFailure
  | PreviewActionModifiersError
  | PreviewHandoffUnavailableError
  | Schema.SchemaError;

/** What may follow an action: a look at the page, and closing the tab. */
type Finish = Pick<PreviewAutomationActInput, "snapshot" | "close">;

type OpenInput = PreviewAutomationOpenInput & {
  readonly target?: BrowserNavigationTarget | undefined;
};

type SingleAction = Omit<PreviewAutomationActInput, "action" | "actions"> & {
  readonly action: PreviewAutomationAction;
};

type WithSnapshot<Status> = Status & {
  readonly snapshot?: PreviewAutomationCompactSnapshot;
};

type RoutingError = PreviewAutomationError | OrchestratorMcpFailure;

/** What an agent does with its preview tab, in T3's own preview or the user's browser. */
export class PreviewActions extends Context.Service<
  PreviewActions,
  {
    /** The thread's tab, and the user's browsers this turn may use when there are any. */
    readonly status: (
      scope: McpInvocationContext.McpInvocationScope,
      input: { readonly tabId?: PreviewTabId | undefined },
    ) => Effect.Effect<PreviewAutomationStatus, RoutingError>;
    /** Opens a page, in the browser it names or else the thread's, which becomes its choice. */
    readonly open: (
      scope: McpInvocationContext.McpInvocationScope,
      input: OpenInput,
    ) => Effect.Effect<WithSnapshot<PreviewAutomationStatus>, RoutingError>;
    readonly navigate: (
      scope: McpInvocationContext.McpInvocationScope,
      input: PreviewAutomationNavigateInput & Pick<Finish, "snapshot">,
    ) => Effect.Effect<WithSnapshot<PreviewAutomationStatus>, RoutingError>;
    /** Runs one action, then what `snapshot` and `close` ask for unless the user has the tab. */
    readonly act: (
      scope: McpInvocationContext.McpInvocationScope,
      input: SingleAction,
    ) => Effect.Effect<Record<string, unknown>, PreviewActionError>;
    /**
     * Runs the steps in order and never fails: it stops at the first step that does, or that
     * leaves the tab with the user, and reports how far it came. Whether the thread may use the
     * browser is asked again for each step.
     */
    readonly actInOrder: (
      scope: McpInvocationContext.McpInvocationScope,
      input: Finish & {
        readonly tabId?: PreviewTabId | undefined;
        readonly actions: ReadonlyArray<PreviewAutomationActBatchStep>;
      },
    ) => Effect.Effect<Record<string, unknown>>;
  }
>()("t3/preview/PreviewActions") {}

export const websiteIcon = (pageUrl: string | null | undefined) =>
  pageUrl && /^https?:\/\//i.test(pageUrl) && pageUrl.length <= 4096
    ? { toolIcon: { _tag: "website" as const, pageUrl } }
    : {};

export const invoke = Effect.fn("PreviewToolkit.invoke")(function* <A>(
  operation: PreviewAutomationOperation,
  input: unknown,
  timeoutMs?: number,
  tabId?: PreviewTabId,
  /** Already chosen by a handler that needed it first; otherwise the thread's binding decides. */
  chosenHost?: PreviewHost,
): Effect.fn.Return<
  { result: A; toolIcon?: ToolActivityIcon },
  PreviewAutomationError | OrchestratorMcpFailure,
  | McpInvocationContext.McpInvocationContext
  | PreviewAutomationBroker.PreviewAutomationBroker
  | ServerSettings.ServerSettingsService
  | ThreadManagementService.ThreadManagementService
> {
  const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const host = chosenHost ?? (yield* resolvePreviewHost(scope, { tabId }));
  const route =
    host.kind === "external"
      ? { browserHostId: host.clientId, autoAllowOrigins: host.autoAllowOrigins }
      : {};
  let targetTabId = tabId;
  const result = yield* broker.invoke<A>({
    onTargetTab: (resolvedTabId) => {
      targetTabId = resolvedTabId;
    },
    scope,
    operation,
    input,
    ...route,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(tabId === undefined ? {} : { tabId }),
  });
  // A thread that took a handed tab goes on in that browser, unless it had chosen another.
  if (host.kind === "external" && host.handed === true) {
    yield* broker.bindThread(scope.thread.threadId, host.clientId, { ifStill: null });
  }
  if (["status", "open", "navigate", "snapshot"].includes(operation)) return { result };
  // The user's browser reports the page with each result, which saves a round trip to it.
  if (
    host.kind === "external" &&
    operation !== "evaluate" &&
    typeof result === "object" &&
    result !== null &&
    "url" in result &&
    typeof result.url === "string"
  ) {
    return { result, ...websiteIcon(result.url) };
  }
  const statusTabId =
    (operation !== "evaluate" && typeof result === "object" && result !== null
      ? (result as { tabId?: PreviewTabId }).tabId
      : undefined) ?? targetTabId;
  const page = yield* broker
    .invoke<Pick<PreviewAutomationStatus, "url">>({
      scope,
      operation: "status",
      input: { urlOnly: true },
      ...route,
      timeoutMs: 500,
      updateCurrentTab: false,
      ...(statusTabId === undefined ? {} : { tabId: statusTabId }),
    })
    .pipe(Effect.orElseSucceed(() => null));
  return { result, ...websiteIcon(page?.url) };
});

export const invokeTargeted = <A extends object>(
  operation: PreviewAutomationOperation,
  input: {
    readonly tabId?: PreviewTabId | undefined;
    readonly [key: string]: unknown;
  },
  timeoutMs?: number,
  chosenHost?: PreviewHost,
) => {
  const { tabId, ...operationInput } = input;
  return invoke<A>(operation, operationInput, timeoutMs, tabId, chosenHost).pipe(
    Effect.map(({ result, toolIcon }) => ({
      ...result,
      ...(toolIcon ? { toolIcon } : {}),
    })),
  );
};

const COMPACT_SNAPSHOT_MAX_TREE_CHARS = 14_000;
const COMPACT_SNAPSHOT_MAX_TEXT_CHARS = 6_000;
const COMPACT_SNAPSHOT_MAX_DIAGNOSTICS = 8;
const COMPACT_SNAPSHOT_MAX_DIAG_TEXT_CHARS = 240;

const buildCompactSnapshot = (
  raw: PreviewAutomationSnapshot | PreviewAutomationSnapshotMetadata,
): PreviewAutomationCompactSnapshot => {
  const rawTree =
    typeof raw.accessibilityTree === "string"
      ? raw.accessibilityTree.replace(/ \[cursor=pointer\]/g, "").trim()
      : "";
  const hasTree = rawTree.length > 0;
  let truncated = false;
  const accessibilityTree = hasTree
    ? rawTree.length > COMPACT_SNAPSHOT_MAX_TREE_CHARS
      ? ((truncated = true), rawTree.slice(0, COMPACT_SNAPSHOT_MAX_TREE_CHARS))
      : rawTree
    : undefined;
  const visibleText = !hasTree
    ? raw.visibleText.length > COMPACT_SNAPSHOT_MAX_TEXT_CHARS
      ? ((truncated = true), raw.visibleText.slice(0, COMPACT_SNAPSHOT_MAX_TEXT_CHARS))
      : raw.visibleText
    : undefined;
  const consoleErrors = raw.consoleEntries
    .filter((entry) => entry.level === "error" || entry.level === "warning")
    .slice(-COMPACT_SNAPSHOT_MAX_DIAGNOSTICS)
    .map((entry) => ({
      ...entry,
      text:
        entry.text.length > COMPACT_SNAPSHOT_MAX_DIAG_TEXT_CHARS
          ? entry.text.slice(0, COMPACT_SNAPSHOT_MAX_DIAG_TEXT_CHARS)
          : entry.text,
    }));
  const failedRequests = raw.networkEntries
    .filter((entry) => entry.failed || (entry.status !== null && entry.status >= 400))
    .slice(-COMPACT_SNAPSHOT_MAX_DIAGNOSTICS);

  return {
    url: raw.url,
    title: raw.title,
    loading: raw.loading,
    ...(raw.loadError !== undefined ? { loadError: raw.loadError } : {}),
    ...(accessibilityTree !== undefined ? { accessibilityTree } : {}),
    ...(visibleText !== undefined ? { visibleText } : {}),
    ...(consoleErrors.length > 0 ? { consoleErrors } : {}),
    ...(failedRequests.length > 0 ? { failedRequests } : {}),
    ...(truncated ? { truncated: true } : {}),
  };
};

const captureCompactSnapshot = Effect.fn("PreviewToolkit.captureCompactSnapshot")(
  function* (tabId: PreviewTabId | undefined, chosenHost?: PreviewHost) {
    const readOnce = () =>
      invokeTargeted<PreviewAutomationSnapshot | PreviewAutomationSnapshotMetadata>(
        "snapshot",
        {
          ...(tabId !== undefined ? { tabId } : {}),
          pixelsRequired: false,
        },
        undefined,
        chosenHost,
      );
    let raw = yield* readOnce();
    if (raw.loading) {
      yield* Effect.sleep(Duration.millis(150));
      raw = yield* readOnce().pipe(Effect.orElseSucceed(() => raw));
    }
    return buildCompactSnapshot(raw);
  },
  Effect.orElseSucceed((): PreviewAutomationCompactSnapshot => ({
    url: "",
    title: "",
    loading: false,
  })),
);

const navigateTab = Effect.fn("PreviewActions.navigateTab")(function* (
  input: PreviewAutomationNavigateInput,
) {
  const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
  const host = yield* resolvePreviewHost(scope, {
    tabId: input.tabId,
    loopback: isLoopbackNavigation(input),
  });
  return yield* invokeTargeted<PreviewAutomationStatus>(
    "navigate",
    host.kind === "external" ? forExternalBrowser(input) : input,
    input.timeoutMs,
    host,
  );
});

/**
 * Whether a preview the agent
 * said nothing about surfaces is the user's `browserAutoShowFloatingPreview`
 * preference, which is desktop-local and unreadable from here — filling in
 * `true` would silently override it for every `preview_open`.
 */
function normalizePreviewOpenInput(input: PreviewAutomationOpenInput): PreviewAutomationOpenInput {
  const open = input.open ?? input.show;
  return {
    ...input,
    ...(open === undefined ? {} : { open, show: open }),
    reuseExistingTab: input.reuseExistingTab ?? true,
  };
}

const BATCH_EVALUATE_MAX_BYTES = 16_384;

const boundEvaluateValue = (value: unknown): unknown => {
  if (value === undefined) return null;
  try {
    const serialized = JSON.stringify(value);
    if (
      serialized !== undefined &&
      Buffer.byteLength(serialized, "utf8") > BATCH_EVALUATE_MAX_BYTES
    ) {
      return `${serialized.slice(0, 4_000)}… (truncated)`;
    }
    return value;
  } catch {
    return String(value);
  }
};

const decodeActInput = Record.map(PreviewAutomationActInputs, (schema) =>
  Schema.decodeUnknownEffect(schema),
);
const decodeNavigateInput = Schema.decodeUnknownEffect(PreviewAutomationNavigateInput);
const decodeWaitForInput = Schema.decodeUnknownEffect(PreviewAutomationWaitForInput);
const decodeEvaluateInput = Schema.decodeUnknownEffect(PreviewAutomationEvaluateInput);

// How long one call waits for the user. An agent whose call ends first calls again.
const HANDOFF_WAIT_MS = 120_000;
const HANDOFF_PENDING =
  "The user has not handed the tab back yet. Repeat the handoff to keep waiting.";

const invokeAction = Effect.fn("PreviewActions.invokeAction")(function* (
  action: PreviewAutomationAction,
  input: Omit<PreviewAutomationActBatchStep, "action"> & {
    readonly tabId?: PreviewTabId | undefined;
  },
) {
  // The flat schema offers modifiers to every action; decoding would silently drop them.
  if (
    input.modifiers !== undefined &&
    !("modifiers" in PreviewAutomationActInputs[action].fields)
  ) {
    return yield* new PreviewActionModifiersError({ action });
  }
  const decoded = yield* decodeActInput[action](input);
  if (action === "handoff") {
    const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
    const host = yield* resolvePreviewHost(scope, { tabId: decoded.tabId });
    if (host.kind !== "external") {
      return yield* new PreviewHandoffUnavailableError();
    }
    return yield* invokeTargeted<Record<string, unknown>>(action, decoded, HANDOFF_WAIT_MS, host);
  }
  return yield* invokeTargeted<Record<string, unknown>>(
    action,
    decoded,
    "timeoutMs" in decoded ? decoded.timeoutMs : undefined,
  );
});

const runBatchStep = Effect.fn("PreviewActions.runBatchStep")(function* (
  { action, ...fields }: PreviewAutomationActBatchStep,
  tabId: PreviewTabId | undefined,
  index: number,
) {
  const input = { ...fields, ...(tabId === undefined ? {} : { tabId }) };
  switch (action) {
    case "navigate": {
      const decoded = yield* decodeNavigateInput(input);
      const { toolIcon } = yield* navigateTab(decoded);
      return { toolIcon };
    }
    case "waitFor": {
      const decoded = yield* decodeWaitForInput(input);
      const { toolIcon } = yield* invokeTargeted<object>("waitFor", decoded, decoded.timeoutMs);
      return { toolIcon };
    }
    case "evaluate": {
      const { tabId: target, ...body } = yield* decodeEvaluateInput(input);
      const { result, toolIcon } = yield* invoke<unknown>("evaluate", body, undefined, target);
      return { toolIcon, entry: { index, action, value: boundEvaluateValue(result) } };
    }
    default: {
      const result = yield* invokeAction(action, input);
      const { toolIcon } = result;
      if (action === "select") {
        const selectedValues = result.selected ?? result.selectedValues;
        if (selectedValues !== undefined)
          return { toolIcon, entry: { index, action, selectedValues } };
      }
      if (action === "handoff") {
        const { toolIcon: _toolIcon, ...handoff } = result;
        return {
          toolIcon,
          entry: { index, action, ...handoff },
          waiting: handoff.resumed !== true,
        };
      }
      return { toolIcon };
    }
  }
});

const finishAct = Effect.fn("PreviewActions.finishAct")(function* (
  tabId: PreviewTabId | undefined,
  snapshot: boolean | undefined,
  close: boolean | undefined,
) {
  const compact = snapshot ? yield* captureCompactSnapshot(tabId) : undefined;
  const closed =
    close &&
    (yield* invokeTargeted<object>("close", tabId === undefined ? {} : { tabId }).pipe(
      Effect.isSuccess,
    ));
  return {
    ...(compact ? { snapshot: compact } : {}),
    ...(closed ? { closed: true } : {}),
  };
});

const make = Effect.gen(function* () {
  const services = yield* Effect.context<
    | PreviewAutomationBroker.PreviewAutomationBroker
    | ServerSettings.ServerSettingsService
    | ThreadManagementService.ThreadManagementService
  >();
  const settings = yield* ServerSettings.ServerSettingsService;
  const provideCaller = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    scope: McpInvocationContext.McpInvocationScope,
  ) =>
    effect.pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provide(services),
    );

  const status: PreviewActions["Service"]["status"] = Effect.fn("PreviewActions.status")(function* (
    _scope,
    input,
  ) {
    const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
    // Routing the call and listing the browsers ask the same question of the thread.
    const access = yield* Effect.cached(externalBrowserAccess(scope));
    const host = yield* resolvePreviewHost(scope, { tabId: input.tabId, access });
    const current = yield* invokeTargeted<PreviewAutomationStatus>(
      "status",
      input,
      undefined,
      host,
    );
    const externalHosts = yield* listExternalHostsFor(scope, access);
    return externalHosts.length === 0 ? current : { ...current, externalHosts };
  }, provideCaller);

  const open: PreviewActions["Service"]["open"] = Effect.fn("PreviewActions.open")(function* (
    _scope,
    { target, url, browserHostId, snapshot, ...input },
  ) {
    const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
    const prefer = yield* settings.getSettings.pipe(
      Effect.map((current) => current.preferExternalBrowser),
      Effect.orElseSucceed(() => false),
    );
    // Models often pass a dev server as both `url` and `target`; the target knows the environment.
    const page: Parameters<typeof isLoopbackNavigation>[0] =
      target === undefined ? { url } : { target };
    const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const bound = yield* broker.getThreadBinding(scope.thread.threadId);
    const host = yield* resolvePreviewHost(scope, {
      tabId: input.tabId,
      browserHostId,
      loopback: isLoopbackNavigation(page),
      prefer,
    });
    const first = host.kind === "external" ? forExternalBrowser(page) : page;
    const opened = yield* invokeTargeted<PreviewAutomationStatus>(
      "open",
      normalizePreviewOpenInput(first.url === undefined ? input : { ...input, url: first.url }),
      undefined,
      host,
    );
    // Being sent to the user's browser, or naming the built-in preview in a turn that could
    // have used it, is the thread's choice from here on, unless the user chose while it opened.
    const choice =
      host.kind === "external"
        ? host.clientId
        : host.chosen === true
          ? BUILTIN_BROWSER_HOST_ID
          : undefined;
    if (choice !== undefined) {
      yield* broker.bindThread(scope.thread.threadId, choice, { ifStill: bound });
    }
    const current =
      first.target === undefined || opened.tabId === null
        ? opened
        : yield* invokeTargeted<PreviewAutomationStatus>(
            "navigate",
            {
              target: first.target,
              tabId: opened.tabId,
              ...((input.open ?? input.show) === true
                ? { [PreviewAutomationBroker.explicitReveal]: true }
                : {}),
            },
            undefined,
            host,
          );
    if (snapshot !== true || current.tabId === null) return current;
    return { ...current, snapshot: yield* captureCompactSnapshot(current.tabId, host) };
  }, provideCaller);

  const navigate: PreviewActions["Service"]["navigate"] = Effect.fn("PreviewActions.navigate")(
    function* (_scope, { snapshot, ...input }) {
      const current = yield* navigateTab(input);
      if (snapshot !== true) return current;
      return {
        ...current,
        snapshot: yield* captureCompactSnapshot(current.tabId ?? input.tabId),
      };
    },
    provideCaller,
  );

  const act: PreviewActions["Service"]["act"] = Effect.fn("PreviewActions.act")(function* (
    _scope,
    { action, snapshot, close, ...input },
  ) {
    const result = yield* invokeAction(action, input);
    // The user still has the tab, so it is neither read nor closed.
    if (action === "handoff" && result.resumed !== true) return result;
    return { ...result, ...(yield* finishAct(input.tabId, snapshot, close)) };
  }, provideCaller);

  const actInOrder: PreviewActions["Service"]["actInOrder"] = Effect.fn(
    "PreviewActions.actInOrder",
  )(function* (_scope, { tabId, actions, snapshot, close }) {
    const results: unknown[] = [];
    let toolIcon: ToolActivityIcon | undefined;
    const progress = (completedCount: number) => ({
      completedCount,
      ...(results.length > 0 ? { results } : {}),
      ...(toolIcon ? { toolIcon } : {}),
    });
    for (const [index, step] of actions.entries()) {
      const outcome = yield* Effect.result(runBatchStep(step, tabId, index));
      if (Result.isFailure(outcome)) {
        return {
          ok: false,
          ...progress(index),
          failedIndex: index,
          failedAction: step.action,
          error: outcome.failure.message,
          ...(yield* finishAct(tabId, snapshot, false)),
        };
      }
      const value = outcome.success;
      toolIcon = value.toolIcon ?? toolIcon;
      if ("entry" in value) results.push(value.entry);
      if ("waiting" in value && value.waiting) {
        return {
          ok: false,
          ...progress(index),
          failedIndex: index,
          failedAction: step.action,
          error: HANDOFF_PENDING,
        };
      }
    }
    return {
      ok: true,
      ...progress(actions.length),
      ...(yield* finishAct(tabId, snapshot, close)),
    };
  }, provideCaller);

  return PreviewActions.of({ status, open, navigate, act, actInOrder });
});

export const layer = Layer.effect(PreviewActions, make);
