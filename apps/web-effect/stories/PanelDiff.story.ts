import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { thread } from "../testkit/FakeServer.ts";
import * as Timeline from "../testkit/fixtures/Timeline.ts";
import { storedLocally } from "../testkit/FakeBrowser.ts";
import { makePlayApp, type PlayAppOptions, PlayServers } from "../testkit/PlayApp.ts";
import type { ReviewOptions } from "../testkit/server/Review.ts";
import type { DesktopCopyFileInput } from "@t3tools/contracts/ipc";

const at = (iso: string) => DateTime.makeUnsafe(iso);
const mod = () => (isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true });
const hunk = (line: string) => `@@ -1 +1,2 @@\n x\n+${line}\n`;
const region = (name: string) => HtmlLocator.role("region", { name });
const scope = (name: string) => HtmlLocator.role("button", { name: `Diff scope: ${name}` });

/** thread-1 finished a turn; thread-2 has not. */
const timelines = {
  "thread-1": {
    projection: {
      runs: [Timeline.run("thread-1", "run-1", 1, "completed", "msg-1")],
      messages: [Timeline.userMessage("thread-1", "msg-1", "run-1", "Add a usage view")],
      visibleTurnItems: [
        Timeline.item("thread-1", 1, {
          id: "user-1",
          type: "user_message",
          messageId: "msg-1",
          inputIntent: "turn_start",
          text: "Add a usage view",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        }),
        Timeline.item("thread-1", 2, {
          id: "checkpoint-1",
          type: "checkpoint",
          checkpointId: "cp-1",
          scopeId: "scope-root",
          files: [],
        }),
      ],
    },
  },
};

const diffApp = (
  review: ReviewOptions,
  url = "/local/thread-1",
  threadTimelines: Record<string, unknown> = timelines,
  storage?: PlayAppOptions["storage"],
  desktop?: PlayAppOptions["desktop"],
) =>
  Layer.mergeAll(
    makePlayApp({
      url,
      ...(storage === undefined ? {} : { storage }),
      ...(desktop === undefined ? {} : { desktop }),
      primary: {
        shell: {
          threads: [
            thread({
              id: "thread-1",
              projectId: "proj-1",
              title: "Try Effect UI",
              updatedAt: at("2026-01-01T03:00:00.000Z"),
            }),
            thread({
              id: "thread-2",
              projectId: "proj-1",
              title: "Port the sidebar",
              updatedAt: at("2026-01-01T02:00:00.000Z"),
            }),
          ],
        },
        threads: { timelines: threadTimelines as typeof timelines },
        review,
      },
    }),
    TestGlobalEvents.layer,
  );

const openDiff = Effect.gen(function* () {
  const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
  yield* play.press("b", { ...mod(), alt: true });
  yield* play.click(HtmlLocator.role("button", { name: /^Diff/ }));
  return play;
});

it.effect(
  "the Diff surface reviews the branch, uncommitted changes, the latest turn and a commit, with test files hidden",
  () =>
    Effect.gen(function* () {
      const play = yield* openDiff;
      yield* play.expect(region("apps/web-effect/src/components/UsageView.ts")).toExist();
      yield* play.expect(region("src/math.test.ts")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Hide test files" }));
      yield* play.expect(region("src/math.test.ts")).toBeAbsent();

      yield* play.click(scope("Changes"));
      yield* play.click(HtmlLocator.role("menuitemradio", { name: "Uncommitted" }));
      yield* play.expect(region("src/math.ts")).toExist();

      yield* play.click(scope("Uncommitted"));
      yield* play.click(HtmlLocator.role("menuitemradio", { name: "Latest turn" }));
      yield* play.expect(scope("Latest turn")).toExist();
      yield* play.expect(region("src/turn.ts")).toExist();

      yield* play.click(scope("Latest turn"));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Commits" }));
      yield* play.click(HtmlLocator.role("menuitemradio", { name: /^Add usage view/ }));
      yield* play.expect(scope("Add usage view")).toExist();
      yield* play.expect(region("apps/web-effect/src/components/UsageView.ts")).toExist();
    }).pipe(
      Effect.provide(
        diffApp({
          branch: {
            files: [
              { path: "apps/web-effect/src/components/UsageView.ts", hunks: hunk("usage") },
              { path: "src/math.test.ts", hunks: hunk("test") },
            ],
          },
          workingTree: { files: [{ path: "src/math.ts", hunks: hunk("clamp") }] },
          commits: [
            {
              sha: "abc1234",
              subject: "Add usage view",
              files: [
                { path: "apps/web-effect/src/components/UsageView.ts", hunks: hunk("usage") },
              ],
            },
          ],
          turns: { "thread-1": { files: [{ path: "src/turn.ts", hunks: hunk("turn") }] } },
        }),
      ),
    ),
);

it.effect("a commit's age in the scope menu keeps counting up while the menu stays open", () =>
  Effect.gen(function* () {
    const play = yield* openDiff;
    yield* play.click(scope("Changes"));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Commits" }));
    const commit = HtmlLocator.role("menuitemradio", { name: /^Add usage view/ });
    yield* play.expect(commit).toHaveText(/just now/);
    yield* TestClock.adjust("3 minutes");
    yield* play.expect(commit).toHaveText(/3m ago/);
  }).pipe(
    Effect.provide(
      diffApp({
        branch: { files: [{ path: "src/usage.ts", hunks: hunk("usage") }] },
        commits: [
          {
            sha: "abc1234",
            subject: "Add usage view",
            files: [{ path: "src/usage.ts", hunks: hunk("usage") }],
          },
        ],
      }),
    ),
  ),
);

it.effect(
  "before a turn completes the scope offers no Latest turn (#60417), and a branch too big to send reads a file's patch as it opens",
  () =>
    Effect.gen(function* () {
      const play = yield* openDiff;
      yield* play.click(scope("Changes"));
      yield* play.expect(HtmlLocator.role("menuitemradio", { name: "Uncommitted" })).toExist();
      yield* play.expect(HtmlLocator.role("menuitemradio", { name: "Latest turn" })).toBeAbsent();
      yield* play.keydown(HtmlLocator.role("menuitemradio", { name: "Uncommitted" }), "Escape");

      yield* play.click(HtmlLocator.role("button", { name: "Expand src/file5.ts" }));
      yield* play.expect(region("src/file5.ts")).toHaveText(/patch of src\/file5\.ts/);
      yield* play.expect(HtmlLocator.role("button", { name: "Collapse src/file5.ts" })).toExist();
    }).pipe(
      Effect.provide(
        diffApp(
          {
            branch: {
              files: Array.from({ length: 6 }, (_, index) => ({
                path: `src/file${index}.ts`,
                hunks: hunk(`patch of src/file${index}.ts`),
              })),
            },
          },
          "/local/thread-2",
        ),
      ),
    ),
);

it.effect(
  "tracked changes stay when the untracked scan fails and a refresh reads them again; a turn across repositories narrows to one",
  () =>
    Effect.gen(function* () {
      const play = yield* openDiff;
      yield* play.click(scope("Changes"));
      yield* play.click(HtmlLocator.role("menuitemradio", { name: "Uncommitted" }));
      yield* play.expect(region("src/tracked.ts")).toExist();
      yield* play
        .expect(Locator.text("Untracked changes could not be loaded", { exact: false }))
        .toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Refresh diff" }));
      yield* play.expect(region("src/untracked.ts")).toExist();

      yield* play.click(scope("Uncommitted"));
      yield* play.click(HtmlLocator.role("menuitemradio", { name: "Latest turn" }));
      yield* play.expect(region("web/src/app.ts")).toExist();
      yield* play.expect(region("server/src/server.ts")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Repository: All repositories" }));
      yield* play.click(HtmlLocator.role("menuitemradio", { name: "server" }));
      yield* play.expect(region("web/src/app.ts")).toBeAbsent();
      yield* play.expect(region("server/src/server.ts")).toExist();
    }).pipe(
      Effect.provide(
        diffApp({
          workingTree: {
            files: [
              { path: "src/tracked.ts", hunks: hunk("tracked") },
              { path: "src/untracked.ts", hunks: hunk("new"), untracked: true },
            ],
          },
          untrackedScan: "fails-once",
          turns: {
            "thread-1": {
              repositories: [
                { name: "web", files: [{ path: "src/app.ts", hunks: hunk("app") }] },
                { name: "server", files: [{ path: "src/server.ts", hunks: hunk("server") }] },
              ],
            },
          },
        }),
      ),
    ),
);

const edit = (id: string, ordinal: number, lines: ReadonlyArray<string>) =>
  Timeline.item("thread-1", ordinal, {
    id,
    type: "file_change",
    fileName: "/workspace/codething-mvp/src/math.ts",
    operation: "edit",
    diffStr: `@@ -1,1 +1,${1 + lines.length} @@\n export const one = 1;\n${lines.map((line) => `+${line}\n`).join("")}`,
  });

it.effect("a declined edit's message is not called an unsupported diff, as apps/web (#69437)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(HtmlLocator.role("button", { name: /^Worked for/ }));
    yield* play.click(HtmlLocator.role("button", { name: /math\.ts/ }));
    yield* play.click(HtmlLocator.role("button", { name: "Open diff" }));
    yield* play.expect(Locator.text("The user declined this request.")).toExist();
    yield* play.expect(Locator.text("Unsupported diff format", { exact: false })).toBeAbsent();
  }).pipe(
    Effect.provide(
      diffApp({}, "/local/thread-1", {
        "thread-1": {
          projection: {
            runs: [Timeline.run("thread-1", "run-1", 1, "completed", "msg-1")],
            visibleTurnItems: [
              Timeline.item("thread-1", 1, {
                id: "declined-edit",
                type: "file_change",
                status: "failed",
                fileName: "/workspace/codething-mvp/src/math.ts",
                operation: "edit",
                oldStr: "hello world",
                newStr: "hello there",
                diffStr: "The user declined this request.",
              }),
            ],
          },
        },
      }),
    ),
  ),
);

it.effect("an edit's Open diff shows only that edit, named relative to the workspace", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(HtmlLocator.role("button", { name: /^Worked for/ }));
    yield* play.click(HtmlLocator.role("button", { name: "Changed 1 file" }));
    // The second edit, which added two lines.
    yield* play.click(
      HtmlLocator.role("button", { name: /^Edited codething-mvp\/src\/math\.ts\+2-0/ }),
    );
    yield* play.click(HtmlLocator.role("button", { name: "Open diff" }));
    yield* play.expect(scope("Tool call")).toExist();
    yield* play.expect(region("src/math.ts")).toHaveCount(1);
    yield* play.expect(region("src/math.ts")).toHaveText(/four = 4/);
  }).pipe(
    Effect.provide(
      diffApp({}, "/local/thread-1", {
        "thread-1": {
          projection: {
            runs: [Timeline.run("thread-1", "run-1", 1, "completed", "msg-1")],
            visibleTurnItems: [
              edit("edit-1", 1, ["export const two = 2;"]),
              edit("edit-2", 2, ["export const three = 3;", "export const four = 4;"]),
            ],
          },
        },
      }),
    ),
  ),
);

it.effect(
  "a folded short list of a branch too big to send loads in one grouped read [#62390]",
  () =>
    Effect.gen(function* () {
      const play = yield* openDiff;
      yield* play.expect(HtmlLocator.role("button", { name: "Expand src/grouped5.ts" })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Expand src/grouped5.ts" }));
      yield* play.expect(region("src/grouped5.ts")).toHaveText(/patch of src\/grouped5\.ts/);
      const reads = (yield* PlayServers).primary.review.previews.flatMap((input) =>
        input.files === undefined && input.file === undefined
          ? []
          : [(input.files ?? [input.file!]).map((file) => file.path)],
      );
      assert.deepStrictEqual(reads, [
        Array.from({ length: 6 }, (_, index) => `src/grouped${index}.ts`),
      ]);
    }).pipe(
      Effect.provide(
        diffApp(
          {
            branch: {
              files: Array.from({ length: 6 }, (_, index) => ({
                path: `src/grouped${index}.ts`,
                hunks: hunk(`patch of src/grouped${index}.ts`),
              })),
            },
          },
          "/local/thread-2",
          timelines,
          {
            local: {
              "t3code:client-settings:v1": JSON.stringify({
                ...DEFAULT_CLIENT_SETTINGS,
                diffFilesCollapsed: true,
              }),
            },
          },
        ),
      ),
    ),
);

const DIFF_STORE_KEY = "t3code:diff-panel-state:v1";
const decodeSaved = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const threadKey = "local:thread-1";

it.effect(
  "the Diff opens on the scope apps/web saved for the thread, and a new pick is saved where apps/web reads it",
  () =>
    Effect.gen(function* () {
      const play = yield* openDiff;
      yield* play.expect(scope("Uncommitted")).toExist();
      yield* play.expect(region("src/math.ts")).toExist();

      yield* play.click(scope("Uncommitted"));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Commits" }));
      yield* play.click(HtmlLocator.role("menuitemradio", { name: /^Add usage view/ }));
      yield* play.expect(scope("Add usage view")).toExist();
      const saved = (yield* storedLocally).local?.[DIFF_STORE_KEY] ?? "";
      assert.deepStrictEqual(yield* decodeSaved(saved), {
        state: {
          byThreadKey: {
            [threadKey]: { kind: "commit", sha: "abc1234", baseRef: "origin/release" },
          },
          defaultScope: "branch",
          branchBaseRefByThreadKey: { [threadKey]: "origin/release" },
          gitRepositoryPathByThreadKey: {},
        },
        version: 2,
      });
    }).pipe(
      Effect.provide(
        diffApp(
          {
            workingTree: { files: [{ path: "src/math.ts", hunks: hunk("clamp") }] },
            commits: [{ sha: "abc1234", subject: "Add usage view", files: [] }],
          },
          "/local/thread-1",
          timelines,
          {
            local: {
              // As apps/web's diffPanelStore saves it (version 2).
              [DIFF_STORE_KEY]: JSON.stringify({
                state: {
                  byThreadKey: { [threadKey]: { kind: "unstaged" } },
                  defaultScope: "branch",
                  branchBaseRefByThreadKey: { [threadKey]: "origin/release" },
                  gitRepositoryPathByThreadKey: {},
                },
                version: 2,
              }),
            },
          },
        ),
      ),
    ),
);

const foldedApp = () =>
  diffApp({
    branch: {
      files: [
        { path: "src/math.ts", hunks: hunk("clamp") },
        { path: "src/usage.ts", hunks: hunk("usage") },
      ],
    },
  });

const toggle = (verb: "Expand" | "Collapse", path: string) =>
  HtmlLocator.role("button", { name: `${verb} ${path}` });

// Files start folded, as the client's default; the fold a reader sets is the session's.
it.effect("a file unfolded by hand stays so when its Diff tab closes and opens again", () =>
  Effect.gen(function* () {
    const play = yield* openDiff;
    yield* play.click(toggle("Expand", "src/math.ts"));
    yield* play.expect(toggle("Collapse", "src/math.ts")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Close Diff" }));
    yield* play.expect(region("src/math.ts")).toBeAbsent();
    // Its last tab gone, the panel closed: it opens again on its launcher.
    yield* play.press("b", { ...mod(), alt: true });
    yield* play.click(HtmlLocator.role("button", { name: /^Diff/ }));
    yield* play.expect(toggle("Collapse", "src/math.ts")).toExist();
    yield* play.expect(toggle("Expand", "src/usage.ts")).toExist();
  }).pipe(Effect.provide(foldedApp())),
);

const folder = (path: string) =>
  Locator.and(HtmlLocator.role("treeitem"), Locator.attr("title", path));

it.effect(
  "the Diff file tree keeps folders collapsed when the panel opens again and the scope changes, as apps/web (#65938)",
  () =>
    Effect.gen(function* () {
      const play = yield* openDiff;
      yield* play.click(HtmlLocator.role("button", { name: "Show file tree" }));
      yield* play.click(folder("src"));
      yield* play.expect(folder("src")).toHaveAttribute("aria-expanded", "false");
      yield* play.expect(folder("lib")).toHaveAttribute("aria-expanded", "true");
      yield* play.click(HtmlLocator.role("button", { name: "Close Diff" }));
      yield* play.expect(folder("src")).toBeAbsent();
      yield* play.press("b", { ...mod(), alt: true });
      yield* play.click(HtmlLocator.role("button", { name: /^Diff/ }));
      yield* play.expect(folder("src")).toHaveAttribute("aria-expanded", "false");
      yield* play.expect(folder("lib")).toHaveAttribute("aria-expanded", "true");

      yield* play.click(scope("Changes"));
      yield* play.click(HtmlLocator.role("menuitemradio", { name: "Uncommitted" }));
      yield* play.expect(region("lib/four.ts")).toExist();
      yield* play.expect(folder("src")).toHaveAttribute("aria-expanded", "false");
    }).pipe(
      Effect.provide(
        diffApp({
          branch: {
            files: [
              { path: "src/a/one.ts", hunks: hunk("one") },
              { path: "src/b/two.ts", hunks: hunk("two") },
              { path: "lib/three.ts", hunks: hunk("three") },
            ],
          },
          workingTree: {
            files: [
              { path: "src/a/one.ts", hunks: hunk("one") },
              { path: "src/b/two.ts", hunks: hunk("two") },
              { path: "lib/four.ts", hunks: hunk("four") },
            ],
          },
        }),
      ),
    ),
);

// Runs after the story above, which unfolded the same thread's file in an app of its own.
it.effect("a fresh app starts with none of an earlier app's folds", () =>
  Effect.gen(function* () {
    const play = yield* openDiff;
    yield* play.expect(region("src/math.ts")).toExist();
    yield* play.expect(toggle("Expand", "src/math.ts")).toExist();
  }).pipe(Effect.provide(foldedApp())),
);

it.effect(
  "a diff file in a folder named ~ opens the project file, not the home folder's, as apps/web (#64586)",
  () =>
    Effect.gen(function* () {
      const play = yield* openDiff;
      yield* play.click(
        Locator.and(HtmlLocator.role("button"), Locator.attr("title", "~/notes.md")),
      );
      yield* play.expect(HtmlLocator.role("tab", { name: /notes\.md/ })).toExist();
      const { reads } = (yield* PlayServers).primary.workspace;
      assert.deepStrictEqual(
        [...new Set(reads.map((read) => read.relativePath))],
        ["./~/notes.md"],
      );
    }).pipe(
      Effect.provide(diffApp({ branch: { files: [{ path: "~/notes.md", hunks: hunk("x") }] } })),
    ),
);

const copiedFiles: Array<DesktopCopyFileInput> = [];

it.effect("on desktop, a diff file header's menu copies the file itself", () =>
  Effect.gen(function* () {
    const play = yield* openDiff;
    yield* play.fire(
      Locator.inside(region("src/math.ts"), Locator.attr("data-diffs-header")),
      "contextmenu",
      { button: 2, x: 40, y: 40, shift: false, ctrl: false, alt: false, meta: false },
    );
    yield* play.click(HtmlLocator.role("menuitem", { name: "Copy file" }));
    yield* play.expect(Locator.text("File copied", { exact: false })).toExist();
    assert.deepStrictEqual(
      copiedFiles.map(({ path, name }) => ({ path, name })),
      [{ path: "/workspace/codething-mvp/src/math.ts", name: "math.ts" }],
    );
  }).pipe(
    Effect.provide(
      diffApp(
        { branch: { files: [{ path: "src/math.ts", hunks: hunk("clamp") }] } },
        "/local/thread-1",
        timelines,
        undefined,
        {
          copyFile: async (input) => {
            copiedFiles.push(input);
            return "copied";
          },
        },
      ),
    ),
  ),
);
