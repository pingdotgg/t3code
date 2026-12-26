import {
  type DiscoveredLocalServer,
  type PreviewEvent,
  type PreviewSessionSnapshot,
} from "@t3tools/contracts/preview";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { answer, subscription } from "@t3tools/client-runtime/testkit/Wire";
import * as Effect from "effect/Effect";

import type { ServerContext } from "./Context.ts";

/** The server's browser tabs and the dev servers it found listening. */
export interface PreviewsOptions {
  /** Tabs open before the page loads; none unless set. */
  readonly sessions?: ReadonlyArray<PreviewSessionSnapshot>;
  /** The dev servers the machine found listening; none unless set. */
  readonly localServers?: ReadonlyArray<DiscoveredLocalServer>;
}

/** An event as a story writes it: the server fills in its epoch, revision and time. */
export type FakePreviewEvent = PreviewEvent extends infer E
  ? E extends PreviewEvent
    ? Omit<E, "serverEpoch" | "revision" | "createdAt">
    : never
  : never;

const EPOCH = "epoch-1";
const AT = "2026-01-01T00:00:00.000Z";

/**
 * The server browser's tabs as the server holds them, a snapshot per tab. Pages never load here:
 * a tab opened on a URL reads as loaded, and a story pushes what a page does next.
 */
export const install = (ctx: ServerContext, options: PreviewsOptions = {}) => {
  const sessions = new Map((options.sessions ?? []).map((session) => [session.tabId, session]));
  let revision = 0;
  let minted = 0;

  const events = subscription(ctx.host, WS_METHODS.subscribePreviewEvents);
  subscription(ctx.host, WS_METHODS.subscribeDiscoveredLocalServers, () => [
    { servers: options.localServers ?? [], scannedAt: AT },
  ]);

  /** Applies `event` to the tabs and streams it, as the server's event log does. */
  const push = (event: FakePreviewEvent) => {
    if (event.type === "closed") sessions.delete(event.tabId);
    else if (event.type === "failed") {
      const current = sessions.get(event.tabId);
      if (current !== undefined) {
        const { url, title, code, description } = event;
        sessions.set(event.tabId, {
          ...current,
          navStatus: { _tag: "LoadFailed", url, title, code, description },
        });
      }
    } else sessions.set(event.tabId, event.snapshot);
    revision += 1;
    events.push([{ ...event, serverEpoch: EPOCH, revision, createdAt: AT } as PreviewEvent]);
  };

  // The page reports its browser profiles once the server has a browser.
  const profileReports = answer(ctx.host, WS_METHODS.previewReportProfiles, () => undefined);
  answer(ctx.host, WS_METHODS.previewList, ({ threadId }) => ({
    sessions: [...sessions.values()].filter((session) => session.threadId === threadId),
    serverEpoch: EPOCH,
    revision,
  }));

  const opens = answer(ctx.host, WS_METHODS.previewOpen, (input) => {
    minted += 1;
    const snapshot: PreviewSessionSnapshot = {
      threadId: input.threadId,
      tabId: `tab-${ctx.idPrefix}-${minted}`,
      navStatus:
        input.url === undefined
          ? { _tag: "Idle" }
          : { _tag: "Success", url: input.url, title: input.url },
      canGoBack: false,
      canGoForward: false,
      runtime: "server",
      ...(input.profileId === undefined ? {} : { profileId: input.profileId }),
      ...(input.viewport === undefined ? {} : { viewport: input.viewport }),
      ...(input.zoomFactor === undefined ? {} : { zoomFactor: input.zoomFactor }),
      ...(input.colorScheme === undefined ? {} : { colorScheme: input.colorScheme }),
      updatedAt: AT,
    };
    push({ type: "opened", threadId: snapshot.threadId, tabId: snapshot.tabId, snapshot });
    return snapshot;
  });

  const closes = answer(ctx.host, WS_METHODS.previewClose, ({ threadId, tabId }) => {
    const closing = [...sessions.values()].filter(
      (session) =>
        session.threadId === threadId && (tabId === undefined || session.tabId === tabId),
    );
    if (closing.length === 0)
      ctx.miss(`close of preview tab ${tabId ?? "(all)"}, which is not open`);
    for (const session of closing) push({ type: "closed", threadId, tabId: session.tabId });
  });

  const changed = (tabId: string, change: Partial<PreviewSessionSnapshot>) => {
    const current = sessions.get(tabId);
    if (current === undefined) {
      ctx.miss(`change of preview tab ${tabId}, which is not open`);
      return Effect.die(`preview tab ${tabId} is not open`);
    }
    const snapshot = { ...current, ...change };
    push({ type: "resized", threadId: snapshot.threadId, tabId, snapshot });
    return Effect.succeed(snapshot);
  };
  const resizes = answer(ctx.host, WS_METHODS.previewResize, ({ tabId, viewport }) =>
    changed(tabId, { viewport }),
  );
  const adjusts = answer(ctx.host, WS_METHODS.previewAdjust, ({ tabId, colorScheme, zoomFactor }) =>
    changed(tabId, {
      ...(colorScheme === undefined ? {} : { colorScheme }),
      ...(zoomFactor === undefined ? {} : { zoomFactor }),
    }),
  );

  return { sessions, opens, closes, resizes, adjusts, profileReports, push };
};

export type FakePreviews = ReturnType<typeof install>;
