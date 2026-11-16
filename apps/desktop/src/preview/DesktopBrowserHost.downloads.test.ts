import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import * as NodeEvents from "node:events";

import {
  enableDownloadEvents,
  encodeJson,
  key,
  makeDebuggee,
  makeDrawnHost,
  settle,
  watchReplies,
} from "./DesktopBrowserHost.testkit.ts";
describe("DesktopBrowserHost downloads", () => {
  it.effect("saves a server tab's download under its CDP guid where the server asked", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const paths: Array<string> = [];
      const item = {
        setSavePath: (path: string) => void paths.push(path),
      } as unknown as Electron.DownloadItem;

      expect(host.placeDownload(debuggee.tab.webContents, item)).toBe(false);
      const sent = debuggee.nextSend();
      yield* host.handleCommandLine(
        encodeJson({
          type: "cdp",
          ...key,
          message: encodeJson({
            id: 1,
            method: "Browser.setDownloadBehavior",
            params: { behavior: "allowAndName", downloadPath: "/srv/downloads" },
          }),
        }),
      );
      yield* Effect.promise(() => sent);
      debuggee.release();
      expect(yield* Queue.take(replies)).toBe(1);
      debuggee.emit("Page.downloadWillBegin", { guid: "guid-1", suggestedFilename: "r.csv" });
      expect(host.placeDownload(makeDebuggee().tab.webContents, item)).toBe(false);
      expect(host.placeDownload(debuggee.tab.webContents, item)).toBe(true);
      expect(paths).toEqual(["/srv/downloads/guid-1"]);
      expect(host.placeDownload(debuggee.tab.webContents, item)).toBe(false);
    }),
  );

  it.effect.each(["CDP", "Electron"])(
    "forwards a human download only after its copy finishes when %s completes first",
    (first) =>
      Effect.gen(function* () {
        const host = yield* makeDrawnHost;
        const debuggee = makeDebuggee({ answer: () => ({}) });
        host.attach(key, debuggee.tab);
        const downloads: string[] = [];
        const replies = yield* watchReplies(host, [], downloads);
        yield* enableDownloadEvents(host, replies);

        const copied = yield* Deferred.make<void>();
        let savePath = "";
        const item = Object.assign(new NodeEvents.EventEmitter(), {
          setSavePath: (path: string) => {
            savePath = path;
          },
          getSavePath: () => savePath,
          getFilename: () => "r.csv",
        });
        debuggee.emit("Page.downloadWillBegin", { guid: "human" });
        expect(
          host.placeDownload(
            debuggee.tab.webContents,
            item as unknown as Electron.DownloadItem,
            (source, name) => {
              expect([source, name]).toEqual(["/srv/downloads/human", "r.csv"]);
              return Deferred.await(copied);
            },
          ),
        ).toBe(true);

        const completed = { guid: "human", state: "completed" };
        if (first === "Electron") item.emit("done", {}, "completed");
        debuggee.emit("Page.downloadProgress", completed);
        yield* settle;
        expect(downloads, "Playwright can delete the staged download before the copy").toEqual([]);
        if (first === "CDP") item.emit("done", {}, "completed");

        // Other downloads can complete even while this copy is waiting.
        const agent = { guid: "agent", state: "completed" };
        debuggee.emit("Page.downloadWillBegin", { guid: "agent" });
        expect(
          host.placeDownload(debuggee.tab.webContents, item as unknown as Electron.DownloadItem),
        ).toBe(true);
        debuggee.emit("Page.downloadProgress", agent);
        const progress = (params: typeof completed) =>
          encodeJson({ method: "Browser.downloadProgress", params });
        yield* settle;
        expect(downloads).toEqual([progress(agent)]);
        yield* Deferred.succeed(copied, undefined);
        yield* settle;
        expect(downloads).toEqual([progress(agent), progress(completed)]);
        yield* TestClock.adjust("30 seconds");
        expect(downloads).toEqual([progress(agent), progress(completed)]);
      }),
  );

  it.effect("forwards a held completion once when the copy outlasts 30 seconds", () => {
    const warnings: unknown[] = [];
    return Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee({ answer: () => ({}) });
      host.attach(key, debuggee.tab);
      const downloads: string[] = [];
      const replies = yield* watchReplies(host, [], downloads);
      yield* enableDownloadEvents(host, replies);

      const copied = yield* Deferred.make<void>();
      let copyFinished = false;
      const item = Object.assign(new NodeEvents.EventEmitter(), {
        setSavePath: () => {},
        getSavePath: () => "/srv/downloads/human",
        getFilename: () => "r.csv",
      });
      debuggee.emit("Page.downloadWillBegin", { guid: "human" });
      expect(
        host.placeDownload(debuggee.tab.webContents, item as unknown as Electron.DownloadItem, () =>
          Deferred.await(copied).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                copyFinished = true;
              }),
            ),
          ),
        ),
      ).toBe(true);
      const params = { guid: "human", state: "completed" };
      debuggee.emit("Page.downloadProgress", params);
      item.emit("done", {}, "completed");
      yield* TestClock.adjust("29999 millis");
      expect(downloads).toEqual([]);
      expect(warnings).toEqual([]);

      yield* TestClock.adjust("1 millis");
      const completion = encodeJson({ method: "Browser.downloadProgress", params });
      expect(downloads).toEqual([completion]);
      expect(warnings).toHaveLength(1);
      expect(copyFinished).toBe(false);

      yield* Deferred.succeed(copied, undefined);
      yield* settle;
      expect(copyFinished).toBe(true);
      expect(downloads).toEqual([completion]);
      expect(warnings).toHaveLength(1);
    }).pipe(
      Effect.provide(
        Logger.layer(
          [
            Logger.make(({ logLevel, message }) => {
              if (logLevel === "Warn") warnings.push(message);
            }),
          ],
          { mergeWithExisting: false },
        ),
      ),
    );
  });

  it.effect("tells a download the person clicked from one the agent's input started", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);

      yield* host.handleCommandLine(
        encodeJson({
          type: "cdp",
          ...key,
          message: encodeJson({ id: 1, method: "DOM.getDocument", params: {} }),
        }),
      );
      expect(host.humanStartedDownload(debuggee.tab.webContents)).toBe(true);
      yield* host.handleCommandLine(
        encodeJson({
          type: "cdp",
          ...key,
          message: encodeJson({
            id: 2,
            method: "Input.dispatchMouseEvent",
            params: { type: "mousePressed", x: 1, y: 1 },
          }),
        }),
      );
      expect(host.humanStartedDownload(debuggee.tab.webContents)).toBe(false);
    }),
  );
});
