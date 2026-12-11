// oxlint-disable effecttsgo/node-builtin-import -- A unique DOM marker binds each action to the resolved node.
import * as NodeCrypto from "node:crypto";
import type { Page as StagehandPage, SnapshotResult } from "@browserbasehq/stagehand";
import type { CDPSession, Frame, Page } from "playwright-core";
import type { StagehandBrowserAction } from "@t3tools/contracts";

interface ActionSnapshot {
  readonly url: string;
  readonly xpathMap: SnapshotResult["xpathMap"];
  readonly hasOriginalDocument: (frame: Frame) => boolean;
}

interface ActionSnapshots {
  current: ActionSnapshot | undefined;
  readonly documents: WeakMap<Frame, symbol>;
}

const pageActions = new WeakMap<Page, ActionSnapshots>();

export function actionSnapshotsFor(page: Page) {
  const existing = pageActions.get(page);
  if (existing) return existing;
  const state: ActionSnapshots = { current: undefined, documents: new WeakMap() };
  pageActions.set(page, state);
  page.on("framenavigated", (frame) => {
    state.documents.set(frame, Symbol());
  });
  return state;
}

export function clearActionSnapshot(page: Page) {
  const state = pageActions.get(page);
  if (state) state.current = undefined;
}

const focusElement = `function() {
  const element = this.nodeType === Node.TEXT_NODE ? this.parentElement : this;
  if (!element?.isConnected || element.ownerDocument !== document || typeof element.focus !== "function") return false;
  element.focus();
  return element.getRootNode().activeElement === element;
}`;

const installMarker = `function(attribute) {
  const element = this.nodeType === Node.TEXT_NODE ? this.parentElement : this;
  if (element?.nodeType !== Node.ELEMENT_NODE || !element.isConnected || element.ownerDocument !== document) return false;
  element.setAttribute(attribute, "");
  return true;
}`;
const removeMarker = `function(attribute) {
  const element = this.nodeType === Node.TEXT_NODE ? this.parentElement : this;
  element?.removeAttribute(attribute);
}`;

function backendNodeId(id: string | undefined) {
  return id === undefined ? undefined : Number(/^\d+-(\d+)$/.exec(id)?.[1]) || undefined;
}

// Our Chrome runs in-process. Like the browser pipe, frame IDs are private in Playwright 1.64.
function chromeFrameId(frame: Frame): string {
  return (
    frame as unknown as { _connection: { toImpl(frame: Frame): { _id: string } } }
  )._connection.toImpl(frame)._id;
}

async function performAction(
  page: StagehandPage,
  selector: string,
  action: Exclude<StagehandBrowserAction, { op: "press" }>,
  checkCurrent: () => void,
) {
  const target = page.locator(selector);
  if ((await target.count()) !== 1) throw new Error("The snapshot target changed.");
  checkCurrent();
  switch (action.op) {
    case "click":
      return target.click();
    case "hover":
      return target.hover();
    case "fill":
      return target.fill(action.value);
    case "type":
      return target.type(
        action.text,
        action.delay === undefined ? undefined : { delay: action.delay },
      );
    case "select":
      return target.selectOption(
        typeof action.values === "string" ? action.values : [...action.values],
      );
  }
}

async function runSnapshotAction(
  browserPage: Page,
  root: CDPSession,
  page: StagehandPage,
  action: StagehandBrowserAction,
  frameOwners: readonly number[],
  nodeId: number,
  hasOriginalDocument: ActionSnapshot["hasOriginalDocument"],
  signal: AbortSignal,
) {
  const marker = `data-t3-stagehand-${NodeCrypto.randomUUID()}`;
  const argument = { value: marker };
  const tagged: { session: CDPSession; objectId: string }[] = [];
  const opened: CDPSession[] = [];
  let frame = browserPage.mainFrame();
  let session = root;
  const frames = [frame];
  const checkCurrent = () => {
    signal.throwIfAborted();
    if (frames.some((frame) => frame.isDetached() || !hasOriginalDocument(frame)))
      throw new Error("The snapshot frame navigated or closed.");
  };

  const mark = async (backendNodeId: number) => {
    checkCurrent();
    const { executionContextId } = await session.send("Page.createIsolatedWorld", {
      frameId: chromeFrameId(frame),
      worldName: "t3_stagehand_refs",
    });
    const { object } = await session.send("DOM.resolveNode", { backendNodeId, executionContextId });
    const objectId = object.objectId;
    if (!objectId) throw new Error("The snapshot target is gone.");
    tagged.push({ session, objectId });
    checkCurrent();
    const result = await session.send("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: installMarker,
      arguments: [argument],
      returnByValue: true,
    });
    if (result.result.value !== true) throw new Error("The snapshot target is gone.");
    return objectId;
  };

  try {
    for (const backendNodeId of frameOwners) {
      checkCurrent();
      const { node } = await session.send("DOM.describeNode", { backendNodeId });
      const child = frame
        .childFrames()
        .find((candidate) => chromeFrameId(candidate) === node.frameId);
      if (!child) throw new Error("The snapshot frame is gone.");
      await mark(backendNodeId);
      frame = child;
      frames.push(child);
      try {
        session = await browserPage.context().newCDPSession(frame);
        opened.push(session);
      } catch (cause) {
        if (
          !(cause instanceof Error) ||
          !cause.message.includes("does not have a separate CDP session")
        )
          throw cause;
        // Same-process frames use their parent's session.
      }
    }

    const objectId = await mark(nodeId);
    checkCurrent();
    if (action.op === "press") {
      const focused = await session.send("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: focusElement,
        returnByValue: true,
      });
      checkCurrent();
      if (focused.result.value !== true)
        throw new Error("The snapshot target could not be focused.");
      return await page.keyPress(action.key);
    }
    const selector = Array.from({ length: frameOwners.length + 1 }, () => `[${marker}]`).join(
      " >> ",
    );
    await performAction(page, selector, action, checkCurrent);
  } finally {
    await Promise.allSettled(
      tagged.map(async ({ session, objectId }) => {
        try {
          await session.send("Runtime.callFunctionOn", {
            objectId,
            functionDeclaration: removeMarker,
            arguments: [argument],
          });
        } finally {
          await session.send("Runtime.releaseObject", { objectId });
        }
      }),
    );
    await Promise.allSettled(opened.map((session) => session.detach()));
  }
}

export async function runSnapshotActions(
  browserPage: Page,
  cdp: CDPSession,
  page: StagehandPage,
  snapshot: ActionSnapshot | undefined,
  actions: readonly StagehandBrowserAction[],
  signal: AbortSignal,
) {
  if (!snapshot || (await page.url()) !== snapshot.url) {
    throw new Error("Refresh browser_snapshot before using snapshot actions.");
  }

  // Stagehand encodes the backend ID in each ref and includes the frame owner's path in iframe refs.
  const refsByPath = new Map<string, string>();
  for (const [id, path] of Object.entries(snapshot.xpathMap)) {
    // The parent frame precedes its children; a child document root can reuse the iframe path.
    if (!refsByPath.has(path)) refsByPath.set(path, id);
  }
  const targets = actions.map((action) => {
    const path = snapshot.xpathMap[action.id];
    const nodeId = backendNodeId(action.id);
    if (!path || !nodeId) throw new Error("The snapshot ID is stale. Refresh browser_snapshot.");
    const frameOwners = Array.from(
      path.matchAll(/\/(?:iframe|frame)(?:\[\d+\])?(?=\/)/g),
      (match) => {
        const id = backendNodeId(refsByPath.get(path.slice(0, match.index + match[0].length)));
        if (!id) throw new Error("The snapshot frame is stale. Refresh browser_snapshot.");
        return id;
      },
    );
    return { action, nodeId, frameOwners };
  });

  for (const [completed, { action, nodeId, frameOwners }] of targets.entries()) {
    try {
      if (browserPage.url() !== snapshot.url) throw new Error("The page navigated.");
      await runSnapshotAction(
        browserPage,
        cdp,
        page,
        action,
        frameOwners,
        nodeId,
        snapshot.hasOriginalDocument,
        signal,
      );
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw new Error(
        `${completed} of ${actions.length} snapshot actions completed. ${detail} Refresh browser_snapshot before continuing.`,
        { cause },
      );
    }
  }
  return { completed: actions.length, url: await page.url() };
}
