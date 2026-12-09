import {
  type ChromeAction,
  ChromeActInputStrict,
  type ChromeActRead,
  type ChromeActResult,
  type ChromePageRead,
  type ChromeSnapshotResult,
  ChromeExtensionError,
  type ChromeExtensionOperation,
  type ChromeProfile,
  type ChromeProfileStatus,
  type ChromeRequestThread,
  type ChromeStatus,
  type ChromeTab,
  type ChromeTabId,
  type ChromeTabInspection,
  OrchestratorMcpFailure,
  PROVIDER_DISPLAY_NAMES,
  type ProviderDriverKind,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ChromeExtensionBroker from "../../../chromeExtension/ChromeExtensionBroker.ts";
import {
  authorizeChromeSite,
  exactAllowedOrigins,
  siteOrigin,
} from "../../../chromeExtension/ChromeSitePolicy.ts";
import { AgentControl } from "../../../agentControl/AgentControl.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import type { TreeBaselines, TreeView } from "../../TreeBaselines.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { ChromeSnapshotToolkit, ChromeStandardToolkit, type ChromeToolkit } from "./tools.ts";

const PAGE_LOAD_TIMEOUT_MS = 30_000;
const LOOPBACK_HOST = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?(?:[/?#]|$)/i;

/** Accepts the bare hosts agents write; refuses every scheme but http(s). */
export function normalizeChromeUrl(raw: string): string | undefined {
  const candidate = /^https?:\/\//i.test(raw)
    ? raw
    : raw.includes("://")
      ? undefined
      : `${LOOPBACK_HOST.test(raw) ? "http" : "https"}://${raw}`;
  if (candidate === undefined) return undefined;
  try {
    const url = new URL(candidate);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

const decodeActInput = Schema.decodeUnknownEffect(ChromeActInputStrict);
const isChromeExtensionError = Schema.is(ChromeExtensionError);

const invalidUrl = (url: string) =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: `Not an http(s) URL: ${url.slice(0, 200)}`,
  });

const threadTabKey = (scope: McpInvocationContext.McpThreadInvocationScope) =>
  `${scope.environmentId}\u0000${scope.thread.providerSessionId}\u0000${scope.thread.threadId}`;

const session = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.requireThreadMcpCapability("chrome");
  const broker = yield* ChromeExtensionBroker.ChromeExtensionBroker;
  return { broker, key: threadTabKey(scope) };
});

const agentName = (scope: McpInvocationContext.McpThreadInvocationScope) => {
  const instanceId: string = scope.thread.providerInstanceId;
  return PROVIDER_DISPLAY_NAMES[instanceId as ProviderDriverKind] ?? "this agent";
};

/** Holds the call until the user allows the agent on `origin`; approvals last the agent session. */
const approveSite = Effect.fn("ChromeToolkit.approveSite")(function* (
  operation: ChromeExtensionOperation,
  origin: string,
  shared = false,
) {
  const scope = yield* McpInvocationContext.requireThreadMcpCapability("chrome");
  const verdict = yield* authorizeChromeSite({
    operation,
    origin,
    session: threadTabKey(scope),
    agent: agentName(scope),
    shared,
    ask: ({ message, state, always }) =>
      McpClientInput.askApproval({ key: "chrome-site", state, message, always }),
  });
  if (verdict === "asked") {
    // Never read: McpHttpServer answers this call with the question instead.
    return yield* new ChromeExtensionError({
      operation,
      reason: "failed",
      detail: "Waiting for the user's approval.",
    });
  }
});

/** The sites a request may stay on: the one allowed now, and the user's always-allowed ones. */
const allowedSites = Effect.fn("ChromeToolkit.allowedSites")(function* (origin?: string) {
  const settings = yield* ServerSettingsService;
  const always = yield* settings.getSettings.pipe(
    Effect.map(exactAllowedOrigins),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  );
  return origin === undefined ? [...always] : [...new Set([origin, ...always])];
});

const MAX_PARENT_HOPS = 8;

export interface ChromeChatLink {
  readonly id: string;
  readonly title: string;
  /** The parent a subagent works for; null for a chat of its own. */
  readonly parentId: string | null;
}

/** The chat whose tab group a thread works in: a subagent works in its parent's, all the way up. */
export const owningChat = Effect.fn("ChromeToolkit.owningChat")(function* (
  threadId: string,
  lookup: (threadId: string) => Effect.Effect<ChromeChatLink | null>,
) {
  const own = yield* lookup(threadId);
  if (own === null) return { id: threadId, title: "" } satisfies ChromeRequestThread;
  let chat: ChromeChatLink = own;
  for (let hops = 0; hops < MAX_PARENT_HOPS; hops++) {
    const parentId = chat.parentId;
    if (parentId === null) break;
    const parent: ChromeChatLink | null = yield* lookup(parentId);
    if (parent === null) break;
    chat = parent;
  }
  return { id: chat.id, title: chat.title } satisfies ChromeRequestThread;
});

/**
 * Sent with every request; the extension lets a chat use only its own group and shared tabs.
 * Without a thread it falls back to no chat, which reaches only tabs shared with every chat.
 */
const callerChat = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.requireThreadMcpCapability("chrome");
  const threads = yield* ThreadManagementService.ThreadManagementService;
  return yield* owningChat(scope.thread.threadId, (threadId) =>
    threads.getThreadShell(ThreadId.make(threadId)).pipe(
      Effect.map((shell) =>
        shell === null
          ? null
          : {
              id: shell.id,
              title: shell.title,
              parentId:
                shell.lineage.relationshipToParent === "subagent"
                  ? shell.lineage.parentThreadId
                  : null,
            },
      ),
      Effect.orElseSucceed(() => null),
    ),
  );
}).pipe(Effect.orElseSucceed((): ChromeRequestThread => ({ id: "", title: "" })));

const profileOf = (target: ChromeExtensionBroker.ChromeProfileTarget): ChromeProfile => ({
  profile: target.profile,
  ...(target.email === undefined ? {} : { email: target.email }),
  browser: target.browser,
});

/** Every request but status acts in the user's Chrome, so it shows in the indicator and stops with it. */
const invokeTracked = Effect.fn("ChromeToolkit.invokeTracked")(function* <A>(
  broker: ChromeExtensionBroker.ChromeExtensionBroker["Service"],
  request: ChromeExtensionBroker.ChromeExtensionInvokeInput,
) {
  const agentControl = yield* AgentControl;
  const thread = yield* callerChat;
  return yield* agentControl.track(
    { kind: "chrome", name: request.target.profile },
    broker.invoke<A>({ ...request, input: { ...(request.input as object), thread } }),
    new ChromeExtensionError({ operation: request.operation, reason: "stopped" }),
  );
});

/** A thread's current tab is kept per profile, so switching profiles never reuses another's tab. */
const profileTabKey = (threadKey: string, target: ChromeExtensionBroker.ChromeProfileTarget) =>
  `${threadKey}\u0000${target.key}`;

const resolveProfile = Effect.fn("ChromeToolkit.resolveProfile")(function* (
  operation: ChromeExtensionOperation,
  profile: string | undefined,
) {
  const { broker, key } = yield* session;
  const target = yield* broker.resolveProfile(operation, profile);
  const tabKey = profileTabKey(key, target);
  return { broker, key: tabKey, target, current: yield* broker.currentTab(tabKey) };
});

const resolveTab = Effect.fn("ChromeToolkit.resolveTab")(function* (
  operation: ChromeExtensionOperation,
  profile: string | undefined,
  tabId: ChromeTabId | undefined,
) {
  const { broker, key, target, current } = yield* resolveProfile(operation, profile);
  const tab = tabId ?? current?.tabId;
  if (tab === undefined) return yield* new ChromeExtensionError({ operation, reason: "no_tab" });
  return { broker, key, target, tabId: tab };
});

const forgetIfCurrent = Effect.fn("ChromeToolkit.forgetIfCurrent")(function* (
  key: string,
  profileKey: string,
  tabId: ChromeTabId,
) {
  const broker = yield* ChromeExtensionBroker.ChromeExtensionBroker;
  const current = yield* broker.currentTab(key);
  if (current?.profileKey === profileKey && current.tabId === tabId) {
    yield* broker.setCurrentTab(key, undefined);
  }
});

/** Runs an operation on one tab and keeps it as the thread's current tab. */
const onTab = <A extends object>(
  operation: ChromeExtensionOperation,
  where: { readonly profile?: string | undefined; readonly tabId?: ChromeTabId | undefined },
  input: object,
  timeoutMs?: number,
) =>
  invokeOnTab<A>(operation, where, input, timeoutMs === undefined ? {} : { timeoutMs }).pipe(
    Effect.map(({ resolved, result }) => ({ ...result, ...profileOf(resolved.target) })),
  );

const MAX_FILE_BYTES = 50 * 1024 * 1024;
const FILE_TIMEOUT_MS = 60_000;
const IMAGE_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};
let blobSequence = 0;

const invalidRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: message.slice(0, 500) });

/** A file the user can read, by absolute path; Chrome runs on this computer and reads it too. */
const readableFile = Effect.fn("ChromeToolkit.readableFile")(function* (filePath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!path.isAbsolute(filePath)) return yield* invalidRequest(`Not an absolute path: ${filePath}`);
  const unreadable = () => invalidRequest(`Cannot read ${filePath}.`);
  const info = yield* fileSystem.stat(filePath).pipe(Effect.mapError(unreadable));
  if (info.type !== "File") return yield* invalidRequest(`Not a file: ${filePath}`);
  yield* fileSystem.access(filePath, { readable: true }).pipe(Effect.mapError(unreadable));
  return { path: filePath, size: Number(info.size) };
});

const tooLarge = () => invalidRequest("Files over 50 MB in total cannot be sent to Chrome.");

const DEFAULT_ACT_TIMEOUT_MS = 15_000;
// The extension waits up to 5 seconds for the page to settle before it reads the tree.
const SETTLE_TIMEOUT_MS = 6_000;

/** Checks the files uploads and pastes name; pasted images travel to Chrome in pieces. */
const prepareActions = Effect.fn("ChromeToolkit.prepareActions")(function* (
  actions: ReadonlyArray<ChromeAction>,
) {
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const prepared: object[] = [];
  const blobs: ChromeExtensionBroker.ChromeExtensionBlob[] = [];
  let bytes = 0;
  let usesFiles = false;
  let holdMs = 0;
  for (const action of actions) {
    holdMs += (action.duration ?? 0) * 1000 * (action.clickCount ?? 1);
    if (action.action === "upload") {
      const files = yield* Effect.forEach(action.files ?? [], readableFile);
      bytes += files.reduce((total, file) => total + file.size, 0);
      usesFiles = true;
      prepared.push(action);
      continue;
    }
    if (action.action !== "paste" || action.imagePath === undefined) {
      prepared.push(action);
      continue;
    }
    const mimeType = IMAGE_TYPES[path.extname(action.imagePath).toLowerCase()];
    if (mimeType === undefined) {
      return yield* invalidRequest("imagePath must be a PNG, JPEG, GIF or WebP file.");
    }
    const image = yield* readableFile(action.imagePath);
    bytes += image.size;
    if (bytes > MAX_FILE_BYTES) return yield* tooLarge();
    const id = `blob-${++blobSequence}`;
    blobs.push({
      id,
      bytes: yield* fileSystem
        .readFile(image.path)
        .pipe(Effect.mapError(() => invalidRequest(`Cannot read ${image.path}.`))),
    });
    const { imagePath: _imagePath, ...rest } = action;
    prepared.push({ ...rest, image: { blob: id, name: path.basename(image.path), mimeType } });
    usesFiles = true;
  }
  if (bytes > MAX_FILE_BYTES) return yield* tooLarge();
  return {
    actions: prepared,
    blobs: blobs.length === 0 ? undefined : blobs,
    timeoutMs: (usesFiles ? FILE_TIMEOUT_MS : DEFAULT_ACT_TIMEOUT_MS) + SETTLE_TIMEOUT_MS + holdMs,
  };
});

/** A tab as a tree target; every thread's baseline of it goes when the tab closes. */
const chromeTreeTarget = (profileKey: string, tabId: ChromeTabId) => `${profileKey}\u0000${tabId}`;

/** The reader's view of a page read: its first read of the tab whole, later ones as changes. */
export const viewPage = (
  readTree: TreeBaselines["read"],
  reader: string,
  profileKey: string,
  page: ChromePageRead,
  full: boolean,
): Effect.Effect<Partial<TreeView>> =>
  page.tree === undefined
    ? Effect.succeed({})
    : readTree({
        reader,
        target: chromeTreeTarget(profileKey, page.tabId),
        document: page.document,
        tree: page.tree,
        truncated: page.truncated,
        full,
      });

/**
 * Checks the site a tab is on before a request reads or drives it: the chat must hold the tab and
 * the user must allow the site. The extension stops the request if the tab moves to another site.
 */
const gateTab = Effect.fn("ChromeToolkit.gateTab")(function* (
  operation: ChromeExtensionOperation,
  resolved: Effect.Success<ReturnType<typeof resolveTab>>,
) {
  const thread = yield* callerChat;
  const tab = yield* resolved.broker.invoke<ChromeTabInspection>({
    target: resolved.target,
    operation: "inspect",
    input: { tabId: resolved.tabId, thread },
  });
  if (!tab.mayUse) return yield* new ChromeExtensionError({ operation, reason: "tab_not_allowed" });
  const origin = siteOrigin(tab.url);
  if (origin !== undefined) yield* approveSite(operation, origin, tab.sharedOrigin === origin);
  return yield* allowedSites(origin);
});

/** Runs an operation on one tab, keeps it as the thread's current tab, and says where it ran. */
const invokeOnTab = Effect.fn("ChromeToolkit.invokeOnTab")(function* <A>(
  operation: ChromeExtensionOperation,
  where: { readonly profile?: string | undefined; readonly tabId?: ChromeTabId | undefined },
  input: object,
  options: {
    readonly timeoutMs?: number;
    readonly blobs?: ReadonlyArray<ChromeExtensionBroker.ChromeExtensionBlob> | undefined;
    /** Reads or drives the page, so its site must be allowed first. */
    readonly gated?: boolean;
  } = {},
) {
  const resolved = yield* resolveTab(operation, where.profile, where.tabId);
  const sites = options.gated === true ? yield* gateTab(operation, resolved) : undefined;
  const result = yield* invokeTracked<A>(resolved.broker, {
    target: resolved.target,
    operation,
    input: { ...input, tabId: resolved.tabId, ...(sites === undefined ? {} : { sites }) },
    ...(options.blobs === undefined ? {} : { blobs: options.blobs }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  }).pipe(
    Effect.tapError((error) =>
      error.reason === "tab_not_found" || error.reason === "tab_not_allowed"
        ? forgetIfCurrent(resolved.key, resolved.target.key, resolved.tabId)
        : Effect.void,
    ),
  );
  yield* resolved.broker.setCurrentTab(resolved.key, {
    profileKey: resolved.target.key,
    tabId: resolved.tabId,
  });
  return { resolved, result };
});

const handlers = {
  chrome_status: McpToolAccess.readsAsCaller(({ profile, openTabs }) =>
    Effect.gen(function* () {
      const { broker, key } = yield* session;
      const thread = yield* callerChat;
      const targets =
        profile === undefined
          ? yield* broker.profiles
          : [yield* broker.resolveProfile("status", profile)];
      const profiles = yield* Effect.forEach(
        targets,
        (target) =>
          Effect.gen(function* () {
            const current = yield* broker.currentTab(profileTabKey(key, target));
            const reported = yield* (
              broker
                .invoke<Pick<ChromeProfileStatus, "tabs" | "otherTabs" | "downloads">>({
                  target,
                  operation: "status",
                  input: { thread, ...(openTabs === true ? { openTabs: true } : {}) },
                })
                // A profile that stops answering is still listed; it may come back.
                .pipe(
                  Effect.orElseSucceed(() => ({
                    tabs: [],
                    otherTabs: undefined,
                    downloads: undefined,
                  })),
                )
            );
            const { tabs, otherTabs, downloads } = reported;
            return {
              ...profileOf(target),
              extensionVersion: target.extensionVersion,
              ...(current !== undefined && tabs.some((tab) => tab.tabId === current.tabId)
                ? { currentTabId: current.tabId }
                : {}),
              tabs,
              ...(openTabs === true ? { otherTabs: otherTabs ?? [] } : {}),
              ...(downloads === undefined || downloads.length === 0 ? {} : { downloads }),
            };
          }),
        { concurrency: "unbounded" },
      );
      return { connected: profiles.length > 0, profiles } satisfies ChromeStatus;
    }),
  ),
  chrome_open: McpToolAccess.actsAsCaller(({ profile, url, active, group }) =>
    Effect.gen(function* () {
      const normalized = normalizeChromeUrl(url);
      if (normalized === undefined) return yield* invalidUrl(url);
      const { broker, key, target } = yield* resolveProfile("open", profile);
      const origin = siteOrigin(normalized);
      if (origin !== undefined) yield* approveSite("open", origin);
      const tab = yield* invokeTracked<ChromeTab>(broker, {
        target,
        operation: "open",
        input: {
          url: normalized,
          active: active === true,
          ...(group === undefined ? {} : { group }),
        },
        timeoutMs: PAGE_LOAD_TIMEOUT_MS,
      });
      yield* broker.setCurrentTab(key, { profileKey: target.key, tabId: tab.tabId });
      return { ...tab, ...profileOf(target) };
    }),
  ),
  chrome_navigate: McpToolAccess.actsAsCaller(({ profile, tabId, url, go }) =>
    Effect.gen(function* () {
      if ((url === undefined) === (go === undefined)) {
        return yield* invalidRequest("Pass exactly one of url or go.");
      }
      if (go !== undefined) {
        return yield* onTab<ChromeTab>(
          "navigate",
          { profile, tabId },
          { go },
          PAGE_LOAD_TIMEOUT_MS,
        );
      }
      const normalized = normalizeChromeUrl(url ?? "");
      if (normalized === undefined) return yield* invalidUrl(url ?? "");
      const origin = siteOrigin(normalized);
      if (origin !== undefined) yield* approveSite("navigate", origin);
      return yield* onTab<ChromeTab>(
        "navigate",
        { profile, tabId },
        { url: normalized },
        PAGE_LOAD_TIMEOUT_MS,
      );
    }),
  ),
  chrome_snapshot: McpToolAccess.readsAsCaller(({ profile, tabId, mode, full }) =>
    Effect.gen(function* () {
      const read = invokeOnTab<ChromePageRead>(
        "snapshot",
        { profile, tabId },
        { mode: mode ?? "tree" },
        { gated: true },
      );
      // The tab can move to another site between the check and the read; reading is safe to
      // repeat, so it checks the new site (asking the user when needed) and reads again.
      const { resolved, result: page } = yield* read.pipe(
        Effect.catchIf(
          (error) => isChromeExtensionError(error) && error.reason === "site_not_allowed",
          () => read,
        ),
      );
      const view = yield* viewPage(
        resolved.broker.readTree,
        resolved.key,
        resolved.target.key,
        page,
        full === true,
      );
      return {
        tabId: page.tabId,
        url: page.url,
        title: page.title,
        ...view,
        ...(page.screenshot === undefined ? {} : { screenshot: page.screenshot }),
        ...(page.dialog === undefined ? {} : { dialog: page.dialog }),
        ...profileOf(resolved.target),
      } satisfies ChromeSnapshotResult;
    }),
  ),
  chrome_act: McpToolAccess.actsAsCaller((input) =>
    decodeActInput(input).pipe(
      Effect.mapError(
        (cause) => new OrchestratorMcpFailure({ code: "invalid_request", message: cause.message }),
      ),
      Effect.flatMap(({ profile, tabId, actions, snapshot }) =>
        Effect.gen(function* () {
          const prepared = yield* prepareActions(actions);
          const { resolved, result } = yield* invokeOnTab<ChromeActRead>(
            "act",
            { profile, tabId },
            { actions: prepared.actions, snapshot: snapshot !== false },
            { timeoutMs: prepared.timeoutMs, blobs: prepared.blobs, gated: true },
          );
          const page = result.page;
          const view =
            page === undefined
              ? {}
              : yield* viewPage(
                  resolved.broker.readTree,
                  resolved.key,
                  resolved.target.key,
                  page,
                  false,
                );
          return {
            ...(result.results === undefined ? {} : { results: result.results }),
            ...(page === undefined ? {} : { url: page.url, title: page.title }),
            ...view,
            ...(result.dialog === undefined ? {} : { dialog: result.dialog }),
            ...(result.movedTo === undefined ? {} : { movedTo: result.movedTo }),
            ...profileOf(resolved.target),
          } satisfies ChromeActResult;
        }),
      ),
    ),
  ),
  chrome_evaluate: McpToolAccess.actsAsCaller(({ profile, tabId, expression, awaitPromise }) =>
    invokeOnTab<unknown>(
      "evaluate",
      { profile, tabId },
      { expression, awaitPromise: awaitPromise !== false },
      { gated: true },
    ).pipe(
      Effect.map(({ resolved, result }) => ({
        value: result ?? null,
        ...profileOf(resolved.target),
      })),
    ),
  ),
  chrome_claim: McpToolAccess.actsAsCaller(({ profile, tabId }) =>
    Effect.gen(function* () {
      const { broker, key, target } = yield* resolveProfile("claim", profile);
      const thread = yield* callerChat;
      const tab = yield* broker.invoke<ChromeTabInspection>({
        target,
        operation: "inspect",
        input: { tabId, thread },
      });
      const origin = siteOrigin(tab.url);
      if (origin === undefined) return yield* invalidRequest("Only web pages can be claimed.");
      yield* approveSite("claim", origin, tab.sharedOrigin === origin);
      const claimed = yield* invokeTracked<ChromeTab>(broker, {
        target,
        operation: "claim",
        input: { tabId },
      });
      yield* broker.setCurrentTab(key, { profileKey: target.key, tabId: claimed.tabId });
      return { ...claimed, ...profileOf(target) };
    }),
  ),
  chrome_close: McpToolAccess.actsAsCaller(({ profile, tabId }) =>
    Effect.gen(function* () {
      const resolved = yield* resolveTab("close", profile, tabId);
      yield* invokeTracked(resolved.broker, {
        target: resolved.target,
        operation: "close",
        input: { tabId: resolved.tabId },
      });
      yield* forgetIfCurrent(resolved.key, resolved.target.key, resolved.tabId);
      yield* resolved.broker.forgetTree(chromeTreeTarget(resolved.target.key, resolved.tabId));
      return { closed: resolved.tabId, ...profileOf(resolved.target) };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof ChromeToolkit.tools>;

const { chrome_snapshot, ...standardHandlers } = handlers;

export const layerStandard = McpToolAccess.toLayer(ChromeStandardToolkit, standardHandlers);

export const layerSnapshot = McpToolAccess.toLayer(ChromeSnapshotToolkit, { chrome_snapshot });
