import { ThreadId } from "@t3tools/contracts";
import { Story } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";

import { BrowserAction } from "../../domain/preview.ts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "../../lib/keybindings.ts";
import { ImportAppsWebHistory } from "./browserHistory.ts";
import { PreviewSurfaceMessage, PreviewSurfaceNoDeps } from "./PreviewSurface.ts";
import { ServerBrowserEvent } from "./serverBrowser.ts";

const threadId = ThreadId.make("thread-preview-story");
const props = {
  threadId,
  snapshot: {
    threadId,
    tabId: "tab-1",
    navStatus: { _tag: "Idle" },
    canGoBack: false,
    canGoForward: false,
    runtime: "server",
    updatedAt: "2026-12-01T00:00:00.000Z",
  },
  keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
} as const;

it("the Browser panel says why its headless browser cannot start until Try again, as apps/web (#50651)", () => {
  const s = Story.start(PreviewSurfaceNoDeps, props)
    .keepPending("settings")
    .keepPending(ImportAppsWebHistory)
    .send(
      PreviewSurfaceMessage.ReportedBrowser({
        event: ServerBrowserEvent.BrowserUnavailable({ reason: "Chromium is still installing." }),
      }),
    );
  assert.strictEqual(s.current.model.unavailable, "Chromium is still installing.");
  const attempt = s.current.model.attempt;
  s.send(PreviewSurfaceMessage.PressedTryAgain());
  assert.strictEqual(s.current.model.unavailable, null);
  assert.strictEqual(s.current.model.attempt, attempt + 1);
});

it("Hard reload of a page the desktop draws reloads it there, which asks before leaving, as apps/web (#51570)", () => {
  const s = Story.start(PreviewSurfaceNoDeps, props)
    .keepPending("settings")
    .keepPending(ImportAppsWebHistory)
    .send(PreviewSurfaceMessage.ReceivedDesktopHosted({ hosted: true }))
    .send(PreviewSurfaceMessage.PickedMoreItem({ value: "hard-reload" }));
  assert.deepStrictEqual(
    s.current.model.command?.action,
    BrowserAction.Reload({ ignoreCache: true }),
  );
  assert.isFalse(
    s.current.pending.some(({ command }) => command.name === "t3/preview/AdjustPreview"),
  );
});
