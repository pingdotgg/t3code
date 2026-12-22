import { ProjectSearchContentsError } from "@t3tools/contracts";
import { assert, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { Story } from "effect/ui/testing";
import { HtmlCommand } from "effect/ui/html";
import { Query } from "effect/ui";
import { AsyncResult } from "effect/reactivity";

import { HighlightSearchLines, type SearchLineToken } from "../../queries/HighlightSearchLines.ts";
import { setAppliedThemeSyntax } from "../../lib/syntaxTheme.ts";
import { SidebarApi, SidebarRequestError } from "../../services/SidebarApi.ts";
import * as SidebarApiFixtures from "../../services/SidebarApi.test-fixtures.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import { ProjectId } from "@t3tools/contracts";
import {
  CommandPaletteMessage,
  CommandPaletteNoDeps,
  SearchProjectFiles,
  WaitForSearchScan,
} from "../CommandPalette.ts";

const NO_OPTIONS = { caseSensitive: false, wholeWord: false, useRegex: false };
const searched: Array<string> = [];
let timesOut = false;

const sidebar = Layer.effect(
  SidebarApi,
  Effect.map(Effect.service(SidebarApi), (memory) =>
    SidebarApi.of({
      ...memory,
      searchContents: ({ query }) =>
        Effect.sync(() => searched.push(query)).pipe(
          Effect.andThen(
            timesOut
              ? Effect.fail(
                  new SidebarRequestError({
                    operation: "searchContents",
                    cause: new ProjectSearchContentsError({
                      failure: "search_index_scan_timed_out",
                      cwd: "/work/bench",
                      queryLength: 6,
                      limit: 500,
                    }),
                  }),
                )
              : Effect.succeed({ matches: [], truncated: false, invalidRegex: false }),
          ),
        ),
    }),
  ),
).pipe(Layer.provide(SidebarApiFixtures.layerMemory));

layer(SearchProjectFiles.layer.pipe(Layer.provideMerge(sidebar)), { buildPerTest: true })(
  "SearchProjectFiles",
  (it) => {
    it.effect("content search waits apps/web's 120 ms after typing before it asks", () =>
      Effect.gen(function* () {
        searched.length = 0;
        timesOut = false;
        const run = yield* SearchProjectFiles.make({
          mode: "contents",
          cwd: "/work/bench",
          query: "helper",
          options: NO_OPTIONS,
        }).effect.pipe(Effect.forkChild);
        yield* TestClock.adjust("119 millis");
        assert.deepStrictEqual(searched, []);
        yield* TestClock.adjust("1 millis");
        const answer = yield* Fiber.join(run);
        assert.deepStrictEqual(searched, ["helper"]);
        assert.strictEqual(answer._tag, "FoundProjectMatches");
      }),
    );

    it.effect("a first-scan timeout comes back with the server's reason, marked for a retry", () =>
      Effect.gen(function* () {
        timesOut = true;
        const run = yield* SearchProjectFiles.make({
          mode: "contents",
          cwd: "/work/bench",
          query: "helper",
          options: NO_OPTIONS,
        }).effect.pipe(Effect.forkChild);
        yield* TestClock.adjust("120 millis");
        const answer = yield* Fiber.join(run);
        // The server's own reason, as apps/web shows it.
        assert.deepStrictEqual(
          answer._tag === "FailedProjectSearch"
            ? { scanTimedOut: answer.scanTimedOut, message: answer.message }
            : null,
          {
            scanTimedOut: true,
            message: "Failed to search workspace contents in '/work/bench'.",
          },
        );
      }),
    );
  },
);

layer(WaitForSearchScan.layer)("WaitForSearchScan", (it) => {
  it.effect("ends after apps/web's 30 seconds", () =>
    Effect.gen(function* () {
      const wait = yield* WaitForSearchScan.make({ query: "helper" }).effect.pipe(Effect.forkChild);
      yield* TestClock.adjust("29999 millis");
      assert.isUndefined(wait.pollUnsafe());
      yield* TestClock.adjust("1 millis");
      assert.deepStrictEqual(
        yield* Fiber.join(wait),
        CommandPaletteMessage.ElapsedSearchScanWait({ query: "helper" }),
      );
    }),
  );
});

const props = {
  open: true,
  primaryEnvironmentId: LOCAL_ENVIRONMENT_ID,
  projects: [
    {
      id: ProjectId.make("bench"),
      environmentId: LOCAL_ENVIRONMENT_ID,
      title: "bench",
      workspaceRoot: "/work/bench",
      defaultProvider: null,
      defaultModel: null,
      ref: { environmentId: LOCAL_ENVIRONMENT_ID, projectId: ProjectId.make("bench") },
    },
  ],
  threads: [],
  theme: "dark",
} as const;

it.effect("a timed-out first scan searches again after the wait, for as long as it times out", () =>
  Effect.gen(function* () {
    const s = yield* Story.make(CommandPaletteNoDeps, props);
    s.keepPending("theme")
      .keepPending("configs")
      .keepPending("favicons")
      .keepPending("finalPullRequests");
    const search = SearchProjectFiles.make({
      mode: "contents",
      cwd: "/work/bench",
      query: "helper",
      options: NO_OPTIONS,
    });
    const timedOut = CommandPaletteMessage.FailedProjectSearch({
      query: "helper",
      message: "Workspace scan timed out.",
      scanTimedOut: true,
    });
    s.send(CommandPaletteMessage.OpenedInMode({ mode: "contents" }))
      .resolve(HtmlCommand.Focus, { found: true })
      .send(CommandPaletteMessage.UpdatedQuery({ value: "helper" }))
      .expectExact(search)
      .resolve(SearchProjectFiles, timedOut)
      .expectExact(WaitForSearchScan.make({ query: "helper" }))
      .resolve(WaitForSearchScan, CommandPaletteMessage.ElapsedSearchScanWait({ query: "helper" }))
      .expectExact(search)
      .resolve(SearchProjectFiles, timedOut)
      .expectExact(WaitForSearchScan.make({ query: "helper" }));
    assert.strictEqual(s.model.error, "Workspace scan timed out.");
    // Once the user types something else, the old wait searches nothing.
    s.resolve(WaitForSearchScan, CommandPaletteMessage.ElapsedSearchScanWait({ query: "help" }));
    assert.isFalse(s.model.searching);
  }),
);

it.effect("the rows colour again when the applied syntax colours change", () =>
  Effect.gen(function* () {
    const answers = yield* Queue.unbounded<ReadonlyMap<string, ReadonlyArray<SearchLineToken>>>();
    yield* HighlightSearchLines.changes({
      appearance: "dark",
      lines: [{ path: "a.ts", text: "const helper = 1;" }],
    }).pipe(
      Stream.filter(AsyncResult.isSuccess),
      Stream.runForEach((answer) => Queue.offer(answers, answer.value)),
      Effect.forkScoped,
    );
    const colourOfConst = (answer: ReadonlyMap<string, ReadonlyArray<SearchLineToken>>) =>
      answer.get("a.ts\nconst helper = 1;")?.[0]?.color;
    const before = colourOfConst(yield* Queue.take(answers));
    assert.isDefined(before);
    setAppliedThemeSyntax({ dark: { keyword: { color: "#ff0000" } }, light: {} });
    let after: string | undefined = before;
    while (after !== "#ff0000") after = colourOfConst(yield* Queue.take(answers));
    assert.strictEqual(after, "#ff0000");
    setAppliedThemeSyntax(undefined);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(HighlightSearchLines.layer, Query.layer()))),
);
