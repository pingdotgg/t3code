import * as NodeEvents from "node:events";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type * as Electron from "electron";

import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import {
  DEFAULT_TOOL_WINDOW_SIZE,
  updateToolWindowState,
  type DesktopToolWindowKind,
  type DesktopToolWindowStatePatch,
} from "../settings/DesktopPopoutWindowSettings.ts";
import {
  gitHistoryWindowKind,
  isGitHistoryWindow,
  makeGitHistoryWindowsController,
  resolveInitialGitWindowBounds,
  type GitWindowDisplayBounds,
} from "./GitHistoryWindow.ts";

const PRIMARY_DISPLAY: GitWindowDisplayBounds = { x: 0, y: 0, width: 1920, height: 1080 };
const EXTERNAL_DISPLAY: GitWindowDisplayBounds = { x: 1920, y: 0, width: 2560, height: 1440 };

function makeFakeChildWindow(initialBounds: GitWindowDisplayBounds, maximized = false) {
  const winEmitter = new NodeEvents.EventEmitter();
  const wcEmitter = new NodeEvents.EventEmitter();
  let destroyed = false;
  let minimized = false;
  let isMax = maximized;
  let bounds = { ...initialBounds };
  let normalBounds = { ...initialBounds };
  let webContentsFocused = false;

  const webContents = Object.assign(wcEmitter, {
    focus: () => {
      webContentsFocused = true;
    },
  });

  const child = Object.assign(winEmitter, {
    webContents,
    isDestroyed: () => destroyed,
    isMinimized: () => minimized,
    isMaximized: () => isMax,
    isFullScreen: () => false,
    getBounds: () => ({ ...bounds }),
    getNormalBounds: () => ({ ...normalBounds }),
    maximize: () => {
      isMax = true;
      winEmitter.emit("maximize");
    },
    close: () => {
      if (destroyed) return;
      winEmitter.emit("close");
      destroyed = true;
      winEmitter.emit("closed");
    },
    setBoundsForTest: (next: GitWindowDisplayBounds) => {
      bounds = { ...next };
      if (!isMax) normalBounds = { ...next };
      winEmitter.emit("resize");
    },
    wasWebContentsFocused: () => webContentsFocused,
  });

  return child as unknown as Electron.BrowserWindow & {
    setBoundsForTest: (next: GitWindowDisplayBounds) => void;
    wasWebContentsFocused: () => boolean;
  };
}

describe("Git history tool window boundary, bounds persistence, and reveal", () => {
  it.effect("opens Git history only on the same-origin static tool document", () =>
    Effect.sync(() => {
      for (const scheme of ["agentvela", "agentvela-dev"]) {
        const owner = `${scheme}://app/threads/one`;
        const history = `${scheme}://app/git-history.html`;
        assert.isTrue(isGitHistoryWindow(history, owner, "git-history-one", history));
        for (const other of [
          "agentvela://other",
          "agentvela://app:3000",
          `${scheme === "agentvela" ? "agentvela-dev" : "agentvela"}://app`,
        ]) {
          assert.isFalse(
            isGitHistoryWindow(`${other}/git-history.html`, owner, "git-history-one", history),
          );
          assert.isFalse(isGitHistoryWindow(history, other, "git-history-one", history));
        }
      }

      const owner = "http://localhost:3000/threads/one";
      const history = "http://localhost:3000/git-history.html";
      assert.isTrue(isGitHistoryWindow(history, owner, "git-history-one", history));
      assert.isTrue(isGitHistoryWindow(history, owner, "git-history-diff-one", history));
      assert.equal(gitHistoryWindowKind("git-history-one"), "git");
      assert.equal(gitHistoryWindowKind("git-history-diff-one"), "git-diff");

      for (const url of [
        "about:blank",
        "file:///git-history.html",
        "javascript:alert(1)",
        "https://example.test/git-history.html",
        "http://localhost:3001/git-history.html",
        "http://localhost:3000/git-history.html?url=evil",
        "http://localhost:3000/git-history.html#evil",
        "http://localhost:3000/threads/one",
        "http://user:password@localhost:3000/git-history.html",
      ]) {
        assert.isFalse(isGitHistoryWindow(url, owner, "git-history-one", history));
      }
      assert.isFalse(isGitHistoryWindow(history, owner, "_blank", history));
      assert.isFalse(isGitHistoryWindow(history, owner, "git-history-", history));
    }),
  );

  it.effect(
    "tracks live child windows by frameName, reveals them via ElectronWindow.reveal, cleans up on closed, and validates display bounds",
    () =>
      Effect.gen(function* () {
        let state = DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS;
        let displays: readonly GitWindowDisplayBounds[] = [PRIMARY_DISPLAY, EXTERNAL_DISPLAY];
        const service = {
          get: Effect.sync(() => state),
          setToolWindowState: (kind: DesktopToolWindowKind, patch: DesktopToolWindowStatePatch) =>
            Effect.sync(() => {
              const field = kind === "git" ? "gitWindow" : "gitDiffWindow";
              state = { ...state, [field]: updateToolWindowState(kind, state[field], patch) };
              return { settings: state, changed: true };
            }),
        } as unknown as DesktopAppSettings.DesktopAppSettings["Service"];

        const startupSnapshot = state;
        const controller = yield* makeGitHistoryWindowsController({
          desktopSettings: service,
          readDisplays: () => displays,
          getCachedSettings: () => startupSnapshot,
          logWarning: () => Effect.void,
        });

        const gitFrame = "git-history-repo-1";
        const diffFrame = "git-history-diff-repo-1";
        const gitChild = makeFakeChildWindow({ x: 2050, y: 120, width: 1360, height: 880 });
        const diffChild = makeFakeChildWindow({ x: 240, y: 160, width: 1220, height: 820 });

        controller.trackCreatedWindow({
          frameName: gitFrame,
          child: gitChild,
          normalBoundsOnDisplay: (normalBounds) => normalBounds,
        });
        controller.trackCreatedWindow({
          frameName: diffFrame,
          child: diffChild,
          normalBoundsOnDisplay: (normalBounds) => normalBounds,
        });

        const revealedWindows: Electron.BrowserWindow[] = [];
        const revealed = yield* controller.revealChildWindow(gitFrame, (win) =>
          Effect.sync(() => {
            revealedWindows.push(win);
          }),
        );
        assert.isTrue(revealed);
        assert.deepEqual(revealedWindows, [gitChild]);
        assert.isTrue(gitChild.wasWebContentsFocused());

        gitChild.setBoundsForTest({ x: 2100, y: 140, width: 1400, height: 900 });
        gitChild.maximize();
        yield* controller.flushAllBounds;
        assert.deepEqual(state.gitWindow, {
          bounds: { x: 2100, y: 140, width: 1400, height: 900 },
          isMaximized: true,
        });

        // Reopening in the same session uses latest saved bounds even when startup snapshot is stale.
        const reopenedOpts = controller.browserWindowOptionsFor({
          frameName: gitFrame,
          iconOption: {},
          backgroundColor: "#000000",
          webPreferences: {},
        });
        assert.equal(reopenedOpts.x, 2100);
        assert.equal(reopenedOpts.y, 140);
        assert.equal(reopenedOpts.width, 1400);
        assert.equal(reopenedOpts.height, 900);

        // Disconnecting the external monitor falls back safely to default visible bounds.
        displays = [PRIMARY_DISPLAY];
        assert.deepEqual(
          resolveInitialGitWindowBounds("git", state.gitWindow, displays),
          DEFAULT_TOOL_WINDOW_SIZE.git,
        );

        gitChild.close();
        const afterClose = yield* controller.revealChildWindow(gitFrame, () => Effect.void);
        assert.isFalse(afterClose);

        // Diff window remains tracked independently until closed.
        const diffRevealed = yield* controller.revealChildWindow(diffFrame, () => Effect.void);
        assert.isTrue(diffRevealed);
      }),
  );
});
