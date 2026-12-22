// oxlint-disable effecttsgo/node-builtin-import -- Pure synchronous hashing keeps page matching bounded without a runtime dependency.
import * as NodeCrypto from "node:crypto";
import type {
  McpStartupFailure,
  ProviderApprovalPushHooks,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type { HtmlRenderReference } from "@t3tools/shared/htmlRender";
import { stableStringify } from "@t3tools/shared/relaySigning";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { McpProviderSessionConfig } from "./mcpSession.ts";
import { randomUuidV4 } from "./randomUuid.ts";

// Other providers may never consume these references.
const MAX_KEPT_HTML_RENDERS = 64;
const MAX_KEPT_TOOL_RESULTS = 64;
// Screenshots make kept results large; a thread keeps at most this much until its turn ends.
const MAX_KEPT_TOOL_RESULT_BYTES = 32 * 1024 * 1024;
// A request whose call never comes back for its answer stays until the session ends.
const MAX_KEPT_APPROVAL_REQUESTS = 8;

// Antigravity truncates long HTML arguments to a marked tail of at most 8,000 characters.
const BOUNDED_TEXT_MARKER = "[Earlier output truncated]\n\n";
const KEPT_HTML_END_LENGTH = 8_000;

interface KeptHtmlRender {
  readonly path: string | undefined;
  readonly title: string;
  readonly height: number;
  readonly htmlLength: number;
  readonly htmlHash: string;
  readonly htmlEnd: string;
  readonly reference: HtmlRenderReference;
}

interface KeptToolResult {
  readonly toolName: string;
  readonly inputHash: string;
  readonly outputJson: string;
  readonly output: Record<string, unknown>;
}

/** What one of T3's own MCP tools is asking the person behind a thread to approve. */
export interface T3ApprovalRequest {
  /** The whole question, as the provider's client hands it on. */
  readonly message: string;
  readonly pushHooks?: ProviderApprovalPushHooks | undefined;
  /** What an answer is given for; an answer to another state does not count for this request. */
  readonly state?: string | undefined;
}

/** A request T3 is waiting on, and what the person answered once an adapter has shown it. */
export interface KeptApprovalRequest extends T3ApprovalRequest {
  readonly id: string;
  readonly approved?: boolean | undefined;
}

interface ToolResultState {
  readonly entries: ReadonlyMap<ThreadId, ReadonlyArray<KeptToolResult>>;
  readonly epochs: ReadonlyMap<ThreadId, number>;
}

const hashText = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

export const hashToolInput = (input: unknown): string => {
  const normalized = Predicate.isObject(input) && !Array.isArray(input) ? input : {};
  return hashText(stableStringify(normalized));
};

type StartupFailure = McpStartupFailure & { readonly instanceId: ProviderInstanceId };

interface ThreadStartupFailure {
  readonly threadId: ThreadId;
  readonly failure: StartupFailure;
  /** The thread unloaded, so it can't report recovery itself until it opens again. */
  readonly idle: boolean;
}

const rowKey = ({
  instanceId,
  name,
  definedBy,
  projectId,
}: Pick<StartupFailure, "instanceId" | "name" | "definedBy" | "projectId">) =>
  JSON.stringify([instanceId, name, definedBy, projectId]);

// Settings has one row per server, but each agent thread can need its own sign-in.
// Keep the latest action visible until it recovers, then show the next outstanding one.
function visibleStartupFailures(failures: ReadonlyArray<ThreadStartupFailure>) {
  const rows = new Map<string, StartupFailure>();
  for (const { failure } of failures) {
    const key = rowKey(failure);
    if (failure.signIn || !rows.has(key)) rows.set(key, failure);
  }
  return Array.from(rows.values());
}

// An idle thread's failure only keeps a row from vanishing. Once another thread's failure says
// as much, it goes, so idle threads don't pile up or outlast the other thread's sign-in.
const withoutCoveredIdle = (failures: ReadonlyArray<ThreadStartupFailure>) =>
  failures.filter(
    (entry) =>
      !entry.idle ||
      !failures.some(
        (other) =>
          other !== entry &&
          (other.failure.signIn || !entry.failure.signIn) &&
          rowKey(other.failure) === rowKey(entry.failure),
      ),
  );

export class McpProviderSessions extends Context.Service<
  McpProviderSessions,
  {
    readonly startupFailures: Effect.Effect<ReadonlyArray<StartupFailure>>;
    /** Includes sign-ins behind the one currently shown in Settings. */
    readonly pendingStartupSignIns: (
      server: string,
    ) => Effect.Effect<ReadonlyArray<NonNullable<StartupFailure["signIn"]>>>;
    readonly startupFailureChanges: Stream.Stream<ReadonlyArray<StartupFailure>>;
    readonly reportStartup: (
      threadId: ThreadId,
      instanceId: ProviderInstanceId,
      name: string,
      failure: Pick<McpStartupFailure, "canDisable" | "signIn"> | null,
    ) => Effect.Effect<void>;
    readonly clearStartupFailures: (
      matches: (failure: StartupFailure, idle: boolean) => boolean,
    ) => Effect.Effect<void>;
    /**
     * The thread unloaded, but its credential may be reused by the shared process. Its failures
     * stay until it opens again or another thread reports on the same server.
     */
    readonly idleThreadStartupFailures: (
      threadId: ThreadId,
      credentialId: string,
    ) => Effect.Effect<void>;
    readonly set: (config: McpProviderSessionConfig) => Effect.Effect<void>;
    readonly read: (threadId: ThreadId) => Effect.Effect<McpProviderSessionConfig | undefined>;
    readonly clear: (threadId: ThreadId) => Effect.Effect<void>;
    readonly recordHtmlRender: (
      threadId: ThreadId,
      input: {
        readonly html: string;
        readonly path?: string | undefined;
        readonly title: string;
        readonly height: number;
      },
      reference: HtmlRenderReference,
    ) => Effect.Effect<void>;
    // A reported attachment consumes that exact page; otherwise the oldest page for a path, or a
    // unique inline match.
    readonly takeHtmlRender: (
      threadId: ThreadId,
      input: PageInput,
      reported?: HtmlRenderReference,
    ) => Effect.Effect<HtmlRenderReference | undefined>;
    readonly toolResultEpoch: (threadId: ThreadId) => Effect.Effect<number>;
    readonly recordToolResult: (
      threadId: ThreadId,
      toolName: string,
      input: unknown,
      output: Record<string, unknown>,
      options?: {
        readonly providerSessionId?: string | undefined;
        readonly epoch?: number | undefined;
      },
    ) => Effect.Effect<void>;
    // A reported output consumes only an exact (tool, input, output) match; input-only recovery
    // consumes a match only when all matching candidates carry the same output.
    readonly takeToolResult: (
      threadId: ThreadId,
      toolName: string,
      input: unknown,
      reported?: Record<string, unknown>,
    ) => Effect.Effect<Record<string, unknown> | undefined>;
    readonly clearToolResults: (threadId: ThreadId) => Effect.Effect<void>;
    // The provider's client hands an adapter a server name and the message. This is how the
    // adapter learns a request is T3's own, and what it names, from T3 itself: kept from when
    // T3 asks until it has the answer. Recording returns the request's own id, and only that id
    // forgets it: two calls may ask the same thing at once, and one may outlive its session.
    readonly recordApprovalRequest: (
      threadId: ThreadId,
      request: T3ApprovalRequest,
    ) => Effect.Effect<string>;
    readonly findApprovalRequest: (
      threadId: ThreadId,
      message: string,
    ) => Effect.Effect<KeptApprovalRequest | undefined>;
    readonly forgetApprovalRequest: (threadId: ThreadId, id: string) => Effect.Effect<void>;
    // An adapter that shows T3's own requests says so for its provider instance and passes on
    // each answer the person gave in the app. It is handed the message and no id, so the answer
    // counts for every request of the thread asking `message` that has none yet. For those
    // instances that answer, not the client's reply, is what T3 goes by.
    readonly showsApprovalRequests: (providerInstanceId: ProviderInstanceId) => Effect.Effect<void>;
    // An adapter that recovers T3 tool results says so for its provider instance, so screenshot
    // results are kept only where something will take them back out.
    readonly recoversToolResultImages: (
      providerInstanceId: ProviderInstanceId,
    ) => Effect.Effect<void>;
    readonly areToolResultImagesRecovered: (
      providerInstanceId: ProviderInstanceId,
    ) => Effect.Effect<boolean>;
    readonly areApprovalRequestsShown: (
      providerInstanceId: ProviderInstanceId,
    ) => Effect.Effect<boolean>;
    readonly answerApprovalRequests: (
      threadId: ThreadId,
      message: string,
      approved: boolean,
    ) => Effect.Effect<void>;
    // Ends the request and returns it as it was, with the person's answer if one was given.
    readonly takeApprovalRequest: (
      threadId: ThreadId,
      id: string,
    ) => Effect.Effect<KeptApprovalRequest | undefined>;
  }
>()("@t3tools/provider-core/server/McpProviderSessions") {}

interface PageInput {
  readonly html?: unknown;
  readonly path?: unknown;
  readonly title?: unknown;
  readonly height?: unknown;
}

const matchingPageIndex = (kept: ReadonlyArray<KeptHtmlRender>, input: PageInput): number => {
  const height =
    typeof input.height === "string" && input.height.trim() !== ""
      ? Number(input.height)
      : input.height;
  const sameFrame = (page: KeptHtmlRender) => page.title === input.title && page.height === height;
  const path = input.path;
  // The handler refuses a call with both sources, so it published nothing to recover. Its decoder
  // reads null as an omitted source.
  if (path !== undefined && path !== null && input.html !== undefined && input.html !== null) {
    return -1;
  }
  if (typeof path === "string" && path.length > 0) {
    // An edited file is published again under the same path; completions arrive in publish order.
    return kept.findIndex((page) => page.path === path && sameFrame(page));
  }
  const html = input.html;
  if (typeof html !== "string" || html.length === 0) {
    return -1;
  }
  const htmlHash = hashText(html);
  const tail = html.startsWith(BOUNDED_TEXT_MARKER)
    ? html.slice(BOUNDED_TEXT_MARKER.length)
    : undefined;
  const matches = kept.flatMap((page, index) =>
    page.path === undefined &&
    sameFrame(page) &&
    (page.htmlHash === htmlHash ||
      (tail !== undefined &&
        tail.length > 0 &&
        tail.length < page.htmlLength &&
        page.htmlEnd.endsWith(tail)))
      ? [index]
      : [],
  );
  // Identical pages are interchangeable, so repeats are taken in publish order.
  if (matches.length > 1 && matches.every((index) => kept[index]!.htmlHash === htmlHash)) {
    return matches[0]!;
  }
  return matches.length === 1 ? matches[0]! : -1;
};

const matchingToolResultIndex = (
  kept: ReadonlyArray<KeptToolResult>,
  toolName: string,
  input: unknown,
  reported?: Record<string, unknown>,
): number => {
  const inputHash = hashToolInput(input);
  if (reported !== undefined) {
    const reportedJson = stableStringify(reported);
    return kept.findIndex(
      (entry) =>
        entry.toolName === toolName &&
        entry.inputHash === inputHash &&
        entry.outputJson === reportedJson,
    );
  }
  const matches = kept.flatMap((entry, index) =>
    entry.toolName === toolName && entry.inputHash === inputHash ? [index] : [],
  );
  if (matches.length === 0) return -1;
  if (matches.length === 1) return matches[0]!;
  // Identical outputs (e.g. repeated send_to_user calls) are interchangeable; differing outputs
  // (e.g. parallel identical-input delegate_task calls) stay unclaimed to avoid misattribution.
  const firstOutput = kept[matches[0]!]!.outputJson;
  return matches.every((index) => kept[index]!.outputJson === firstOutput) ? matches[0]! : -1;
};

/**
 * Drops the oldest results until the thread fits the count and byte limits. Every result kept for
 * the same call input goes with it, so an input-only lookup can never hand the dropped call's
 * sibling output to another call.
 */
const withinLimits = (kept: ReadonlyArray<KeptToolResult>): ReadonlyArray<KeptToolResult> => {
  let rest = kept;
  let bytes = rest.reduce((total, entry) => total + entry.outputJson.length, 0);
  while (rest.length > MAX_KEPT_TOOL_RESULTS || bytes > MAX_KEPT_TOOL_RESULT_BYTES) {
    const oldest = rest[0]!;
    const dropped = rest.filter(
      (entry) => entry.toolName === oldest.toolName && entry.inputHash === oldest.inputHash,
    );
    rest = rest.filter((entry) => !dropped.includes(entry));
    bytes -= dropped.reduce((total, entry) => total + entry.outputJson.length, 0);
  }
  return rest;
};

const clearThreadToolResults = (state: ToolResultState, threadId: ThreadId): ToolResultState => {
  const entries = new Map(state.entries);
  entries.delete(threadId);
  const epochs = new Map(state.epochs);
  epochs.set(threadId, (state.epochs.get(threadId) ?? 0) + 1);
  return { entries, epochs };
};

interface ThreadStoreState {
  readonly sessions: ReadonlyMap<ThreadId, McpProviderSessionConfig>;
  readonly htmlRenders: ReadonlyMap<ThreadId, ReadonlyArray<KeptHtmlRender>>;
  readonly toolResultState: ToolResultState;
  readonly approvalRequests: ReadonlyMap<ThreadId, ReadonlyArray<KeptApprovalRequest>>;
}

const make = Effect.gen(function* () {
  const failures = yield* SubscriptionRef.make<ReadonlyArray<ThreadStartupFailure>>([]);
  const store = yield* Ref.make<ThreadStoreState>({
    sessions: new Map(),
    htmlRenders: new Map(),
    toolResultState: { entries: new Map(), epochs: new Map() },
    approvalRequests: new Map(),
  });
  const approvalRequestsShownBy = yield* Ref.make<ReadonlySet<ProviderInstanceId>>(new Set());
  const toolResultImagesRecoveredBy = yield* Ref.make<ReadonlySet<ProviderInstanceId>>(new Set());
  const withoutThread = <A>(kept: ReadonlyMap<ThreadId, A>, threadId: ThreadId) => {
    const next = new Map(kept);
    next.delete(threadId);
    return next;
  };
  const takeApprovalRequest = (threadId: ThreadId, id: string) =>
    Ref.modify(store, (current) => {
      const kept = current.approvalRequests.get(threadId);
      const taken = kept?.find((candidate) => candidate.id === id);
      if (kept === undefined || taken === undefined) return [undefined, current];
      const rest = kept.filter((candidate) => candidate !== taken);
      const approvalRequests =
        rest.length === 0
          ? withoutThread(current.approvalRequests, threadId)
          : new Map(current.approvalRequests).set(threadId, rest);
      return [taken, { ...current, approvalRequests }];
    });
  const clearFailures = (matches: (entry: ThreadStartupFailure) => boolean) =>
    SubscriptionRef.updateSome(failures, (current) => {
      const remaining = current.filter((entry) => !matches(entry));
      return remaining.length === current.length ? Option.none() : Option.some(remaining);
    });
  const clearThreadFailures = (threadId: ThreadId) =>
    clearFailures((entry) => entry.threadId === threadId);
  const idleThreadFailures = (threadId: ThreadId) =>
    SubscriptionRef.updateSome(failures, (current) =>
      current.some((entry) => entry.threadId === threadId && !entry.idle)
        ? Option.some(
            withoutCoveredIdle(
              current.map((entry) =>
                entry.threadId === threadId ? { ...entry, idle: true } : entry,
              ),
            ),
          )
        : Option.none(),
    );
  return McpProviderSessions.of({
    startupFailures: SubscriptionRef.get(failures).pipe(Effect.map(visibleStartupFailures)),
    pendingStartupSignIns: Effect.fn("McpProviderSessions.pendingStartupSignIns")(
      function* (server) {
        return (yield* SubscriptionRef.get(failures)).flatMap(({ failure }) =>
          failure.name === server && failure.signIn ? [failure.signIn] : [],
        );
      },
    ),
    startupFailureChanges: SubscriptionRef.changes(failures).pipe(
      Stream.map(visibleStartupFailures),
      // Changes behind the visible rows send clients nothing.
      Stream.changesWith(
        (left, right) =>
          left.length === right.length && left.every((failure, index) => failure === right[index]),
      ),
    ),
    reportStartup: Effect.fn("McpProviderSessions.reportStartup")(
      function* (threadId, instanceId, name, status) {
        if (status === null && (yield* SubscriptionRef.get(failures)).length === 0) return;
        const session = (yield* Ref.get(store)).sessions.get(threadId);
        if (session?.subagent) return;
        const supplied = session?.tools?.servers.some((server) => server.name === name);
        const definedBy = !supplied
          ? "agent"
          : session?.mcpProject?.servers.has(name)
            ? "project"
            : "settings";
        const projectId = definedBy === "settings" ? null : (session?.mcpProject?.id ?? null);
        const matches = (entry: ThreadStartupFailure) =>
          entry.threadId === threadId &&
          entry.failure.instanceId === instanceId &&
          entry.failure.name === name;
        const server = { instanceId, name, definedBy, projectId } as const;
        if (status === null) {
          const row = rowKey(server);
          return yield* clearFailures(
            (entry) => matches(entry) || (entry.idle && rowKey(entry.failure) === row),
          );
        }
        const failure: StartupFailure = { ...server, ...status };
        yield* SubscriptionRef.updateSome(failures, (current) => {
          const entry = current.find(matches);
          const previous = entry?.failure;
          if (
            entry?.idle === false &&
            previous?.definedBy === definedBy &&
            previous.projectId === projectId &&
            previous.canDisable === failure.canDisable &&
            previous.signIn?.threadId === failure.signIn?.threadId &&
            previous.signIn?.providerThreadId === failure.signIn?.providerThreadId
          )
            return Option.none();
          return Option.some(
            withoutCoveredIdle([
              ...current.filter((entry) => !matches(entry)),
              { threadId, failure, idle: false },
            ]),
          );
        });
      },
    ),
    clearStartupFailures: Effect.fn("McpProviderSessions.clearStartupFailures")(function (matches) {
      return clearFailures(({ failure, idle }) => matches(failure, idle));
    }),
    idleThreadStartupFailures: Effect.fn("McpProviderSessions.idleThreadStartupFailures")(
      function* (threadId, credentialId) {
        if ((yield* Ref.get(store)).sessions.get(threadId)?.providerSessionId === credentialId) {
          yield* idleThreadFailures(threadId);
        }
      },
    ),
    set: Effect.fn("McpProviderSessions.set")(function* (config) {
      const changed = yield* Ref.modify(store, (current) => {
        const previous = current.sessions.get(config.threadId);
        const sessions = new Map(current.sessions).set(config.threadId, config);
        if (previous?.providerSessionId === config.providerSessionId) {
          return [false, { ...current, sessions }] as const;
        }
        return [
          true,
          {
            sessions,
            htmlRenders: withoutThread(current.htmlRenders, config.threadId),
            toolResultState: clearThreadToolResults(current.toolResultState, config.threadId),
            approvalRequests: withoutThread(current.approvalRequests, config.threadId),
          },
        ] as const;
      });
      if (changed) yield* clearThreadFailures(config.threadId);
    }),
    read: Effect.fn("McpProviderSessions.read")(function (threadId) {
      return Ref.get(store).pipe(Effect.map((current) => current.sessions.get(threadId)));
    }),
    clear: Effect.fn("McpProviderSessions.clear")(function* (threadId) {
      yield* Ref.update(store, (current) => ({
        sessions: withoutThread(current.sessions, threadId),
        htmlRenders: withoutThread(current.htmlRenders, threadId),
        toolResultState: clearThreadToolResults(current.toolResultState, threadId),
        approvalRequests: withoutThread(current.approvalRequests, threadId),
      }));
      yield* idleThreadFailures(threadId);
    }),
    recordHtmlRender: Effect.fn("McpProviderSessions.recordHtmlRender")(
      function (threadId, input, reference) {
        return Ref.update(store, (current) => ({
          ...current,
          htmlRenders: new Map(current.htmlRenders).set(
            threadId,
            [
              ...(current.htmlRenders.get(threadId) ?? []),
              {
                path: input.path,
                title: input.title,
                height: input.height,
                htmlLength: input.html.length,
                htmlHash: hashText(input.html),
                // Copy the tail so its backing storage cannot retain the entire HTML string.
                htmlEnd: Buffer.from(input.html.slice(-KEPT_HTML_END_LENGTH), "utf16le").toString(
                  "utf16le",
                ),
                reference,
              },
            ].slice(-MAX_KEPT_HTML_RENDERS),
          ),
        }));
      },
    ),
    takeHtmlRender: Effect.fn("McpProviderSessions.takeHtmlRender")(
      function (threadId, input, reported) {
        return Ref.modify(store, (current) => {
          const kept = current.htmlRenders.get(threadId) ?? [];
          const index =
            reported === undefined
              ? matchingPageIndex(kept, input)
              : kept.findIndex((page) => page.reference.attachmentId === reported.attachmentId);
          if (index === -1) {
            return [undefined, current];
          }
          const rest = kept.filter((_, keptIndex) => keptIndex !== index);
          const htmlRenders =
            rest.length === 0
              ? withoutThread(current.htmlRenders, threadId)
              : new Map(current.htmlRenders).set(threadId, rest);
          return [kept[index]!.reference, { ...current, htmlRenders }];
        });
      },
    ),
    toolResultEpoch: Effect.fn("McpProviderSessions.toolResultEpoch")(function (threadId) {
      return Ref.get(store).pipe(
        Effect.map((current) => current.toolResultState.epochs.get(threadId) ?? 0),
      );
    }),
    recordToolResult: Effect.fn("McpProviderSessions.recordToolResult")(
      function (threadId, toolName, input, output, options) {
        const providerSessionId = options?.providerSessionId;
        const canonicalTool = resolveT3McpToolId(toolName) ?? toolName;
        const entry: KeptToolResult = {
          toolName: canonicalTool,
          inputHash: hashToolInput(input),
          outputJson: stableStringify(output),
          output,
        };
        const expectedEpoch = options?.epoch;
        return Ref.update(store, (current) => {
          if (providerSessionId !== undefined) {
            const activeSession = current.sessions.get(threadId);
            // A handler finishing after session replacement must not populate the new session.
            if (
              activeSession !== undefined &&
              activeSession.providerSessionId !== providerSessionId
            ) {
              return current;
            }
          }
          const state = current.toolResultState;
          // A handler finishing after its turn closed must not populate the next turn.
          if (expectedEpoch !== undefined && (state.epochs.get(threadId) ?? 0) !== expectedEpoch) {
            return current;
          }
          const entries = new Map(state.entries);
          entries.set(threadId, withinLimits([...(entries.get(threadId) ?? []), entry]));
          return { ...current, toolResultState: { ...state, entries } };
        });
      },
    ),
    takeToolResult: Effect.fn("McpProviderSessions.takeToolResult")(
      function (threadId, toolName, input, reported) {
        const canonicalTool = resolveT3McpToolId(toolName) ?? toolName;
        return Ref.modify(store, (current) => {
          const state = current.toolResultState;
          const kept = state.entries.get(threadId) ?? [];
          const index = matchingToolResultIndex(kept, canonicalTool, input, reported);
          if (index === -1) {
            return [undefined, current];
          }
          const rest = kept.filter((_, keptIndex) => keptIndex !== index);
          const entries = new Map(state.entries);
          if (rest.length === 0) {
            entries.delete(threadId);
          } else {
            entries.set(threadId, rest);
          }
          return [kept[index]!.output, { ...current, toolResultState: { ...state, entries } }];
        });
      },
    ),
    clearToolResults: Effect.fn("McpProviderSessions.clearToolResults")(function (threadId) {
      return Ref.update(store, (current) => ({
        ...current,
        toolResultState: clearThreadToolResults(current.toolResultState, threadId),
      }));
    }),
    recordApprovalRequest: Effect.fn("McpProviderSessions.recordApprovalRequest")(
      function (threadId, request) {
        return randomUuidV4.pipe(
          Effect.tap((id) =>
            Ref.update(store, (current) => ({
              ...current,
              approvalRequests: new Map(current.approvalRequests).set(
                threadId,
                [...(current.approvalRequests.get(threadId) ?? []), { ...request, id }].slice(
                  -MAX_KEPT_APPROVAL_REQUESTS,
                ),
              ),
            })),
          ),
        );
      },
    ),
    findApprovalRequest: Effect.fn("McpProviderSessions.findApprovalRequest")(
      function (threadId, message) {
        return Ref.get(store).pipe(
          Effect.map((current) =>
            current.approvalRequests.get(threadId)?.find((kept) => kept.message === message),
          ),
        );
      },
    ),
    forgetApprovalRequest: Effect.fn("McpProviderSessions.forgetApprovalRequest")(
      function (threadId, id) {
        return Effect.asVoid(takeApprovalRequest(threadId, id));
      },
    ),
    recoversToolResultImages: Effect.fn("McpProviderSessions.recoversToolResultImages")(
      function (providerInstanceId) {
        return Ref.update(toolResultImagesRecoveredBy, (current) =>
          new Set(current).add(providerInstanceId),
        );
      },
    ),
    areToolResultImagesRecovered: Effect.fn("McpProviderSessions.areToolResultImagesRecovered")(
      function (providerInstanceId) {
        return Ref.get(toolResultImagesRecoveredBy).pipe(
          Effect.map((current) => current.has(providerInstanceId)),
        );
      },
    ),
    showsApprovalRequests: Effect.fn("McpProviderSessions.showsApprovalRequests")(
      function (providerInstanceId) {
        return Ref.update(approvalRequestsShownBy, (current) =>
          new Set(current).add(providerInstanceId),
        );
      },
    ),
    areApprovalRequestsShown: Effect.fn("McpProviderSessions.areApprovalRequestsShown")(
      function (providerInstanceId) {
        return Ref.get(approvalRequestsShownBy).pipe(
          Effect.map((current) => current.has(providerInstanceId)),
        );
      },
    ),
    answerApprovalRequests: Effect.fn("McpProviderSessions.answerApprovalRequests")(
      function (threadId, message, approved) {
        return Ref.update(store, (current) => {
          const kept = current.approvalRequests.get(threadId);
          // A request's first answer stands.
          const waits = (request: KeptApprovalRequest) =>
            request.message === message && request.approved === undefined;
          if (kept === undefined || !kept.some(waits)) return current;
          return {
            ...current,
            approvalRequests: new Map(current.approvalRequests).set(
              threadId,
              kept.map((request) => (waits(request) ? { ...request, approved } : request)),
            ),
          };
        });
      },
    ),
    takeApprovalRequest: Effect.fn("McpProviderSessions.takeApprovalRequest")(takeApprovalRequest),
  });
});

export const layer = Layer.effect(McpProviderSessions, make);
