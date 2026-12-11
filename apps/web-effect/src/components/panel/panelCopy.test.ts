import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { mFallback } from "gt-i18n";

import { panelSurfaceCopy } from "./panelCopy.ts";
import type { PanelSurface } from "./panelSurface.ts";

const context = {
  previewUrl: null,
  sideChatTitle: "Check the clamp",
  environmentId: EnvironmentId.make("studio"),
  threadId: "thread-1",
  cwd: "/home/theo/t3code",
};
const tab = (kind: "file" | "files" | "preview" | "pull-request" | "terminal", path = "") =>
  ({ id: `${kind}:${path}`, kind, path, revealLine: 0 }) satisfies PanelSurface;

// apps/web resolveActiveReferenceCopyTarget: the tab in front copies what it shows.
it("a right-panel tab copies its page, path, folder or side chat, and a loading link waits", () => {
  const file = panelSurfaceCopy(tab("file", "src/clamp.ts"), context, mFallback);
  assert.deepInclude(file, { kind: "file", value: "src/clamp.ts" });
  assert.deepInclude(file, { paletteTitle: "Copy file path", successTitle: "File path copied" });

  assert.deepInclude(panelSurfaceCopy(tab("files"), context, mFallback), {
    kind: "folder",
    value: "/home/theo/t3code",
  });

  assert.isNull(panelSurfaceCopy(tab("preview", "tab-1"), context, mFallback));
  assert.deepInclude(
    panelSurfaceCopy(
      tab("preview", "tab-1"),
      { ...context, previewUrl: "http://localhost:5173/" },
      mFallback,
    ),
    { kind: "browser-url", value: "http://localhost:5173/", successTitle: "Browser URL copied" },
  );

  const sideChat = panelSurfaceCopy(
    { id: "thread:side-1", kind: "thread", path: ThreadId.make("side-1"), revealLine: 0 },
    context,
    mFallback,
  );
  assert.deepInclude(sideChat, { kind: "thread", description: "Check the clamp" });

  assert.strictEqual(panelSurfaceCopy(tab("pull-request"), context, mFallback), "wait");
  assert.isNull(panelSurfaceCopy(tab("terminal"), context, mFallback));
});
