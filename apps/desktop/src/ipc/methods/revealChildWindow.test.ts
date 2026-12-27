import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Electron from "electron";

import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import { revealChildWindow } from "./revealChildWindow.ts";

describe("revealChildWindow", () => {
  it.effect("reveals a tracked git child window only when invoked from the main window", () =>
    Effect.gen(function* () {
      const revealedFrames: string[] = [];
      const mainWin = {
        isDestroyed: () => false,
        webContents: { id: 7 },
      } as unknown as Electron.BrowserWindow;
      const layer = Layer.merge(
        Layer.mock(ElectronWindow.ElectronWindow, {
          main: Effect.succeedSome(mainWin),
        }),
        Layer.mock(DesktopWindow.DesktopWindow, {
          revealChildWindow: (frameName) =>
            Effect.sync(() => {
              revealedFrames.push(frameName);
              return true;
            }),
        }),
      );

      const untrusted = yield* revealChildWindow
        .handler({ frameName: "git-history-repo" }, { sender: { id: 99 } })
        .pipe(Effect.provide(layer));
      assert.strictEqual(untrusted, false);
      assert.deepStrictEqual(revealedFrames, []);

      const trusted = yield* revealChildWindow
        .handler({ frameName: "git-history-repo" }, { sender: { id: 7 } })
        .pipe(Effect.provide(layer));
      assert.strictEqual(trusted, true);
      assert.deepStrictEqual(revealedFrames, ["git-history-repo"]);
    }),
  );
});
