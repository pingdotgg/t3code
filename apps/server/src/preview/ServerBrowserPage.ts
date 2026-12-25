// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers -- Playwright callbacks run outside the Effect runtime.

import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import type { BrowserRecordingFrameRate } from "@t3tools/contracts/preview";
import type {
  PreviewAutomationClickInput,
  PreviewAutomationConsoleEntry,
  PreviewAutomationDragInput,
  PreviewAutomationEvaluateInput,
  PreviewAutomationHoverInput,
  PreviewAutomationNetworkEntry,
  PreviewAutomationPressInput,
  PreviewAutomationScrollInput,
  PreviewAutomationSelectInput,
  PreviewAutomationSelectResult,
  PreviewAutomationSnapshot,
  PreviewAutomationSnapshotMetadata,
  PreviewAutomationSnapshotStage,
  PreviewAutomationTypeInput,
  PreviewAutomationUploadInput,
  PreviewAutomationWaitForInput,
} from "@t3tools/contracts/previewAutomation";
import * as Function from "effect/Function";
import * as Schema from "effect/Schema";
import type {
  CDPSession,
  ConsoleMessage,
  ElementHandle,
  Frame,
  Locator,
  Page,
} from "playwright-core";
import * as NodeCrypto from "node:crypto";
import * as NodeUtil from "node:util";
import { BrowserControlInterrupted } from "./SessionControl.ts";
import { rawAsset } from "../rawAsset.ts";

const isBrowserControlInterrupted = Schema.is(BrowserControlInterrupted);

const MAX_EVALUATION_BYTES = 64_000;
const MAX_VISIBLE_TEXT_LENGTH = 20_000;
const MAX_SCREENSHOT_WIDTH = 1280;
// Two attempts must fit in a snapshot's 10-second deadline.
const SCREENSHOT_TIMEOUT_MS = 3_000;
// Bound isolated-world JPEG shrinking so a JS dialog or busy page falls back instead of dropping stills.
const SHRINK_STILL_TIMEOUT_MS = 500;
const WAIT_POLL_MS = 100;
const FRAME_TEXT_PROBE_MS = 500;
export const DIAGNOSTIC_BUFFER_LIMIT = 200;

export class ServerBrowserOperationError extends Schema.TaggedError<ServerBrowserOperationError>()(
  "ServerBrowserOperationError",
  {
    tag: Schema.String,
    message: Schema.String,
    detail: Schema.optional(Schema.Unknown),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isServerBrowserOperationError = Schema.is(ServerBrowserOperationError);

export const toOperationError = (
  cause: unknown,
  timeoutMs?: number,
): ServerBrowserOperationError => {
  if (isBrowserControlInterrupted(cause))
    return new ServerBrowserOperationError({
      tag: "PreviewAutomationControlInterruptedError",
      message: cause.message,
      detail: cause.reason,
    });
  if (isServerBrowserOperationError(cause)) return cause;
  const message = cause instanceof Error ? cause.message : String(cause);
  const firstLine = message.split("\n")[0] ?? message;
  if (cause instanceof Error && cause.name === "TimeoutError") {
    return new ServerBrowserOperationError({
      tag: "PreviewAutomationTimeoutError",
      message: withActionabilityReason(firstLine, cause),
      detail: timeoutMs === undefined ? undefined : { timeoutMs },
    });
  }
  if (/while parsing selector|Unknown engine|Unexpected token/i.test(message)) {
    return new ServerBrowserOperationError({
      tag: "PreviewAutomationInvalidSelectorError",
      message: firstLine,
    });
  }
  if (/not an <input>|not editable|not an editable/i.test(message)) {
    return new ServerBrowserOperationError({
      tag: "PreviewAutomationTargetNotEditableError",
      message: firstLine,
    });
  }
  return new ServerBrowserOperationError({
    tag: "PreviewAutomationExecutionError",
    message: firstLine,
  });
};

/** Playwright puts why an element was not actionable in its call log, below the first line. */
const withActionabilityReason = (message: string, cause: Error) => {
  // Call logs can include page text, markup and URLs. Only pass through known wait states.
  const lines = NodeUtil.stripVTControlCharacters(cause.message).split("\n");
  for (const entry of lines.reverse()) {
    const line = entry.trim().replace(/^(?:-|\d+ ×) /, "");
    if (line.endsWith(" intercepts pointer events")) {
      return `${message} Playwright last saw: another element intercepts pointer events.`;
    }
    if (
      /^element is (?:not (?:visible|enabled|stable|editable)|outside of the viewport)$/.test(
        line,
      ) ||
      line === "waiting for scheduled navigations to finish" ||
      line === "element was detached from the DOM, retrying"
    ) {
      return `${message} Playwright last saw: ${line}.`;
    }
    if (line.startsWith("locator resolved to ")) break;
    if (line.startsWith("waiting for locator(")) {
      return `${message} Playwright was waiting for the locator to match.`;
    }
  }
  return message;
};

const DEFAULT_TIMEOUT_MS = 15_000;
const TARGET_COUNT_MS = 250;

type PageRefState = {
  generation: string;
  mainFrameId: string | undefined;
  refs: Map<string, string>;
  refOwnerFrame: Map<string, Frame>;
  frameRefs: Map<Frame, Set<string>>;
  frameDocHandles: Map<Frame, ElementHandle>;
  cdpWatched: WeakMap<CDPSession, Promise<void>>;
  activeCdpWatchers: number;
};

const pageRefs = new WeakMap<Page, PageRefState>();
// A compact runtime namespace prevents old refs from aliasing after a server restart.
const refNamespace = NodeCrypto.randomUUID().slice(0, 8);
let snapshotSequence = 0;
const nextRefGeneration = () => `${refNamespace}-${(++snapshotSequence).toString(36)}`;

const disposeDocHandle = (handle: ElementHandle | undefined) => {
  if (handle) void handle.dispose().catch(Function.constVoid);
};

const grabDocHandle = async (frame: Frame, register: (handle: ElementHandle) => void) => {
  const promise = frame.$(":root");
  const outcome = await racedWithFrameTimeout(promise, DETACHED_REF_TIMEOUT_MS);
  if (outcome.status === "ok" && outcome.value) {
    register(outcome.value);
    return outcome.value;
  }
  if (outcome.status === "timeout") {
    void promise.then((late) => disposeDocHandle(late ?? undefined), Function.constVoid);
  }
  return null;
};

/** A takeover revokes previously issued refs even when the document stays unchanged. */
export const invalidateRefs = (page: Page) => {
  const state = pageRefs.get(page);
  if (state) {
    state.generation = nextRefGeneration();
    state.refs.clear();
    state.refOwnerFrame.clear();
    state.frameRefs.clear();
    for (const handle of state.frameDocHandles.values()) disposeDocHandle(handle);
    state.frameDocHandles.clear();
  }
};

const invalidateFrameRefs = (page: Page, frame: Frame) => {
  const state = pageRefs.get(page);
  if (!state || (state.frameRefs.size === 0 && state.frameDocHandles.size === 0)) return;
  const drop = (target: Frame) => {
    const keys = state.frameRefs.get(target);
    if (keys) {
      for (const ref of keys) {
        state.refs.delete(ref);
        state.refOwnerFrame.delete(ref);
      }
      state.frameRefs.delete(target);
    }
    disposeDocHandle(state.frameDocHandles.get(target));
    state.frameDocHandles.delete(target);
    for (const child of target.childFrames()) drop(child);
  };
  drop(frame);
};

const checkDocumentState = async (
  docHandle: ElementHandle,
  timeoutMs = DETACHED_REF_TIMEOUT_MS,
): Promise<"same" | "destroyed" | "timeout"> => {
  // Runs in Playwright's utility world; rejects with "Execution context was destroyed" on cross-doc nav or process swap.
  const outcome = await racedWithFrameTimeout(docHandle.getAttribute("id"), timeoutMs);
  if (outcome.status === "ok") return "same";
  if (outcome.status === "timeout" || isTimeout(outcome.cause)) return "timeout";
  return "destroyed";
};

const isSameDocument = async (docHandle: ElementHandle) =>
  (await checkDocumentState(docHandle)) === "same";

const oopifPageEnabled = new WeakMap<CDPSession, Promise<"ok" | "timeout" | "error">>();

const ensureOopifPageEnabled = (session: CDPSession) => {
  let ready = oopifPageEnabled.get(session);
  if (!ready) {
    ready = racedWithFrameTimeout(session.send("Page.enable")).then((outcome) => {
      if (outcome.status !== "ok") {
        oopifPageEnabled.delete(session);
        return outcome.status;
      }
      return "ok" as const;
    });
    oopifPageEnabled.set(session, ready);
  }
  return ready;
};

const refsFor = async (page: Page, cdp: CDPSession) => {
  let state = pageRefs.get(page);
  if (!state) {
    state = {
      generation: nextRefGeneration(),
      mainFrameId: undefined,
      refs: new Map<string, string>(),
      refOwnerFrame: new Map<string, Frame>(),
      frameRefs: new Map<Frame, Set<string>>(),
      frameDocHandles: new Map<Frame, ElementHandle>(),
      cdpWatched: new WeakMap<CDPSession, Promise<void>>(),
      activeCdpWatchers: 0,
    };
    pageRefs.set(page, state);
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame() && state!.activeCdpWatchers === 0) {
        invalidateRefs(page);
      }
    });
    page.on("framedetached", (frame) => {
      if (frame === page.mainFrame()) invalidateRefs(page);
      else invalidateFrameRefs(page, frame);
    });
    if (typeof page.once === "function") {
      page.once("close", () => invalidateRefs(page));
    }
  }
  if (typeof cdp.on === "function") {
    let ready = state.cdpWatched.get(cdp);
    if (!ready) {
      // Page.frameNavigated is cross-document only; pushState/replaceState keep DOM nodes and refs intact.
      const onFrameNavigated = ({
        frame,
      }: {
        readonly frame: { readonly id: string; readonly parentId?: string };
      }) => {
        if (!frame.parentId) invalidateRefs(page);
      };
      // Cross-process navigation emits Page.frameDetached(reason="swap") on the old session.
      const onFrameDetached = ({
        frameId,
        reason,
      }: {
        readonly frameId: string;
        readonly reason?: string;
      }) => {
        if (reason === "swap" && frameId === state!.mainFrameId) invalidateRefs(page);
      };
      cdp.on("Page.frameNavigated", onFrameNavigated);
      cdp.on("Page.frameDetached", onFrameDetached);
      let active = false;
      let detached = false;
      const detach = () => {
        if (detached) return;
        detached = true;
        if (active) {
          active = false;
          state!.activeCdpWatchers = Math.max(0, state!.activeCdpWatchers - 1);
        }
        state!.cdpWatched.delete(cdp);
        if (typeof cdp.off === "function") {
          cdp.off("Page.frameNavigated", onFrameNavigated);
          cdp.off("Page.frameDetached", onFrameDetached);
          cdp.off("close", detach);
        }
      };
      if (typeof cdp.once === "function") cdp.once("close", detach);
      ready = cdp.send("Page.enable").then(
        () => {
          if (detached) return;
          active = true;
          state!.activeCdpWatchers += 1;
        },
        () => {
          detach();
        },
      );
      state.cdpWatched.set(cdp, ready);
    }
    await ready;
  }
  return state;
};

const targetLocator = async (
  page: Page,
  input: {
    readonly locator?: string | undefined;
    readonly selector?: string | undefined;
    readonly timeoutMs?: number | undefined;
  },
  timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
): Promise<Locator | null> => {
  const selector = input.locator ?? input.selector;
  if (selector === undefined) return null;
  const engines = selector.replace(
    /\\.|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g,
    " ",
  );
  if (/(?:^|>>)\s*\*?aria-ref\s*=/.test(engines)) {
    const ref = /^\s*aria-ref\s*=\s*(\S+)\s*$/.exec(selector)?.[1];
    const state = pageRefs.get(page);
    if (ref !== undefined && state) {
      const ownerFrame = state.refOwnerFrame.get(ref);
      if (ownerFrame !== undefined) {
        const docHandle = state.frameDocHandles.get(ownerFrame);
        const docState =
          ownerFrame.isDetached() || !docHandle
            ? "destroyed"
            : await checkDocumentState(docHandle, Math.max(1, timeoutMs));
        if (docState === "timeout") {
          throw new ServerBrowserOperationError({
            tag: "PreviewAutomationTimeoutError",
            message: `Timed out after ${timeoutMs}ms waiting for the target frame to respond.`,
            detail: { timeoutMs },
          });
        }
        if (docState === "destroyed") {
          // Guard against wiping a newer overlapping snapshot's handle/refs.
          if (state.frameDocHandles.get(ownerFrame) === docHandle && state.refs.has(ref)) {
            invalidateFrameRefs(page, ownerFrame);
          }
        }
      }
    }
    const nativeRef = ref === undefined ? undefined : state?.refs.get(ref);
    if (nativeRef === undefined) {
      throw new ServerBrowserOperationError({
        tag: "PreviewAutomationInvalidSelectorError",
        message:
          "This element ref is stale or belongs to another tab. Take a fresh snapshot and use its locator.",
        detail: { staleRef: true },
      });
    }
    return page.locator(`aria-ref=${nativeRef}`);
  }
  // Playwright's strict locators reject ambiguous controls rather than acting on row one.
  return page.locator(selector);
};

export type PointerReporter = (
  point: { readonly x: number; readonly y: number },
  phase: "move" | "click",
) => Promise<void>;
const noPointer: PointerReporter = async () => {};

// Locator.scrollIntoViewIfNeeded resolves its node once and fails when the page replaces it; the
// input actions after it re-resolve, so the scroll does too, within the same timeout.
const DETACHED = /^locator\.scrollIntoViewIfNeeded: Element is not attached to the DOM(?:\n|$)/;

const scrollIntoView = async (locator: Locator, timeout: number) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      return await locator.scrollIntoViewIfNeeded({ timeout: Math.max(1, deadline - Date.now()) });
    } catch (cause) {
      if (!(cause instanceof Error && DETACHED.test(cause.message)) || Date.now() >= deadline) {
        throw cause;
      }
    }
  }
};

const targetPoint = async (
  page: Page,
  locator: Locator | null,
  input: { readonly x?: number | undefined; readonly y?: number | undefined },
  timeout: () => number,
) => {
  if (locator === null) return { x: input.x ?? 0, y: input.y ?? 0 };
  await scrollIntoView(locator, timeout());
  const box = await locator.boundingBox({ timeout: timeout() });
  if (box) return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const viewport = page.viewportSize();
  return { x: (viewport?.width ?? 0) / 2, y: (viewport?.height ?? 0) / 2 };
};

const SNAPSHOT_SCRIPT = rawAsset("preview/snapshot.raw.js");

const MASKED_VALUE = "••••••••";

/**
 * A `data:` URL carries its content, which can be a whole file, and URLs and diagnostics
 * reach tool results and provider logs. Keeps only the media type: the payload can hold any
 * character and parameters are page-chosen too.
 */
export const withoutDataPayload = (url: string) => {
  // Read the scheme as a browser would: it ignores leading controls and spaces, and tabs and
  // newlines anywhere. A snapshot's YAML value may be quoted and escaped; an escape that isn't a
  // tab or newline still decodes to something that can't start a scheme.
  const value = url
    .replace(/^["']/, "")
    .replace(/\\(x[\da-f]{2}|u[\da-f]{4}|.)/gi, (_escape, code: string) =>
      code.length > 1
        ? String.fromCharCode(Number.parseInt(code.slice(1), 16))
        : ({ t: "\t", n: "\n", r: "\r", '"': '"', "\\": "\\" }[code] ?? "\u0001"),
    )
    .replace(/[\t\n\r]/g, "")
    .replace(/^[\u0000-\u0020]+/, "");
  const parsed = /^data:([^,;]*)/i.exec(value);
  if (!parsed) return url;
  const type = parsed[1]!.trim();
  const mediaType = /^[\w.+-]{1,64}\/[\w.+-]{1,64}$/.test(type) ? type : "";
  return `data:${mediaType},…`;
};

/**
 * Chromium's own console messages, which carry no arguments, quote `data:` URLs whole, as in a
 * blocked navigation or a CSP violation. Everything after the first one goes, since Chromium
 * accepts any type and a payload can hold any character. What a page logs itself is its own
 * text, like anything else it shows, so it stays.
 */
export const consoleText = (message: ConsoleMessage) =>
  message.args().length > 0
    ? message.text()
    : message.text().replace(/(?<![a-z\d])data:[^,;]*[,;][\s\S]*/i, withoutDataPayload);

// Split on LF alone: a value keeps any U+2028 that a multiline regex would treat as a line end.
const withoutTreeDataPayloads = (tree: string) =>
  tree
    .split("\n")
    .map((line) => {
      const url = /^(\s*- \/url: )(.*)$/s.exec(line);
      return url ? url[1] + withoutDataPayload(url[2]!) : line;
    })
    .join("\n");

// The broker waits 15s for the host; a snapshot, retry included, answers well before.
const SNAPSHOT_TIMEOUT_MS = 10_000;
const FRAME_ANSWER_MS = 1_000;
const CATCH_UP_FRAMES = 30;
const CATCH_UP_LIMIT_MS = 2_000;

// Include password and CSS-masked text in open shadow roots, normalized like accessible text.
const DOTTED_SCRIPT = rawAsset("preview/maskedText.raw.js");

const pageChanged = () =>
  new ServerBrowserOperationError({
    tag: "PreviewAutomationExecutionError",
    message: "The page changed while capturing its snapshot. Take another snapshot.",
  });

type SnapshotStage = typeof PreviewAutomationSnapshotStage.Type;

/**
 * Running stages are counted, since a retry can overlap the previous attempt's unanswered
 * screenshot. A stage whose own timeout fired has stopped running but is still the cause.
 */
interface SnapshotStages {
  readonly running: Map<SnapshotStage, number>;
  readonly timedOut: Set<SnapshotStage>;
}

const snapshotTimedOut = (stages?: SnapshotStages) =>
  new ServerBrowserOperationError({
    tag: "PreviewAutomationTimeoutError",
    message: `Snapshot capture timed out after ${SNAPSHOT_TIMEOUT_MS}ms. Try the snapshot again.`,
    detail: {
      timeoutMs: SNAPSHOT_TIMEOUT_MS,
      pendingStages: stages ? [...new Set([...stages.timedOut, ...stages.running.keys()])] : [],
    },
  });

const frameUnanswered = () =>
  new ServerBrowserOperationError({
    tag: "PreviewAutomationTimeoutError",
    message: `A frame on the page didn't answer within ${FRAME_ANSWER_MS}ms, so its content couldn't be checked for hidden values. Try the snapshot again.`,
    detail: { timeoutMs: FRAME_ANSWER_MS, pendingStages: ["frames"] },
  });

const isTimeout = (cause: unknown) => cause instanceof Error && cause.name === "TimeoutError";

const VALUE_TOO_LONG = "A password field holds a value too long to hide, so no snapshot was taken.";

/** Reuse one CDP session per out-of-process frame across snapshots. */
const frameSessions = new WeakMap<Frame, Promise<CDPSession>>();

/** Returns undefined on failure or frame timeout. */
const answered = <A>(promise: Promise<A>, limitMs = FRAME_ANSWER_MS) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), limitMs);
  });
  return Promise.race([promise.catch(() => undefined), late]).finally(() => clearTimeout(timer));
};

const DETACHED_REF_TIMEOUT_MS = 250;

// Playwright single-quotes keys containing ': ' and leaves /.../ names unquoted. Recognize only its attributes so name text cannot spoof them.
const TREE_LINE =
  /^(\s*- '?[^\s"':]+)( "(?:[^"\\]|\\.)*"| \/(?:.*?\/)?)?((?: \[(?:active|aria-hidden|checked(?:=mixed)?|disabled|expanded|invalid(?:=grammar|=spelling)?|level=\d+|pressed(?:=mixed)?|selected|ref=(?:f\d+)?e\d+|cursor=pointer|box=-?\d+,-?\d+,\d+,\d+)\])*'?)(:.*)?$/;
const STRUCTURAL_REF = /\[ref=((?:f\d+)?e\d+)\]/;

const readIsolatedDotted = async (
  session: CDPSession,
  contextId: number,
): Promise<ReadonlyArray<string>> => {
  const { result, exceptionDetails } = await session.send("Runtime.evaluate", {
    contextId,
    expression: DOTTED_SCRIPT,
    returnByValue: true,
  });
  if (exceptionDetails) throw pageChanged();
  return result.value as Array<string>;
};

type SameProcessReader = {
  readonly before: ReadonlyArray<string> | undefined;
  readonly failedReason?: "timeout" | "changed" | undefined;
  readonly read: () => Promise<ReadonlyArray<string> | undefined>;
};

type OopifReader = {
  readonly before: ReadonlyArray<string> | undefined;
  readonly failedReason?: "timeout" | "changed" | undefined;
  readonly read: () => Promise<ReadonlyArray<string> | undefined>;
  readonly evict: () => void;
};

type DesktopOopifReader = {
  readonly before: ReadonlyArray<string> | undefined;
  readonly failedReason?: "timeout" | "changed" | undefined;
  readonly beforeDocHandle: ElementHandle | null;
  readonly read: () => Promise<ReadonlyArray<string> | undefined>;
};

const parseFilledIframes = (tree: string) => {
  const filledRefs: Array<string> = [];
  const refOwnerIframe = new Map<string, string>();
  const stack: Array<{ readonly indent: number; readonly iframeRef: string }> = [];
  for (const line of tree.split("\n")) {
    const indent = line.length - line.trimStart().length;
    while (stack.length > 0 && indent <= stack.at(-1)!.indent) {
      stack.pop();
    }
    const node = TREE_LINE.exec(line);
    const attrs = node?.[3];
    const nativeRef = attrs ? STRUCTURAL_REF.exec(attrs)?.[1] : undefined;
    const owner = stack.at(-1)?.iframeRef;
    if (owner !== undefined && nativeRef !== undefined) {
      refOwnerIframe.set(nativeRef, owner);
    }
    const role = node?.[1]?.trimStart();
    if (
      nativeRef !== undefined &&
      (role === "- iframe" || role === "- 'iframe") &&
      node?.[4] === ":"
    ) {
      filledRefs.push(nativeRef);
      stack.push({ indent, iframeRef: nativeRef });
    }
  }
  return { filledRefs, refOwnerIframe };
};

const racedWithFrameTimeout = <A>(
  promise: Promise<A>,
  limitMs = FRAME_ANSWER_MS,
): Promise<
  | { readonly status: "ok"; readonly value: A }
  | { readonly status: "timeout" }
  | { readonly status: "error"; readonly cause: unknown }
> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<{ readonly status: "timeout" }>((resolve) => {
    timer = setTimeout(() => resolve({ status: "timeout" }), limitMs);
  });
  return Promise.race([
    promise.then(
      (value) => ({ status: "ok" as const, value }),
      (cause: unknown) => ({ status: "error" as const, cause }),
    ),
    late,
  ]).finally(() => clearTimeout(timer));
};

type FrameTreeNode = {
  readonly frame: { readonly id: string };
  readonly childFrames?: ReadonlyArray<FrameTreeNode>;
};

const collectDescendantFrameIds = (root: FrameTreeNode): Array<string> => {
  const ids: Array<string> = [];
  const visit = (node: FrameTreeNode) => {
    for (const child of node.childFrames ?? []) {
      ids.push(child.frame.id);
      visit(child);
    }
  };
  visit(root);
  return ids;
};

/**
 * Isolated worlds prevent spoofing; desktop out-of-process frames fall back to page worlds.
 * Same-document history updates succeed, while any cross-document navigation, process swap,
 * frame attachment, detachment, or value change fails closed.
 */
const openReaders = async (
  page: Page,
  cdp: CDPSession,
  state: PageRefState,
  onOopifSession: (session: CDPSession) => void,
  hasChildChange: () => boolean,
  registerDocCleanup: (handle: ElementHandle) => void,
  observedValues: Set<string>,
) => {
  const recordObserved = (list: ReadonlyArray<string>) => {
    for (const value of list) observedValues.add(value);
    return list;
  };
  const beforeFrames = page.frames();
  const beforeFramesSet = new Set(beforeFrames);

  type OwnerEntry = CDPSession | null | undefined | "timeout" | "error";
  const owners = new Map<Frame, OwnerEntry>();
  const oopifSessionPromises = new Map<Frame, Promise<CDPSession>>();
  const sameProcessBySession = new Map<CDPSession, Map<string, SameProcessReader>>();
  const sameProcessDocHandles = new Map<Frame, ElementHandle>();
  const oopifReadersByFrame = new Map<Frame, OopifReader>();
  const desktopReadersByFrame = new Map<Frame, DesktopOopifReader>();

  // Attach child CDP sessions before reading frame trees so process swaps cannot leave a frame unread.
  await Promise.all(
    beforeFrames.map(async (frame) => {
      if (frame === page.mainFrame()) {
        owners.set(frame, cdp);
        return;
      }
      if (typeof page.context !== "function") {
        owners.set(frame, undefined);
        return;
      }
      const cached = frameSessions.get(frame);
      const sessionPromise = cached ?? page.context().newCDPSession(frame);
      if (!cached) frameSessions.set(frame, sessionPromise);
      const outcome = await racedWithFrameTimeout(sessionPromise);
      if (outcome.status === "ok") {
        const session = outcome.value;
        if (!cached && typeof session.once === "function") {
          session.once("close", () => {
            if (frameSessions.get(frame) === sessionPromise) frameSessions.delete(frame);
          });
        }
        owners.set(frame, session);
        oopifSessionPromises.set(frame, sessionPromise);
        return;
      }
      if (frameSessions.get(frame) === sessionPromise) frameSessions.delete(frame);
      if (outcome.status === "timeout") {
        if (!cached) {
          void sessionPromise.then(
            (late) => late.detach().catch(Function.constVoid),
            Function.constVoid,
          );
        }
        owners.set(frame, "timeout");
        return;
      }
      const message = String(outcome.cause);
      if (message.includes("Only this preview tab's page can be attached")) {
        owners.set(frame, null);
        return;
      }
      if (message.includes("does not have a separate CDP session")) {
        owners.set(frame, undefined);
        return;
      }
      owners.set(frame, "error");
    }),
  );

  const ownerOf = (frame: Frame): CDPSession | null | "timeout" | "error" => {
    const owner = owners.get(frame);
    if (owner !== undefined) return owner;
    const parent = frame.parentFrame();
    return parent ? ownerOf(parent) : null;
  };

  const assertStillSameProcess = async (frame: Frame) => {
    if (frame.isDetached()) throw pageChanged();
    if (typeof page.context !== "function") throw pageChanged();
    const probePromise = page.context().newCDPSession(frame);
    const outcome = await racedWithFrameTimeout(probePromise, 500);
    if (outcome.status === "ok") {
      void outcome.value.detach().catch(Function.constVoid);
      throw pageChanged();
    }
    if (outcome.status === "timeout") {
      void probePromise.then((late) => late.detach().catch(Function.constVoid), Function.constVoid);
      throw pageChanged();
    }
    if (!String(outcome.cause).includes("does not have a separate CDP session")) {
      throw pageChanged();
    }
  };

  const main = await (async () => {
    const { frameTree } = await cdp.send("Page.getFrameTree");
    const world = await cdp.send("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id,
      worldName: "t3-preview",
    });
    return {
      frameId: frameTree.frame.id,
      contextId: world.executionContextId,
      frameTree,
    };
  })().catch(() => Promise.reject(pageChanged()));
  state.mainFrameId = main.frameId;

  const readMain = () =>
    readIsolatedDotted(cdp, main.contextId).then(recordObserved, () =>
      Promise.reject(pageChanged()),
    );

  const initDesktopReader = async (frame: Frame) => {
    const read = () =>
      answered((frame.evaluate(DOTTED_SCRIPT) as Promise<Array<string>>).then(recordObserved));
    const beforeDocHandle = await grabDocHandle(frame, registerDocCleanup);
    const beforeOutcome = await racedWithFrameTimeout(
      (frame.evaluate(DOTTED_SCRIPT) as Promise<Array<string>>).then(recordObserved),
    );
    desktopReadersByFrame.set(frame, {
      before: beforeOutcome.status === "ok" ? beforeOutcome.value : undefined,
      failedReason:
        beforeOutcome.status === "ok"
          ? undefined
          : beforeOutcome.status === "timeout"
            ? "timeout"
            : "changed",
      beforeDocHandle,
      read,
    });
  };

  const initOopifReader = async (
    frame: Frame,
    session: CDPSession,
    sessionPromise: Promise<CDPSession>,
  ) => {
    const evict = () => {
      if (frameSessions.get(frame) === sessionPromise) {
        frameSessions.delete(frame);
        void session.detach().catch(Function.constVoid);
      }
    };
    onOopifSession(session);
    const pageEnabled = await ensureOopifPageEnabled(session);
    if (pageEnabled !== "ok") {
      evict();
      oopifReadersByFrame.set(frame, {
        before: undefined,
        failedReason: pageEnabled === "timeout" ? "timeout" : "changed",
        read: async () => undefined,
        evict,
      });
      return;
    }
    const treeOutcome = await racedWithFrameTimeout(session.send("Page.getFrameTree"));
    if (treeOutcome.status !== "ok") {
      evict();
      oopifReadersByFrame.set(frame, {
        before: undefined,
        failedReason: treeOutcome.status === "timeout" ? "timeout" : "changed",
        read: async () => undefined,
        evict,
      });
      return;
    }
    const frameTree = treeOutcome.value.frameTree;
    const frameId = frameTree.frame.id;
    const worldOutcome = await racedWithFrameTimeout(
      session.send("Page.createIsolatedWorld", { frameId, worldName: "t3-preview" }),
    );
    if (worldOutcome.status !== "ok") {
      evict();
      oopifReadersByFrame.set(frame, {
        before: undefined,
        failedReason: worldOutcome.status === "timeout" ? "timeout" : "changed",
        read: async () => undefined,
        evict,
      });
      return;
    }
    const contextId = worldOutcome.value.executionContextId;
    const read = () => answered(readIsolatedDotted(session, contextId).then(recordObserved));
    const [beforeOutcome] = await Promise.all([
      racedWithFrameTimeout(readIsolatedDotted(session, contextId).then(recordObserved)),
      openSameProcessChildren(frame, session, frameTree),
    ]);
    const before = beforeOutcome.status === "ok" ? beforeOutcome.value : undefined;
    if (before === undefined) evict();
    oopifReadersByFrame.set(frame, {
      before,
      failedReason:
        beforeOutcome.status === "ok"
          ? undefined
          : beforeOutcome.status === "timeout"
            ? "timeout"
            : "changed",
      read,
      evict,
    });
  };

  const openSameProcessChildren = async (
    rootFrame: Frame,
    session: CDPSession,
    frameTree: FrameTreeNode,
  ) => {
    const descendantIds = collectDescendantFrameIds(frameTree);
    // Reconcile against attached beforeFrames owned by this session so swapped frames cannot go unread.
    const liveOwned = beforeFrames.filter(
      (frame) =>
        frame !== rootFrame && owners.get(frame) === undefined && ownerOf(frame) === session,
    );
    if (liveOwned.some((frame) => frame.isDetached())) throw pageChanged();
    if (descendantIds.length < liveOwned.length) throw pageChanged();
    if (
      liveOwned.length > 0 &&
      (session !== cdp ||
        hasChildChange() ||
        page.frames().some((frame) => !beforeFramesSet.has(frame)))
    ) {
      await Promise.all(liveOwned.map((frame) => assertStillSameProcess(frame)));
    }
    // Capture document identity before reading values so a filled same-process frame navigating before ariaSnapshot is caught.
    if (liveOwned.length > 0) {
      await Promise.all(
        liveOwned.map(async (frame) => {
          if (frame.isDetached()) throw pageChanged();
          const handle = await grabDocHandle(frame, registerDocCleanup);
          if (handle) sameProcessDocHandles.set(frame, handle);
        }),
      );
    }
    const readers = new Map<string, SameProcessReader>();
    sameProcessBySession.set(session, readers);
    if (descendantIds.length === 0) return;
    await Promise.all(
      descendantIds.map(async (frameId) => {
        const worldOutcome = await racedWithFrameTimeout(
          session.send("Page.createIsolatedWorld", { frameId, worldName: "t3-preview" }),
        );
        if (worldOutcome.status !== "ok") {
          readers.set(frameId, {
            before: undefined,
            failedReason: worldOutcome.status === "timeout" ? "timeout" : "changed",
            read: async () => undefined,
          });
          return;
        }
        const contextId = worldOutcome.value.executionContextId;
        const read = () => answered(readIsolatedDotted(session, contextId).then(recordObserved));
        const beforeOutcome = await racedWithFrameTimeout(
          readIsolatedDotted(session, contextId).then(recordObserved),
        );
        readers.set(frameId, {
          before: beforeOutcome.status === "ok" ? beforeOutcome.value : undefined,
          failedReason:
            beforeOutcome.status === "ok"
              ? undefined
              : beforeOutcome.status === "timeout"
                ? "timeout"
                : "changed",
          read,
        });
      }),
    );
  };

  const beforeMainPromise = readMain();
  const childInitPromises: Array<Promise<void>> = [
    openSameProcessChildren(page.mainFrame(), cdp, main.frameTree),
  ];

  for (const frame of beforeFrames) {
    if (frame === page.mainFrame()) continue;
    const own = owners.get(frame);
    if (own && typeof own === "object") {
      childInitPromises.push(initOopifReader(frame, own, oopifSessionPromises.get(frame)!));
      continue;
    }
    if (own === "timeout" || own === "error") {
      oopifReadersByFrame.set(frame, {
        before: undefined,
        failedReason: own === "timeout" ? "timeout" : "changed",
        read: async () => undefined,
        evict: Function.constVoid,
      });
      continue;
    }
    if (ownerOf(frame) === null) {
      childInitPromises.push(initDesktopReader(frame));
    }
  }

  const [beforeMain] = await Promise.all([beforeMainPromise, ...childInitPromises]);

  return {
    hasCrossDocChildNavigation: async (
      frames: Iterable<Frame>,
      frameDocHandles: ReadonlyMap<Frame, ElementHandle>,
    ) => {
      const changed = () =>
        hasChildChange() || page.frames().some((frame) => !beforeFramesSet.has(frame));
      if (changed()) return true;
      for (const [frame, desktop] of desktopReadersByFrame) {
        if (
          frame.isDetached() ||
          !desktop.beforeDocHandle ||
          !(await isSameDocument(desktop.beforeDocHandle))
        ) {
          return true;
        }
      }
      for (const frame of frames) {
        if (frame.isDetached()) return true;
        const docHandle = frameDocHandles.get(frame);
        if (!docHandle || !(await isSameDocument(docHandle))) return true;
        if (!desktopReadersByFrame.has(frame) && !oopifReadersByFrame.has(frame)) {
          const sameProcessBeforeDoc = sameProcessDocHandles.get(frame);
          if (!sameProcessBeforeDoc || !(await isSameDocument(sameProcessBeforeDoc))) return true;
        }
      }
      return changed();
    },
    verifyAfter: async (
      tree: string,
      track: <A>(stage: SnapshotStage, operation: () => Promise<A>) => Promise<A>,
      registerCleanup: (stop: () => void) => void,
      isPublished: () => boolean,
    ) => {
      if (hasChildChange() || page.frames().some((frame) => !beforeFramesSet.has(frame))) {
        throw pageChanged();
      }
      const afterMain = await track("frames", () => readMain());
      if (JSON.stringify(afterMain) !== JSON.stringify(beforeMain)) {
        throw pageChanged();
      }

      const { filledRefs, refOwnerIframe } = parseFilledIframes(tree);
      const values: Array<string> = [...afterMain];
      const iframeRefToFrame = new Map<string, Frame>();
      const frameDocHandles = new Map<Frame, ElementHandle>();
      const createdHandles: Array<ElementHandle> = [];
      let handlesDisposed = false;
      const disposeCollectedHandles = () => {
        handlesDisposed = true;
        for (const handle of createdHandles) disposeDocHandle(handle);
        createdHandles.length = 0;
        frameDocHandles.clear();
      };
      registerCleanup(() => {
        if (!isPublished()) disposeCollectedHandles();
      });

      try {
        if (filledRefs.length > 0) {
          const resolved = await track("frames", () =>
            Promise.all(
              filledRefs.map(async (ref) => {
                const iframe = await page
                  .locator(`aria-ref=${ref}`)
                  .elementHandle({ timeout: DETACHED_REF_TIMEOUT_MS })
                  .catch(() => null);
                if (!iframe) throw pageChanged();
                try {
                  const frameOutcome = await racedWithFrameTimeout(
                    iframe.contentFrame(),
                    DETACHED_REF_TIMEOUT_MS,
                  );
                  const frame = frameOutcome.status === "ok" ? frameOutcome.value : null;
                  if (!frame || frame.isDetached() || !beforeFramesSet.has(frame)) {
                    throw pageChanged();
                  }
                  const docHandle = await frame
                    .locator(":root")
                    .elementHandle({ timeout: DETACHED_REF_TIMEOUT_MS })
                    .catch(() => null);
                  if (!docHandle) throw pageChanged();
                  if (handlesDisposed) {
                    disposeDocHandle(docHandle);
                    throw pageChanged();
                  }
                  createdHandles.push(docHandle);
                  return { ref, frame, docHandle };
                } finally {
                  void iframe.dispose().catch(Function.constVoid);
                }
              }),
            ),
          );
          const filledSameProcess: Array<Frame> = [];
          for (const { ref, frame, docHandle } of resolved) {
            iframeRefToFrame.set(ref, frame);
            const existing = frameDocHandles.get(frame);
            if (existing) disposeDocHandle(docHandle);
            else frameDocHandles.set(frame, docHandle);
            if (!oopifReadersByFrame.has(frame) && !desktopReadersByFrame.has(frame)) {
              const owner = ownerOf(frame);
              if (owner === "timeout") throw frameUnanswered();
              if (!owner || typeof owner !== "object" || !sameProcessBySession.has(owner)) {
                throw pageChanged();
              }
              if (!sameProcessDocHandles.has(frame)) throw pageChanged();
              filledSameProcess.push(frame);
            }
          }
          if (filledSameProcess.length > 0) {
            await track("frames", () =>
              Promise.all(
                filledSameProcess.map(async (frame) => {
                  const beforeDoc = sameProcessDocHandles.get(frame);
                  if (!beforeDoc || !(await isSameDocument(beforeDoc))) throw pageChanged();
                }),
              ),
            );
          }
        }

        // Validate synchronous preconditions before launching any async reads to avoid unhandled rejections.
        const frameChecks: Array<() => Promise<ReadonlyArray<string>>> = [];

        for (const [frame, oopif] of oopifReadersByFrame) {
          if (frame.isDetached() || hasChildChange()) throw pageChanged();
          if (oopif.before === undefined) {
            throw oopif.failedReason === "changed" ? pageChanged() : frameUnanswered();
          }
          const beforeRead = oopif.before;
          frameChecks.push(async () => {
            const after = await track("frames", () => oopif.read());
            if (after === undefined) {
              oopif.evict();
              throw hasChildChange() || frame.isDetached() ? pageChanged() : frameUnanswered();
            }
            if (JSON.stringify(after) !== JSON.stringify(beforeRead)) {
              throw pageChanged();
            }
            return after;
          });
        }

        for (const [frame, desktop] of desktopReadersByFrame) {
          if (frame.isDetached() || hasChildChange()) throw pageChanged();
          if (desktop.before === undefined) {
            throw desktop.failedReason === "changed" ? pageChanged() : frameUnanswered();
          }
          if (!desktop.beforeDocHandle) throw pageChanged();
          const beforeRead = desktop.before;
          const beforeDocHandle = desktop.beforeDocHandle;
          frameChecks.push(async () => {
            if (!(await track("frames", () => isSameDocument(beforeDocHandle)))) {
              throw pageChanged();
            }
            const after = await track("frames", () => desktop.read());
            if (after === undefined) {
              throw hasChildChange() || frame.isDetached() ? pageChanged() : frameUnanswered();
            }
            if (!(await track("frames", () => isSameDocument(beforeDocHandle)))) {
              throw pageChanged();
            }
            if (JSON.stringify(after) !== JSON.stringify(beforeRead)) {
              throw pageChanged();
            }
            return after;
          });
        }

        for (const readers of sameProcessBySession.values()) {
          for (const reader of readers.values()) {
            if (reader.before === undefined) {
              throw reader.failedReason === "changed" ? pageChanged() : frameUnanswered();
            }
            const beforeRead = reader.before;
            frameChecks.push(async () => {
              const after = await track("frames", () => reader.read());
              if (after === undefined) {
                throw hasChildChange() ? pageChanged() : frameUnanswered();
              }
              if (JSON.stringify(after) !== JSON.stringify(beforeRead)) {
                throw pageChanged();
              }
              return after;
            });
          }
        }

        if (frameChecks.length > 0) {
          const childValues = await Promise.all(frameChecks.map((run) => run()));
          for (const list of childValues) values.push(...list);
        }
        if (hasChildChange() || page.frames().some((frame) => !beforeFramesSet.has(frame))) {
          throw pageChanged();
        }

        return { values, refOwnerIframe, iframeRefToFrame, frameDocHandles };
      } catch (cause) {
        disposeCollectedHandles();
        throw cause;
      }
    },
  };
};

/** Short values need word boundaries to avoid masking unrelated text. */
const dottedPattern = (values: ReadonlyArray<string>) => {
  const sources = values
    .flatMap((value) => {
      const json = JSON.stringify(value).slice(1, -1);
      // Playwright writes control characters like JSON does, with \xNN for the unnamed ones.
      const quoted = value.replace(/[\\"\p{Cc}]/gu, (char) =>
        '\\"\b\f\n\r\t'.includes(char)
          ? JSON.stringify(char).slice(1, -1)
          : `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`,
      );
      const forms = [value, json, quoted].flatMap((form) => [form, form.replaceAll("'", "''")]);
      return [...new Set(forms)].map((form) => ({ form, word: value.length < 4 }));
    })
    // Longest first, so a form inside another never leaves the rest showing.
    .toSorted((a, b) => b.form.length - a.form.length)
    .map(({ form, word }) => {
      const literal = form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return word ? `(?<![\\p{L}\\p{N}_])${literal}(?![\\p{L}\\p{N}_])` : literal;
    });
  if (sources.length === 0) return undefined;
  const pattern = new RegExp(sources.join("|"), "gu");
  try {
    // Force regex compilation for one-byte and two-byte strings now; size errors name every value.
    pattern.test("");
    pattern.test("\u2022");
  } catch {
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationExecutionError",
      message: VALUE_TOO_LONG,
    });
  }
  return pattern;
};

/** Preserve roles and attributes so refs work; unquoted /.../ names can make matches cross boundaries. */
const maskTreeLine = (
  line: string,
  dotted: RegExp | undefined,
  rewriteAttrs: (attrs: string) => string,
) => {
  const node = TREE_LINE.exec(line);
  if (!node) return dotted ? line.replace(dotted, MASKED_VALUE) : line;
  const name = node[1]!.length;
  const attributes = name + (node[2]?.length ?? 0);
  const end = attributes + (node[3]?.length ?? 0);
  if (!dotted) {
    const attrs = node[3] ? rewriteAttrs(node[3]) : "";
    return `${node[1]}${node[2] ?? ""}${attrs}${node[4] ?? ""}`;
  }
  const kept = (from: number, to: number) => to <= name || (from >= attributes && to <= end);
  let out = "";
  let cursor = 0;
  const appendSegment = (from: number, to: number) => {
    if (from >= to) return;
    const attrFrom = Math.max(from, attributes);
    const attrTo = Math.min(to, end);
    if (attrFrom < attrTo) {
      out +=
        line.slice(from, attrFrom) +
        rewriteAttrs(line.slice(attrFrom, attrTo)) +
        line.slice(attrTo, to);
      return;
    }
    out += line.slice(from, to);
  };
  dotted.lastIndex = 0;
  for (const match of line.matchAll(dotted)) {
    const from = match.index;
    const to = from + match[0].length;
    if (kept(from, to)) continue;
    appendSegment(cursor, from);
    out += MASKED_VALUE;
    cursor = to;
  }
  appendSegment(cursor, line.length);
  return out;
};

type FrameElement = {
  readonly offsetWidth: number;
  readonly offsetHeight: number;
  readonly clientLeft: number;
  readonly clientTop: number;
  getBoundingClientRect(): { readonly width: number; readonly height: number };
};

// Serialized into the page's main world, so it must not reference module scope.
const frameContentOffset = (element: unknown) => {
  const iframe = element as FrameElement;
  const style = (
    globalThis as unknown as {
      getComputedStyle: (element: unknown) => {
        readonly paddingLeft: string;
        readonly paddingTop: string;
      };
    }
  ).getComputedStyle(iframe);
  const rect = iframe.getBoundingClientRect();
  const scaleX = rect.width / iframe.offsetWidth || 1;
  const scaleY = rect.height / iframe.offsetHeight || 1;
  return {
    x: (iframe.clientLeft + Number.parseFloat(style.paddingLeft)) * scaleX,
    y: (iframe.clientTop + Number.parseFloat(style.paddingTop)) * scaleY,
    scaleX,
    scaleY,
  };
};

const TREE_BOX = / \[box=(-?\d+),(-?\d+),(\d+),(\d+)\]/;

/** Playwright measures boxes from their own frame's corner; clicks by coordinates use the page's viewport. */
const withViewportBoxes = async (page: Page, tree: string) => {
  if (page.frames().length === 1) return tree;
  const lines = await Promise.all(
    tree.split("\n").map(async (line) => {
      const node = TREE_LINE.exec(line);
      const attributes = node?.[3] ?? "";
      const box = TREE_BOX.exec(attributes)?.slice(1).map(Number);
      if (!node || !box) return { line };
      const ref =
        /^\s*- iframe$/.test(node[1]!) && node[4] === ":" && /\[ref=(\w+)\]/.exec(attributes);
      const content = ref
        ? await page.locator(`aria-ref=${ref[1]}`).evaluate(frameContentOffset, undefined, {
            timeout: 2_000,
          })
        : undefined;
      const start = node[1]!.length + (node[2]?.length ?? 0);
      return { line, box, attributes, start, content };
    }),
  );
  const enclosing: Array<{ indent: number; x: number; y: number; scaleX: number; scaleY: number }> =
    [];
  return lines
    .map(({ line, box, attributes, start, content }) => {
      const indent = line.search(/\S/);
      while (enclosing.length > 0 && indent <= enclosing.at(-1)!.indent) enclosing.pop();
      if (!box) return line;
      const frame = enclosing.at(-1) ?? { x: 0, y: 0, scaleX: 1, scaleY: 1 };
      const [left, top, width, height] = box as [number, number, number, number];
      const x = frame.x + left * frame.scaleX;
      const y = frame.y + top * frame.scaleY;
      if (content) {
        enclosing.push({
          indent,
          x: x + content.x * frame.scaleX,
          y: y + content.y * frame.scaleY,
          scaleX: frame.scaleX * content.scaleX,
          scaleY: frame.scaleY * content.scaleY,
        });
      }
      const shifted = [x, y, width * frame.scaleX, height * frame.scaleY].map(Math.round);
      return (
        line.slice(0, start) +
        attributes.replace(TREE_BOX, ` [box=${shifted.join(",")}]`) +
        line.slice(start + attributes.length)
      );
    })
    .join("\n");
};

/** Chromium sizes the capture, so the reported size is read from the PNG header. */
const pngSize = (base64: string) => {
  const header = Buffer.from(base64.slice(0, 32), "base64");
  return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
};

const jpegSize = (base64: string) => {
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8)
    throw new Error("Invalid JPEG screenshot.");
  let offset = 2;
  while (offset < bytes.length) {
    if (bytes[offset++] !== 0xff) throw new Error("Invalid JPEG screenshot.");
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === undefined || marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) break;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) break;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 7) break;
      const height = bytes.readUInt16BE(offset + 3);
      const width = bytes.readUInt16BE(offset + 5);
      if (width && height) return { width, height };
      break;
    }
    offset += length;
  }
  throw new Error("Invalid JPEG screenshot.");
};

const scaledSize = (size: { readonly width: number; readonly height: number }, scale: number) =>
  scale < 1
    ? { width: Math.round(size.width * scale), height: Math.round(size.height * scale) }
    : size;

/**
 * A page's display ratio and CSS viewport, read in an isolated world since page script can
 * reassign `devicePixelRatio`, `innerWidth`, and `innerHeight` in its own, and its page zoom.
 */
const readPageMetrics = async (cdp: CDPSession) => {
  const { frameTree } = await cdp.send("Page.getFrameTree");
  const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: "t3-preview-metrics",
  });
  let { cssVisualViewport } = await cdp.send("Page.getLayoutMetrics");
  // Desktop zoom applies asynchronously; bracket the CSS metrics to reject a torn read.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const zoom = cssVisualViewport.zoom ?? 1;
    const { result } = await cdp.send("Runtime.evaluate", {
      expression: "({ ratio: devicePixelRatio, width: innerWidth, height: innerHeight })",
      contextId: executionContextId,
      returnByValue: true,
    });
    ({ cssVisualViewport } = await cdp.send("Page.getLayoutMetrics"));
    if ((cssVisualViewport.zoom ?? 1) === zoom) {
      const { ratio, width, height } = result.value as {
        readonly ratio: number;
        readonly width: number;
        readonly height: number;
      };
      return { ratio, width, height, zoom };
    }
  }
  throw new Error(
    "The page's zoom kept changing while the snapshot read its size. Try the snapshot again.",
  );
};

/** Runs in the page's own isolated world, as the server has no image library. */
const SHRINK_IMAGE = rawAsset("preview/shrinkImage.raw.js");

const shrinkImage = async (
  cdp: CDPSession,
  encoded: string,
  mimeType: "image/png" | "image/jpeg",
  width: number,
  height: number,
  quality?: number,
) => {
  const { frameTree } = await cdp.send("Page.getFrameTree");
  const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: "t3-preview-screenshot",
  });
  const { result, exceptionDetails } = await cdp.send("Runtime.callFunctionOn", {
    functionDeclaration: SHRINK_IMAGE,
    executionContextId,
    arguments: [
      { value: encoded },
      { value: mimeType },
      { value: width },
      { value: height },
      ...(quality === undefined ? [] : [{ value: quality }]),
    ],
    awaitPromise: true,
    returnByValue: true,
  });
  if (exceptionDetails) throw new Error("The snapshot could not shrink its screenshot.");
  return result.value as string;
};

// Never pass a clip scale: Chromium mirrors the top-left of the page into a `backdrop-filter`
// in any capture it shrinks.
export const captureViewport = async (
  cdp: CDPSession,
  options: {
    readonly format: "png" | "jpeg";
    readonly quality?: number;
    readonly maxWidth?: number;
    readonly maxHeight?: number;
    readonly timeoutMs?: number;
  },
) => {
  const timeoutMs = options.timeoutMs ?? SCREENSHOT_TIMEOUT_MS;
  const deadline = performance.now() + timeoutMs;
  const capture = cdp.send("Page.captureScreenshot", {
    format: options.format,
    ...(options.quality === undefined ? {} : { quality: options.quality }),
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new ServerBrowserOperationError({
            tag: "PreviewAutomationExecutionError",
            message:
              "The browser is not producing screenshot frames. For a desktop tab, show or restore the T3 Code window and try again.",
          }),
        ),
      timeoutMs,
    );
  });
  // Hidden native guests can leave CDP captures pending forever. This deadline also
  // releases a viewer's still-capture lock, which an agent snapshot may be waiting for.
  const { data } = await Promise.race([capture, expired]).finally(() => clearTimeout(timer));
  if (
    options.format !== "jpeg" ||
    (options.maxWidth === undefined && options.maxHeight === undefined)
  ) {
    return data;
  }
  let size: { readonly width: number; readonly height: number };
  try {
    size = jpegSize(data);
  } catch {
    return data;
  }
  const maxWidth = options.maxWidth ?? size.width;
  const maxHeight = options.maxHeight ?? size.height;
  if (size.width <= maxWidth && size.height <= maxHeight) {
    return data;
  }
  const shrinkBudgetMs = Math.min(SHRINK_STILL_TIMEOUT_MS, deadline - performance.now());
  if (shrinkBudgetMs <= 0) {
    return data;
  }
  const scale = Math.min(maxWidth / size.width, maxHeight / size.height);
  const width = Math.max(1, Math.round(size.width * scale));
  const height = Math.max(1, Math.round(size.height * scale));
  let shrinkTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const shrunk = shrinkImage(
      cdp,
      data,
      "image/jpeg",
      width,
      height,
      options.quality === undefined
        ? undefined
        : Math.min(1, Math.max(0.01, options.quality / 100)),
    );
    shrunk.catch(Function.constVoid);
    return await Promise.race([
      shrunk,
      new Promise<string>((resolve) => {
        shrinkTimer = setTimeout(() => resolve(data), shrinkBudgetMs);
      }),
    ]);
  } catch {
    return data;
  } finally {
    clearTimeout(shrinkTimer);
  }
};

/**
 * Resolves once the page has drawn `frames` frames and every finite animation has ended. One that
 * the page pauses never ends, so the script stops waiting for it.
 */
const settle = (cdp: CDPSession, frames = 2) =>
  cdp.send("Runtime.evaluate", {
    expression: `(async () => {
      const paint = async (frames) => {
        while (frames-- > 0) await new Promise(requestAnimationFrame);
      };
      await paint(${frames});
      const ended = Promise.allSettled(document.getAnimations()
        .filter(animation => animation.playState === "running" && animation.effect?.getComputedTiming().iterations !== Infinity)
        .map(animation => animation.finished));
      await Promise.race([ended, new Promise(resolve => setTimeout(resolve, ${CATCH_UP_LIMIT_MS}))]);
      await paint(2);
    })()`,
    awaitPromise: true,
  });

/**
 * Gives a page that paints again half a second for what it put off: animations, observers, frame
 * callbacks, and what many pages fetch once they are visible. An agent then sees what a page that
 * never stopped shows.
 */
export const catchUp = (page: Page, cdp: CDPSession) =>
  answered(
    settle(cdp, CATCH_UP_FRAMES).catch(async () => {
      // The page reloaded, as Vite's do after a server restart. Playwright hears of that after `cdp`.
      await settle(cdp);
      await page.waitForLoadState();
      await settle(cdp);
    }),
    CATCH_UP_LIMIT_MS,
  );

// Shows the destination of finite transitions, not their initially transparent frame.
export const captureFinalRecordingFrame = (cdp: CDPSession, quality: number) =>
  answered(settle(cdp).then(() => captureViewport(cdp, { format: "jpeg", quality })));

const shrinkPng = (cdp: CDPSession, png: string, scale: number) => {
  const size = pngSize(png);
  return shrinkImage(
    cdp,
    png,
    "image/png",
    Math.round(size.width * scale),
    Math.round(size.height * scale),
  );
};

type SnapshotInput = {
  readonly page: Page;
  readonly cdp: CDPSession;
  /** Headless pages render at the scale the server set; a desktop page at its display's. */
  readonly renderScale: number | "display";
  readonly fullScreenshot?: boolean | undefined;
  readonly consoleEntries: ReadonlyArray<PreviewAutomationConsoleEntry>;
  readonly networkEntries: ReadonlyArray<PreviewAutomationNetworkEntry>;
  readonly actionTimeline: PreviewAutomationSnapshot["actionTimeline"];
};

/** The scale a page renders at and its viewport in device-independent pixels. */
const renderingOf = async (input: SnapshotInput) => {
  if (input.renderScale !== "display") {
    const viewport = input.page.viewportSize() ?? { width: 1280, height: 800 };
    return { renderScale: input.renderScale, viewport };
  }
  // The display ratio a desktop page reports includes its page zoom, and its sizes are CSS pixels.
  const page = await readPageMetrics(input.cdp);
  return {
    renderScale: page.ratio / page.zoom,
    viewport: {
      width: Math.round(page.width * page.zoom),
      height: Math.round(page.height * page.zoom),
    },
  };
};

const capture = async (
  input: SnapshotInput,
  deadline: number,
  stages: SnapshotStages,
  metadataOnly: boolean,
  signal: AbortSignal,
  observedValues: Set<string>,
) => {
  const { running } = stages;
  const track = async <A>(stage: SnapshotStage, operation: () => Promise<A>) => {
    running.set(stage, (running.get(stage) ?? 0) + 1);
    try {
      const result = await operation();
      stages.timedOut.delete(stage);
      return result;
    } catch (cause) {
      if (isTimeout(cause)) stages.timedOut.add(stage);
      throw cause;
    } finally {
      const count = (running.get(stage) ?? 1) - 1;
      if (count === 0) running.delete(stage);
      else running.set(stage, count);
    }
  };
  const { renderScale, viewport } = await track("metrics", () => renderingOf(input));
  // A late metrics reply must not begin a capture after viewers have resumed.
  if (Date.now() >= deadline) throw snapshotTimedOut();
  const scale = Math.min(1, MAX_SCREENSHOT_WIDTH / (viewport.width * renderScale));
  const state = await track("frames", () => refsFor(input.page, input.cdp));
  invalidateRefs(input.page);
  const generation = state.generation;
  let childChanged = false;
  const hasChildChange = () => childChanged;
  const cleanups: Array<() => void> = [];
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    for (const stop of cleanups) stop();
    cleanups.length = 0;
  };
  const registerCleanup = (stop: () => void) => {
    if (cleaned) {
      stop();
      return;
    }
    cleanups.push(stop);
  };
  if (signal.aborted) throw snapshotTimedOut(stages);
  signal.addEventListener("abort", cleanup, { once: true });
  cleanups.push(() => signal.removeEventListener("abort", cleanup));

  const onChildDetach = (frame: Frame) => {
    if (frame !== input.page.mainFrame()) childChanged = true;
  };
  input.page.on("framedetached", onChildDetach);
  if (typeof input.page.off === "function") {
    cleanups.push(() => {
      input.page.off("framedetached", onChildDetach);
    });
  }
  if (typeof input.cdp.on === "function" && state.cdpWatched.has(input.cdp)) {
    const onCdpFrameNav = ({
      frame,
    }: {
      readonly frame: { readonly id: string; readonly parentId?: string };
    }) => {
      if (frame.parentId) childChanged = true;
    };
    const onCdpFrameDetached = ({
      reason,
    }: {
      readonly frameId: string;
      readonly reason?: string;
    }) => {
      if (reason === "swap") childChanged = true;
    };
    input.cdp.on("Page.frameNavigated", onCdpFrameNav);
    input.cdp.on("Page.frameDetached", onCdpFrameDetached);
    if (typeof input.cdp.off === "function") {
      cleanups.push(() => {
        input.cdp.off("Page.frameNavigated", onCdpFrameNav);
        input.cdp.off("Page.frameDetached", onCdpFrameDetached);
      });
    }
  } else {
    const onChildNav = (frame: Frame) => {
      if (frame !== input.page.mainFrame()) childChanged = true;
    };
    input.page.on("framenavigated", onChildNav);
    if (typeof input.page.off === "function") {
      cleanups.push(() => {
        input.page.off("framenavigated", onChildNav);
      });
    }
  }
  const onOopifSession = (session: CDPSession) => {
    if (cleaned || typeof session.on !== "function") return;
    const onNav = () => {
      childChanged = true;
    };
    const onDetach = ({ reason }: { readonly frameId: string; readonly reason?: string }) => {
      if (reason === "swap") childChanged = true;
    };
    const onClose = () => {
      childChanged = true;
    };
    session.on("Page.frameNavigated", onNav);
    session.on("Page.frameDetached", onDetach);
    if (typeof session.once === "function") session.once("close", onClose);
    if (typeof session.off === "function") {
      cleanups.push(() => {
        session.off("Page.frameNavigated", onNav);
        session.off("Page.frameDetached", onDetach);
        session.off("close", onClose);
      });
    }
  };

  try {
    const registerDocCleanup = (handle: ElementHandle) => {
      registerCleanup(() => disposeDocHandle(handle));
    };
    const readers = await track("frames", () =>
      openReaders(
        input.page,
        input.cdp,
        state,
        onOopifSession,
        hasChildChange,
        registerDocCleanup,
        observedValues,
      ),
    );
    // Bracket the tree with value reads to detect changes; await tree completion before retrying failed captures.
    const pageAndScreenshot = Promise.all([
      track(
        "page state",
        () =>
          input.page.evaluate(SNAPSHOT_SCRIPT) as Promise<
            Pick<PreviewAutomationSnapshot, "url" | "title" | "loading" | "visibleText">
          >,
      ),
      // A cheap real frame still sizes the screenshot; computing it from metrics drifted from the PNG.
      track("screenshot", () =>
        metadataOnly
          ? captureViewport(input.cdp, { format: "jpeg", quality: 10 }).then((data) => ({
              data,
              full: undefined,
            }))
          : captureViewport(input.cdp, { format: "png" }).then(async (full) =>
              scale < 1
                ? {
                    data: await shrinkPng(input.cdp, full, scale),
                    full: input.fullScreenshot ? full : undefined,
                  }
                : { data: full, full: undefined },
            ),
      ),
    ]);
    void pageAndScreenshot.catch(Function.constVoid);
    // Leaves time for the second read; a frame that never loads holds the tree until then.
    const tree = await track("accessibility tree", () =>
      input.page.ariaSnapshot({
        mode: "ai",
        boxes: true,
        timeout: Math.max(1, deadline - Date.now() - 2_000),
      }),
    );
    let publishedDocHandles = false;
    const [{ values, refOwnerIframe, iframeRefToFrame, frameDocHandles }, viewportTree] =
      await Promise.all([
        readers.verifyAfter(tree, track, registerCleanup, () => publishedDocHandles),
        track("frames", () => withViewportBoxes(input.page, tree)),
      ]);
    const disposeUnpublishedDocHandles = () => {
      if (publishedDocHandles) return;
      for (const handle of frameDocHandles.values()) disposeDocHandle(handle);
      frameDocHandles.clear();
    };
    if (cleaned) {
      disposeUnpublishedDocHandles();
      throw snapshotTimedOut(stages);
    }
    try {
      const [page, { full, data }] = await pageAndScreenshot;
      if (
        await track("frames", () =>
          readers.hasCrossDocChildNavigation(iframeRefToFrame.values(), frameDocHandles),
        )
      ) {
        throw pageChanged();
      }
      if (hasChildChange()) throw pageChanged();
      if (signal.aborted) throw snapshotTimedOut(stages);
      if (state.generation !== generation) throw pageChanged();
      // Build the masking pattern after all awaits so any late-settling frame read from an earlier attempt is included.
      const dotted = dottedPattern([...new Set([...values, ...observedValues])]);
      const mask = (text: string) => (dotted ? text.replace(dotted, MASKED_VALUE) : text);
      // Redacted before the cut, so a payload crossing it can't leave its start showing, and before
      // masking, which could hide the `data:` scheme behind a password value's dots.
      const redacted = withoutTreeDataPayloads(viewportTree);
      // Parse and rewrite structural refs on unmasked complete lines before slicing so punctuation masking or a truncated [box=...] never leaves a raw native ref.
      const rewriteAttrs = (rawAttrs: string) =>
        rawAttrs.replace(STRUCTURAL_REF, (_match, nativeRef: string) => {
          const ref = `t3-${generation}-${nativeRef}`;
          state.refs.set(ref, nativeRef);
          const ownerIframeRef = refOwnerIframe.get(nativeRef);
          const ownerFrame =
            ownerIframeRef === undefined ? undefined : iframeRefToFrame.get(ownerIframeRef);
          if (ownerFrame !== undefined) {
            state.refOwnerFrame.set(ref, ownerFrame);
            let keys = state.frameRefs.get(ownerFrame);
            if (!keys) {
              keys = new Set<string>();
              state.frameRefs.set(ownerFrame, keys);
            }
            keys.add(ref);
          }
          return `[ref=${ref}]`;
        });
      const lines: Array<string> = [];
      let outLength = 0;
      for (const line of redacted.split("\n")) {
        if (outLength >= MAX_VISIBLE_TEXT_LENGTH) break;
        const rewritten = maskTreeLine(line, dotted, rewriteAttrs);
        lines.push(rewritten);
        outLength += rewritten.length + 1;
      }
      const accessibilityTree = lines.join("\n").slice(0, MAX_VISIBLE_TEXT_LENGTH);
      for (const [frame, handle] of frameDocHandles) {
        if (state.frameRefs.has(frame)) {
          disposeDocHandle(state.frameDocHandles.get(frame));
          state.frameDocHandles.set(frame, handle);
        } else {
          disposeDocHandle(handle);
        }
      }
      publishedDocHandles = true;
      return {
        ...page,
        url: withoutDataPayload(page.url),
        // Mask text before truncating so a value crossing the cut cannot leak its prefix.
        visibleText: mask(page.visibleText).slice(0, MAX_VISIBLE_TEXT_LENGTH),
        accessibilityTree,
        consoleEntries: [...input.consoleEntries],
        networkEntries: [...input.networkEntries],
        actionTimeline: [...input.actionTimeline],
        // Reports the size the PNG path would have shrunk to.
        screenshot: metadataOnly
          ? scaledSize(jpegSize(data), scale)
          : { mimeType: "image/png" as const, data, ...pngSize(data) },
        ...(full !== undefined ? { fullScreenshot: { data: full, ...pngSize(full) } } : {}),
      };
    } finally {
      disposeUnpublishedDocHandles();
    }
  } finally {
    cleanup();
  }
};

/** Snapshots begun per page; observers' snapshots aren't queued, so two can overlap. */
const snapshotTurns = new WeakMap<Page, number>();

const PAGE_CHANGED_RETRY_DELAYS_MS = [0, 50, 100, 150, 200] as const;

const isPageChangedError = (cause: unknown) =>
  isServerBrowserOperationError(cause) &&
  cause.tag === "PreviewAutomationExecutionError" &&
  cause.message.includes("The page changed while capturing its snapshot");

const waitRetryDelay = (ms: number, signal: AbortSignal) =>
  ms <= 0
    ? Promise.resolve()
    : new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        }, ms);
        signal.addEventListener("abort", onAbort, { once: true });
      });

const runSnapshot = async (input: SnapshotInput, metadataOnly: boolean) => {
  const deadline = Date.now() + SNAPSHOT_TIMEOUT_MS;
  const stages: SnapshotStages = { running: new Map(), timedOut: new Set() };
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(snapshotTimedOut(stages));
    }, SNAPSHOT_TIMEOUT_MS);
  });
  const turn = (snapshotTurns.get(input.page) ?? 0) + 1;
  snapshotTurns.set(input.page, turn);
  const canRetry = (cause: unknown) =>
    Date.now() < deadline &&
    !abort.signal.aborted &&
    snapshotTurns.get(input.page) === turn &&
    !(cause instanceof Error && cause.message === VALUE_TOO_LONG);
  // Retry only before the deadline and the next snapshot, whose refs a later retry would revoke.
  const captured = (async () => {
    // Preserve values observed in earlier attempts of this snapshot so a password iframe detaching across retries cannot leave an echo unmasked.
    const observedValues = new Set<string>();
    let pageChangedRetries = 0;
    let genericRetried = false;
    for (;;) {
      try {
        return await capture(input, deadline, stages, metadataOnly, abort.signal, observedValues);
      } catch (cause) {
        if (!canRetry(cause)) throw cause;
        if (isPageChangedError(cause)) {
          const delayMs = PAGE_CHANGED_RETRY_DELAYS_MS[pageChangedRetries];
          if (delayMs === undefined) throw cause;
          pageChangedRetries += 1;
          await waitRetryDelay(delayMs, abort.signal);
          if (!canRetry(cause)) throw cause;
          continue;
        }
        if (genericRetried) throw cause;
        genericRetried = true;
      }
    }
  })();
  try {
    return await Promise.race([captured, expired]);
  } catch (cause) {
    throw isTimeout(cause) ? snapshotTimedOut(stages) : cause;
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
};

export const snapshot = (input: SnapshotInput) =>
  runSnapshot(input, false) as Promise<PreviewAutomationSnapshot>;

export const snapshotMetadata = (input: SnapshotInput) =>
  runSnapshot(input, true) as Promise<PreviewAutomationSnapshotMetadata>;

/** Ends the wait when a dialog opens; `work` itself stays blocked until the dialog is answered. */
export const orDialog = async <A, B>(
  page: Page,
  work: Promise<A>,
  onDialog: () => B,
): Promise<A | B> => {
  const { promise: opened, resolve } = Promise.withResolvers<void>();
  const listener = () => resolve();
  page.once("dialog", listener);
  try {
    return await Promise.race([work, opened.then(onDialog)]);
  } finally {
    page.off("dialog", listener);
  }
};

export const click = async (
  page: Page,
  input: PreviewAutomationClickInput,
  pointer: PointerReporter = noPointer,
): Promise<{ readonly x: number; readonly y: number }> => {
  // One deadline across steps keeps the reply inside the broker's grace; Playwright reads 0 as none.
  const deadline = Date.now() + (input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const remaining = () => Math.max(1, deadline - Date.now());
  const locator = await targetLocator(page, input, remaining());
  try {
    return await clickTarget(page, locator, input, remaining, pointer);
  } catch (cause) {
    throw locator === null ? cause : await namedTargetTimeout("click", locator, cause);
  }
};

// A count after the timeout cannot establish dispatch. A click can time out waiting for navigation.
const namedTargetTimeout = async (action: "click" | "hover", locator: Locator, cause: unknown) => {
  if (!(cause instanceof Error && cause.name === "TimeoutError")) return cause;
  // The host's reply must still beat the broker's short grace after the operation timeout.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const matches = await Promise.race([
    locator.count().catch(() => undefined),
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), TARGET_COUNT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
  const warning =
    action === "click" ? "Click dispatch is unknown. Check the page before retrying. " : "";
  const reason =
    matches === undefined
      ? "The number of matches after the timeout is unknown."
      : matches === 0
        ? "No elements matched after the timeout. Take a fresh snapshot and use its locator."
        : `After the timeout, ${matches} element${matches === 1 ? "" : "s"} matched.`;
  const message = withActionabilityReason(warning + reason, cause);
  return new ServerBrowserOperationError({
    tag: "PreviewAutomationTimeoutError",
    message,
    detail: { reason: message },
    cause,
  });
};

const clickTarget = async (
  page: Page,
  locator: Locator | null,
  input: PreviewAutomationClickInput,
  timeout: () => number,
  pointer: PointerReporter,
) => {
  const point = await targetPoint(page, locator, input, timeout);
  await pointer(point, "click");
  const options = { button: input.button ?? "left", clickCount: input.clickCount ?? 1 } as const;
  const clicked =
    locator === null
      ? page.mouse.click(point.x, point.y, options)
      : locator.click({ ...options, timeout: timeout() });
  await orDialog(page, clicked, Function.constVoid);
  return point;
};

type FocusCandidate = EventTarget & {
  readonly tagName: string;
  readonly type?: string;
  readonly disabled?: boolean;
  readonly readOnly?: boolean;
  readonly isContentEditable?: boolean;
  readonly parentElement?: FocusCandidate | null;
  readonly shadowRoot?: { readonly activeElement: FocusCandidate | null } | null;
  readonly focus?: () => void;
  readonly ownerDocument?: {
    readonly defaultView?: {
      getSelection?: () => {
        readonly rangeCount: number;
        readonly anchorNode: unknown;
        removeAllRanges: () => void;
        addRange: (range: unknown) => void;
      } | null;
    } | null;
    createRange?: () => {
      selectNodeContents: (node: unknown) => void;
      collapse: (toStart: boolean) => void;
    };
  } | null;
  closest(selector: string): { readonly control?: FocusCandidate | null } | null;
  getRootNode(): { readonly activeElement?: FocusCandidate | null };
  contains(other: FocusCandidate): boolean;
};

// Serialized into the page's main world, so it must not reference module scope.
const textTarget = (target: FocusCandidate | null, fill = false) => {
  const editingHost = (node: FocusCandidate): FocusCandidate => {
    let host = node;
    while (host.parentElement?.isContentEditable) host = host.parentElement;
    return host;
  };
  // Resolve labels before fill, whose input event can move focus to another field.
  if (target && fill) {
    if (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
      return target;
    return target.closest("label")?.control ?? target;
  }
  let element =
    target ??
    (globalThis as unknown as { document: { activeElement: FocusCandidate | null } }).document
      .activeElement;
  if (target === null) {
    while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
    // focusedTextTarget looks inside frames; an editable frame would pass as contentEditable here.
    if (element && ["IFRAME", "FRAME", "FENCEDFRAME", "OBJECT", "EMBED"].includes(element.tagName))
      return null;
  }
  if (element == null) return null;
  // Require an enabled, focused text target to avoid losing input or sending it to the previous field.
  const nonText = [
    "button",
    "checkbox",
    "color",
    "file",
    "hidden",
    "image",
    "radio",
    "range",
    "reset",
    "submit",
  ];
  const textControl =
    element.tagName === "TEXTAREA" ||
    (element.tagName === "INPUT" && !nonText.includes(element.type ?? "text"));
  if (!(textControl || element.isContentEditable)) return null;
  const host = textControl ? element : editingHost(element);
  if (host.disabled || host.readOnly) return null;
  host.focus?.();
  const active = host.getRootNode().activeElement;
  if (active == null || !(active === host || host.contains(active))) return null;
  if (textControl) return active;
  const caretScope = target ?? host;
  const doc = host.ownerDocument;
  const selection = doc?.defaultView?.getSelection?.();
  if (
    selection &&
    doc?.createRange &&
    (selection.rangeCount === 0 ||
      !(selection.anchorNode && caretScope.contains(selection.anchorNode as FocusCandidate)))
  ) {
    const range = doc.createRange();
    range.selectNodeContents(caretScope);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
  }
  return active;
};

type FrameFocus = { activeElement: { focus?: () => void } | null };
type FrameSelection = {
  readonly rangeCount: number;
  getRangeAt: (index: number) => { cloneRange: () => unknown };
  removeAllRanges: () => void;
  addRange: (range: unknown) => void;
} | null;

// Focusing an element inside a cross-origin OOPIF in a hidden desktop tab does not always move
// the parent document's activeElement onto the <iframe>; focusing the frame chain top-down keeps
// main-frame focus aligned so CDP key routing reaches the child frame. Focusing an <iframe> resets
// the element focused inside it, so a frame already focused is left alone and the rest restored.
const focusFrameChain = async (page: Page, frame: Frame, remaining: () => number) => {
  const chain: Array<Frame> = [];
  for (let current: Frame | null = frame; current && current !== page.mainFrame();) {
    chain.push(current);
    current = current.parentFrame();
  }
  chain.reverse();
  await using saved = await pageAnswer(
    frame.evaluateHandle(() => {
      const scope = globalThis as unknown as {
        document: FrameFocus;
        getSelection: () => FrameSelection;
      };
      const selection = scope.getSelection();
      return {
        element: scope.document.activeElement,
        range: selection && selection.rangeCount > 0 ? selection.getRangeAt(0).cloneRange() : null,
      };
    }),
    remaining(),
  );
  let moved = false;
  for (const child of chain) {
    await using frameElement = await pageAnswer(child.frameElement(), remaining());
    const focused = await pageAnswer(
      frameElement.evaluate((element) => {
        const target = element as unknown as {
          focus?: () => void;
          ownerDocument: FrameFocus;
        };
        if (target.ownerDocument.activeElement === target) return false;
        target.focus?.();
        return true;
      }),
      remaining(),
    );
    moved ||= focused;
  }
  if (!moved) return;
  await pageAnswer(
    saved.evaluate(({ element, range }) => {
      element?.focus?.();
      const selection = (
        globalThis as unknown as { getSelection: () => FrameSelection }
      ).getSelection();
      if (range === null || selection === null) return;
      selection.removeAllRanges();
      selection.addRange(range);
    }),
    remaining(),
  );
};

// A frame still loading has no context to answer from, and one that does not answer at once is
// not where the agent is typing; it must not hold the key back for the whole deadline.
const FRAME_FOCUS_PROBE_MS = 500;

const activeTagName = (frame: Frame, remaining: () => number) =>
  pageAnswer(
    frame.evaluate(
      () =>
        (
          globalThis as unknown as {
            document: { activeElement: { readonly tagName: string } | null };
          }
        ).document.activeElement?.tagName ?? null,
    ),
    Math.min(remaining(), FRAME_FOCUS_PROBE_MS),
  ).catch(() => null);

const holdsFocus = (tagName: string | null) =>
  tagName !== null && tagName !== "BODY" && tagName !== "HTML";

// In a hidden desktop tab, a routed click into a cross-origin OOPIF can focus its editor without
// moving the parent's activeElement onto the <iframe>, so ask the frames. Chromium resets a frame's
// activeElement to <body> when the frame loses focus.
const focusedChildFrame = async (page: Page, remaining: () => number) => {
  const children = page
    .frames()
    .filter((frame) => frame !== page.mainFrame() && !frame.isDetached());
  const tags = await Promise.all(children.map((frame) => activeTagName(frame, remaining)));
  const focused = children.filter((_, index) => holdsFocus(tags[index] ?? null));
  // The focused frame's ancestors report its <iframe> as their activeElement.
  return focused.find((frame) => !focused.some((other) => other.parentFrame() === frame)) ?? null;
};

const focusedTextTarget = async (page: Page, remaining: () => number) => {
  const main = await pageAnswer(page.evaluateHandle(textTarget, null), remaining());
  if (main.asElement() || page.frames().length === 1) return main;
  await main.dispose().catch(Function.constVoid);
  const frame = await focusedChildFrame(page, remaining);
  if (frame === null) return null;
  await focusFrameChain(page, frame, remaining);
  return await pageAnswer(frame.evaluateHandle(textTarget, null), remaining());
};

// Playwright's own timeout covers finding the element, not a page that stops answering the evaluation.
const pageAnswer = async <A>(answer: Promise<A>, timeout: number) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new ServerBrowserOperationError({
            tag: "PreviewAutomationTimeoutError",
            message: `The page did not answer within ${timeout}ms. Check the field before retrying.`,
            detail: { timeoutMs: timeout },
          }),
        ),
      timeout,
    );
  });
  void answer.catch(Function.constVoid);
  return await Promise.race([answer, expired]).finally(() => clearTimeout(timer));
};

// Chromium can redirect a key between keydown and beforeinput. On blur, block
// that edit in the page and notify the sender without polling across processes.
const guardTyping = (target: FocusCandidate | null, timeout: number) => {
  // fill selects the requested subtree, but the editing host receives focus.
  let field = target;
  if (field?.isContentEditable && field.tagName !== "INPUT" && field.tagName !== "TEXTAREA") {
    while (field.parentElement?.isContentEditable) field = field.parentElement;
  }
  const events = new AbortController();
  const signal = AbortSignal.any([events.signal, AbortSignal.timeout(timeout)]);
  const lost = Promise.withResolvers<void>();
  const view = globalThis as unknown as EventTarget;
  let blocked = false;
  let blurred = false;
  const editable = () => !blurred && field != null && !field.disabled && !field.readOnly;
  const preventRedirect = (event: Event) => {
    if (!event.isTrusted || editable()) return;
    blocked = true;
    event.preventDefault();
    event.stopImmediatePropagation();
    lost.resolve();
  };
  const options = { capture: true, signal };
  // Only watch for edits once fill has focused the target. Other inputs may
  // still be in use while Playwright waits for the field to become actionable.
  const arm = () => {
    view.addEventListener("keydown", preventRedirect, options);
    // A keydown that removes the field drops its character without a beforeinput.
    view.addEventListener("keypress", preventRedirect, options);
    view.addEventListener("beforeinput", preventRedirect, options);
    field?.addEventListener(
      "blur",
      () => {
        blurred = true;
        lost.resolve();
      },
      { ...options, once: true },
    );
  };
  const focused = () => field != null && field.getRootNode().activeElement === field;
  if (focused()) arm();
  else field?.addEventListener("focus", arm, { ...options, once: true });
  signal.addEventListener("abort", () => lost.resolve(), { once: true });
  return {
    lost: lost.promise,
    ready: () => !blocked && !signal.aborted && editable() && focused(),
    stop: () => {
      events.abort();
      return blocked;
    },
  };
};

export const type = async (page: Page, input: PreviewAutomationTypeInput) => {
  // One deadline across steps keeps the reply inside the broker's grace; Playwright reads 0 as none.
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const remaining = () => Math.max(1, deadline - Date.now());
  const locator = await targetLocator(page, input, remaining());
  const timeout = remaining();
  await using field =
    locator === null
      ? // A `*:focus` locator needs Playwright's utility world, which some desktop tabs never get.
        await focusedTextTarget(page, remaining)
      : await pageAnswer(locator.evaluateHandle(textTarget, input.clear, { timeout }), timeout);
  const element = field?.asElement() ?? null;
  if (!field || !element) {
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationTargetNotEditableError",
      message: "The target is not an enabled text field, so no text was typed.",
    });
  }
  if (locator !== null) {
    const ownerFrame = await pageAnswer(element.ownerFrame(), remaining());
    if (ownerFrame && ownerFrame !== page.mainFrame()) {
      await focusFrameChain(page, ownerFrame, remaining);
      if (!input.clear) {
        await pageAnswer(element.focus(), remaining());
      }
    }
  }

  if (input.clear && locator !== null) {
    // Pickers and sliders take a value such as 2026-01-31 only from fill, and some reject an empty one.
    const valueOnly = await pageAnswer(
      field.evaluate(
        (el) =>
          el?.tagName === "INPUT" &&
          ["color", "date", "datetime-local", "month", "range", "time", "week"].includes(
            el.type ?? "",
          ),
      ),
      remaining(),
    );
    if (valueOnly) {
      await element.fill(input.text, { timeout: remaining() });
      return;
    }
  }

  const guardTimeout = remaining();
  await using guard = await pageAnswer(
    field.evaluateHandle(guardTyping, guardTimeout),
    guardTimeout,
  );
  let interrupted = false;
  const interrupt = () => {
    interrupted = true;
  };
  void guard.evaluate((g) => g.lost).then(interrupt, interrupt);
  let sent = 0;
  const progress = () =>
    `Sent ${sent} of ${input.text.length} UTF-16 code units. Check the field before retrying.`;
  const lostFocus = () =>
    new ServerBrowserOperationError({
      tag: "PreviewAutomationExecutionError",
      message: `The target lost focus. ${progress()}`,
    });
  const checkDeadline = () => {
    if (Date.now() >= deadline) {
      throw new ServerBrowserOperationError({
        tag: "PreviewAutomationTimeoutError",
        message: progress(),
        detail: { timeoutMs, reason: progress() },
      });
    }
  };
  const requireFocus = async () => {
    checkDeadline();
    const ready = await pageAnswer(
      guard.evaluate((g) => g.ready()),
      remaining(),
    );
    if (!ready) throw lostFocus();
  };

  const stop = () => guard.evaluate((g) => g.stop());
  try {
    if (input.clear && locator !== null) {
      await element.fill("", { timeout: remaining() });
    } else if (input.clear) {
      await requireFocus();
      await page.keyboard.press("ControlOrMeta+A");
      await requireFocus();
      await page.keyboard.press("Delete");
    }

    // A single keyboard.type call cannot be cancelled when focus leaves the frame.
    for (const [key] of input.text.matchAll(/[\r\n]+|./gsu)) {
      // A document cannot intercept events routed to a different frame.
      if (sent === 0 || page.frames().length > 1) await requireFocus();
      else checkDeadline();
      if (interrupted) throw lostFocus();
      if (key[0] === "\r" || key[0] === "\n") await page.keyboard.insertText(key);
      else await page.keyboard.type(key);
      sent += key.length;
    }
  } catch (cause) {
    // Preserve the original error even if the deadline passed or the page navigated.
    await pageAnswer(stop(), 100).catch(() => undefined);
    throw cause;
  }
  if (await pageAnswer(stop(), remaining())) throw lostFocus();
};

export const hover = async (
  page: Page,
  input: PreviewAutomationHoverInput,
  pointer: PointerReporter = noPointer,
) => {
  const deadline = Date.now() + (input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const remaining = () => Math.max(1, deadline - Date.now());
  const locator = await targetLocator(page, input, remaining());
  try {
    await pointer(await targetPoint(page, locator, input, remaining), "move");
    if (locator === null) {
      await page.mouse.move(input.x ?? 0, input.y ?? 0);
      return;
    }
    await locator.hover({ timeout: remaining() });
  } catch (cause) {
    throw locator === null ? cause : await namedTargetTimeout("hover", locator, cause);
  }
};

export const select = async (
  page: Page,
  input: PreviewAutomationSelectInput,
): Promise<PreviewAutomationSelectResult> => {
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const remaining = () => Math.max(1, deadline - Date.now());
  const locator = (await targetLocator(page, input, remaining()))!;
  const evalTimeout = remaining();
  const options = await pageAnswer(
    locator.evaluate(
      (element) =>
        element.tagName === "SELECT"
          ? Array.from(
              (element as unknown as { options: ArrayLike<{ value: string; label: string }> })
                .options,
              ({ value, label }) => ({ value, label }),
            )
          : null,
      undefined,
      { timeout: evalTimeout },
    ),
    evalTimeout,
  );
  if (options === null)
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationTargetNotEditableError",
      message: "This element is not a <select>. Click a custom dropdown, then click its option.",
    });
  // A label match passes value and label: options can share a value, and Playwright matches labels
  // whitespace-normalized, so either alone can pick an earlier option.
  const choices = input.values.map((entry) => {
    if (options.some((option) => option.value === entry)) return { value: entry };
    const option =
      options.find((option) => option.label === entry) ??
      options.find((option) => option.label.trim() === entry.trim());
    return option && { value: option.value, label: option.label };
  });
  const resolved = choices.filter((choice) => choice !== undefined);
  if (Date.now() >= deadline) {
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationTimeoutError",
      message: `Timed out after ${timeoutMs}ms waiting to select options.`,
      detail: { timeoutMs },
    });
  }
  // Playwright takes all strings or all objects, so an option not loaded yet sends resolved ones as values.
  return {
    selected: await locator.selectOption(
      resolved.length === choices.length
        ? resolved
        : choices.map((choice, index) => choice?.value ?? input.values[index]!),
      { timeout: remaining() },
    ),
  };
};

export const drag = async (
  page: Page,
  input: PreviewAutomationDragInput,
  pointer: PointerReporter = noPointer,
) => {
  const deadline = Date.now() + (input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const remaining = () => Math.max(1, deadline - Date.now());
  const source = (await targetLocator(page, { locator: input.source }, remaining()))!;
  const target = (await targetLocator(page, { locator: input.target }, remaining()))!;
  await pointer(await targetPoint(page, source, {}, remaining), "move");
  // Observe drag rejection immediately; an unhandled rejection during cursor movement exits the server.
  // Chromium delivers a single move before dragstart; steps give the page mousemoves during the drag.
  const dragFailure = source.dragTo(target, { timeout: remaining(), steps: 5 }).then(
    () => null,
    (error: unknown) => ({ error }),
  );
  const end = await target.boundingBox({ timeout: remaining() }).catch(() => null);
  if (end) await pointer({ x: end.x + end.width / 2, y: end.y + end.height / 2 }, "move");
  const failure = await dragFailure;
  if (failure) throw failure.error;
};

export const setInputFiles = async (page: Page, input: PreviewAutomationUploadInput) => {
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const remaining = () => Math.max(1, deadline - Date.now());
  const locator = await targetLocator(page, input, remaining());
  if (locator === null) return false;
  if (Date.now() >= deadline) {
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationTimeoutError",
      message: `Timed out after ${timeoutMs}ms waiting for the file input.`,
      detail: { timeoutMs },
    });
  }
  await locator.setInputFiles([...input.paths], { timeout: remaining() });
  return true;
};

export const press = async (
  page: Page,
  input: PreviewAutomationPressInput,
  timeoutMs = DEFAULT_TIMEOUT_MS,
) => {
  const deadline = Date.now() + timeoutMs;
  const remaining = () => Math.max(1, deadline - Date.now());
  if (page.frames().length > 1 && !holdsFocus(await activeTagName(page.mainFrame(), remaining))) {
    const frame = await focusedChildFrame(page, remaining);
    if (frame !== null) await focusFrameChain(page, frame, remaining);
  }
  if (Date.now() >= deadline) {
    const reason = "The page did not say in time where the focus is, so the key was not pressed.";
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationTimeoutError",
      message: reason,
      detail: { reason },
    });
  }
  await page.keyboard.press([...(input.modifiers ?? []), input.key].join("+"));
};

export const scroll = async (page: Page, input: PreviewAutomationScrollInput, timeout: number) => {
  const delta = [input.deltaX ?? 0, input.deltaY ?? 0] as const;
  const deadline = Date.now() + timeout;
  const remaining = () => Math.max(1, deadline - Date.now());
  const locator = await targetLocator(page, input, remaining());
  if (Date.now() >= deadline) {
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationTimeoutError",
      message: `Timed out after ${timeout}ms waiting to scroll the target.`,
      detail: { timeoutMs: timeout },
    });
  }
  if (locator === null) {
    // Page-side code is passed as source: the server compiles without DOM types.
    await pageAnswer(page.evaluate(`scrollBy(${delta[0]}, ${delta[1]})`), remaining());
    return;
  }
  const scrollTimeout = remaining();
  await pageAnswer(
    locator.evaluate((element, [x, y]) => element.scrollBy(x, y), delta, {
      timeout: scrollTimeout,
    }),
    scrollTimeout,
  );
};

const UNRESPONSIVE_SCRIPT_PROBE_MS = 1_000;

/**
 * A same-site navigation reuses the renderer, so it never commits while a page script holds it.
 * Call before starting the navigation: Chrome does not deliver a terminate once one is pending.
 */
export const stopUnresponsiveScript = async (cdp: CDPSession, budgetMs = Infinity) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const answered = cdp.send("Runtime.evaluate", { expression: "0" }).then(
    () => true,
    () => true,
  );
  const expired = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.min(budgetMs, UNRESPONSIVE_SCRIPT_PROBE_MS));
  });
  const responsive = await Promise.race([answered, expired]).finally(() => clearTimeout(timer));
  // Not awaited: a renderer blocked on something other than script may never acknowledge it.
  if (!responsive) void cdp.send("Runtime.terminateExecution").catch(Function.constVoid);
};

/** Terminate expired page scripts so a hung expression cannot block the tab's control queue. */
export const evaluate = async (
  page: Page,
  cdp: CDPSession,
  input: PreviewAutomationEvaluateInput,
  timeoutMs: number,
) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abandoned = false;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abandoned = true;
      // Stops a busy script; an awaited promise is abandoned and settles unread.
      void cdp.send("Runtime.terminateExecution").catch(Function.constVoid);
      reject(
        new ServerBrowserOperationError({
          tag: "PreviewAutomationTimeoutError",
          message: `Evaluation did not finish within ${timeoutMs}ms and was stopped.`,
        }),
      );
    }, timeoutMs);
  });
  const params = {
    expression: input.expression,
    awaitPromise: input.awaitPromise ?? true,
    returnByValue: true,
  };
  const runEvaluation = async (options: typeof params & { replMode?: true }) => {
    const response = await cdp.send("Runtime.evaluate", options);
    // Chromium can return handles for thrown objects even with returnByValue.
    // Release them on arrival, including replies that arrive after the deadline.
    const handles = new Set([
      response.result.objectId,
      response.exceptionDetails?.exception?.objectId,
    ]);
    for (const objectId of handles) {
      if (objectId !== undefined)
        void cdp.send("Runtime.releaseObject", { objectId }).catch(Function.constVoid);
    }
    return response;
  };
  // The devtools console's replMode allows top-level await but returns a trailing promise unawaited,
  // so it only retries what the page's parser rejected. A parse error has a scriptId but no stack and
  // ran nothing; a browser-internal rejection has neither.
  const evaluation = runEvaluation(params).then((classic) => {
    const failure = classic.exceptionDetails;
    const unparsed =
      failure?.exception?.className === "SyntaxError" &&
      failure.scriptId !== undefined &&
      failure.stackTrace === undefined;
    return unparsed && !abandoned && input.expression.includes("await")
      ? runEvaluation({ ...params, replMode: true })
      : classic;
  });
  void evaluation.catch(Function.constVoid);
  // A dialog also ends the deadline: stopping the script would discard what it does with the answer.
  const result = await orDialog(page, Promise.race([evaluation, expired]), () => {
    abandoned = true;
    throw new BrowserControlInterrupted({
      message: "A browser dialog is pending. Read preview_status and use preview_dialog first.",
      reason: "dialogPending",
    });
  }).finally(() => clearTimeout(timer));
  if (result.exceptionDetails) {
    const { exception, text } = result.exceptionDetails;
    // A thrown string, boolean or null has a value but no description.
    const thrown = exception && "value" in exception ? `${text} ${exception.value}` : text;
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationExecutionError",
      message: exception?.description ?? thrown,
    });
  }
  const value =
    "value" in result.result ? result.result.value : (result.result.description ?? null);
  const actualBytes = Buffer.byteLength(JSON.stringify(value ?? null), "utf8");
  if (actualBytes > MAX_EVALUATION_BYTES) {
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationResultTooLargeError",
      message: `Evaluation result is ${actualBytes} bytes; the limit is ${MAX_EVALUATION_BYTES}.`,
      detail: { maximumBytes: MAX_EVALUATION_BYTES },
    });
  }
  return value;
};

const frameHasText = (frame: Frame, text: string) =>
  frame
    .evaluate(`(document.body?.innerText ?? "").includes(${JSON.stringify(text)})`)
    .then((found) => found === true);

// A document can't tell that the <iframe> around it is hidden, and innerText then still returns its text.
const isFrameVisible = async (page: Page, frame: Frame) => {
  for (let current: Frame | null = frame; current && current !== page.mainFrame();) {
    await using element = await current.frameElement();
    if (!(await element.isVisible())) return false;
    current = current.parentFrame();
  }
  return true;
};

// A navigation can destroy a context mid-check; that counts as not yet.
const showsText = async (page: Page, text: string) => {
  if (await frameHasText(page.mainFrame(), text).catch(() => false)) return true;
  const found = await Promise.all(
    page
      .frames()
      .filter((frame) => frame !== page.mainFrame())
      .map((frame) =>
        // A frame that never answers must not keep the other conditions from being checked again.
        answered(
          frameHasText(frame, text).then((has) => has && isFrameVisible(page, frame)),
          FRAME_TEXT_PROBE_MS,
        ),
      ),
  );
  return found.includes(true);
};

export const waitFor = async (page: Page, input: PreviewAutomationWaitForInput) => {
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const remaining = () => Math.max(1, deadline - Date.now());
  const locator = await targetLocator(page, input, remaining());
  const { text, urlIncludes } = input;
  const checks: Array<() => Promise<boolean>> = [];
  if (locator !== null) checks.push(async () => (await locator.count()) > 0);
  if (text !== undefined) {
    checks.push(() => showsText(page, text));
  }
  if (urlIncludes !== undefined) checks.push(async () => page.url().includes(urlIncludes));
  // `count()` and `evaluate()` take no timeout; a stalled check would hold the tab's control queue.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new ServerBrowserOperationError({
            tag: "PreviewAutomationTimeoutError",
            message: `Waited ${timeoutMs}ms without every condition holding.`,
          }),
        ),
      Math.max(0, deadline - Date.now()),
    );
  });
  try {
    for (;;) {
      const results = await Promise.race([Promise.all(checks.map((check) => check())), expired]);
      if (results.every(Boolean)) return;
      await Promise.race([new Promise((resolve) => setTimeout(resolve, WAIT_POLL_MS)), expired]);
    }
  } finally {
    clearTimeout(timer);
  }
};

const NET_ERROR_CODES: Readonly<Record<string, number>> = {
  ERR_FAILED: -2,
  ERR_TIMED_OUT: -7,
  ERR_CONNECTION_CLOSED: -100,
  ERR_CONNECTION_RESET: -101,
  ERR_CONNECTION_REFUSED: -102,
  ERR_NAME_NOT_RESOLVED: -105,
  ERR_INTERNET_DISCONNECTED: -106,
  ERR_ADDRESS_UNREACHABLE: -109,
  ERR_CERT_AUTHORITY_INVALID: -202,
  ERR_EMPTY_RESPONSE: -324,
};

export const parseNetError = (errorText: string) => {
  // Names can hold digits, as in ERR_HTTP2_PROTOCOL_ERROR.
  const description = /ERR_[A-Z\d_]+/.exec(errorText)?.[0] ?? errorText;
  return { description, code: NET_ERROR_CODES[description] ?? -2 };
};

/** How long a recorded agent cursor eases toward its target; actions wait for it before dispatching. */
export const RECORDING_CURSOR_GLIDE_MS = 300;

const recordingTemplate = rawAsset("preview/recordingEncoder.raw.js");

export const recordingEncoderScript = (frameRate: BrowserRecordingFrameRate) =>
  recordingTemplate.replace("__options__", () =>
    JSON.stringify({
      frameRate,
      glideMs: RECORDING_CURSOR_GLIDE_MS,
      maxBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES,
    }),
  );
