import { ThreadId } from "@t3tools/contracts";
import { Component } from "effect/ui";
import { HtmlCommand } from "effect/ui/html";
import { Story } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";

import { PersistStoredValue } from "../lib/storage.ts";
import { memoryEnvironmentId } from "../services/T3Server.test-fixtures.ts";
import { DiffViewEvents, DiffViewMessage, DiffViewNoDeps, FocusSurface } from "./DiffView.ts";

const props = {
  cwd: "/repo/codething-mvp",
  files: [],
  theme: "dark",
  threadId: ThreadId.make("thread-focus"),
  environmentId: memoryEnvironmentId,
  turnCount: 2,
} as const;

/** The pending Commands, by name, with their args. */
const pendingOf = (s: {
  readonly current: {
    readonly pending: ReadonlyArray<{
      readonly command: { readonly name: string; readonly args: unknown };
    }>;
  };
}) => s.current.pending.map(({ command }) => ({ name: command.name, args: command.args }));

it("opening a surface focuses its tab's default control once the tab has drawn it", () => {
  const s = Story.start(DiffViewNoDeps, props).keepPending("config").keepPending("diffContext");
  // An empty panel focuses its launcher only after a user gesture opened it.
  assert.deepInclude(pendingOf(s), {
    name: "t3/panel/FocusSurface",
    args: { id: "launcher", gesture: true },
  });
  s.resolve(FocusSurface, true).send(DiffViewMessage.PickedAddSurface({ kind: "files" }));
  assert.deepInclude(pendingOf(s), {
    name: "t3/panel/FocusSurface",
    args: { id: "files", gesture: false },
  });
  s.resolve(PersistStoredValue, Component.noop)
    // The tab's lazy body has not drawn yet: the focus waits for a paint and tries again.
    .resolve(FocusSurface, false)
    .expectExact(HtmlCommand.WaitForPaint)
    .resolve(HtmlCommand.WaitForPaint, undefined);
  assert.deepInclude(pendingOf(s), {
    name: "t3/panel/FocusSurface",
    args: { id: "files", gesture: false },
  });
  s.resolve(FocusSurface, true).expectNone();
});

it("a new browser tab whose session arrived first is drawn once", () => {
  const tabId = "tab-1";
  const snapshot = {
    threadId: props.threadId,
    tabId,
    navStatus: { _tag: "Success", url: "http://localhost:5173/", title: "Dashboard" },
    canGoBack: false,
    canGoForward: false,
    runtime: "server",
    updatedAt: "2026-12-02T00:00:00.000Z",
  } as const;
  const s = Story.start(DiffViewNoDeps, props)
    .keepPending("config")
    .keepPending("diffContext")
    .resolve(FocusSurface, true)
    .send(DiffViewMessage.PickedAddSurface({ kind: "browser" }));
  s.resolve(PersistStoredValue, Component.noop)
    .resolve(FocusSurface, true)
    .send(DiffViewMessage.ListedPreviews({ sessions: [snapshot] }))
    .send(DiffViewMessage.OpenedPreviewStart({ surfaceId: "browser:new", snapshot }));
  assert.deepStrictEqual(
    s.current.model.surfaces.map((surface) => surface.id),
    [`browser:${tabId}`],
  );
});

it("diff.toggle shows the Diff tab, and closes the panel when the Diff tab is in front", () => {
  const s = Story.start(DiffViewNoDeps, props)
    .keepPending("config")
    .keepPending("diffContext")
    .resolve(FocusSurface, true)
    .send(DiffViewMessage.ReceivedDiffToggle({ show: true }));
  assert.strictEqual(s.current.model.activeId, "diff");
  s.resolve(PersistStoredValue, Component.noop)
    .resolve(FocusSurface, true)
    .send(DiffViewMessage.ReceivedDiffToggle({ show: false }))
    .emitted(DiffViewEvents.RequestedClose());
  // Find on page waits for a preview in front; the Diff tab takes none.
  s.send(DiffViewMessage.ReceivedPreviewFind());
  assert.isNull(s.current.model.previewFind);
});

it("a commit link opens its commit in the Diff tab unless a panel action came first (#48573)", () => {
  const scope = "commit:0123456789abcdef0123456789abcdef01234567";
  const sha = scope.slice(7);
  const s = Story.start(DiffViewNoDeps, props)
    .keepPending("config")
    .keepPending("diffContext")
    .resolve(FocusSurface, true)
    .send(DiffViewMessage.MarkedLinkOpen({ token: "t:1" }))
    .send(DiffViewMessage.ReceivedCommitLink({ sha, token: "t:1" }));
  assert.strictEqual(s.current.model.activeId, "diff");
  assert.strictEqual(s.current.model.diffReveal?.scope, scope);
  // A tab opened while the next lookup ran cancels it.
  s.resolve(PersistStoredValue, Component.noop)
    .resolve(FocusSurface, true)
    .send(DiffViewMessage.HandledDiffReveal({ seq: 1 }))
    .send(DiffViewMessage.MarkedLinkOpen({ token: "t:2" }))
    .send(DiffViewMessage.PickedAddSurface({ kind: "files" }))
    .resolve(PersistStoredValue, Component.noop)
    .resolve(FocusSurface, true)
    .send(DiffViewMessage.ReceivedCommitLink({ sha, token: "t:2" }));
  assert.strictEqual(s.current.model.activeId, "files");
  assert.isNull(s.current.model.diffReveal);
});
