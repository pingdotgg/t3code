import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as TestMediaQueries from "effect/ui/html/testing/TestMediaQueries";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { AppNoDeps } from "../src/components/App.ts";
import { AppMessage } from "../src/components/app/appSchema.ts";
import { AppRoute } from "../src/routes.ts";
import { thread } from "../testkit/FakeServer.ts";
import {
  initialMemoryIssues,
  initialMemoryPullRequests,
} from "../testkit/fixtures/SourceControl.ts";
import * as Turns from "../testkit/fixtures/Turns.ts";
import { defaultWorkflowsState, type WorkflowsState } from "../testkit/fixtures/Workflows.ts";
import { makePlayApp, type PlayHost, PlayServers } from "../testkit/PlayApp.ts";
import type { WorkflowsOptions } from "../testkit/server/Workflows.ts";

const mod = () => (isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true });

const base = defaultWorkflowsState;
const releaseRun = base.snapshot.runs[0]!;
const releaseQuestion = base.snapshot.questions[0]!;
const releaseDetail = base.details["wf-2"]!;
const triageDetail = base.details["wf-1"]!;

/** Workflows on, as Labs turns them on, over `state`. */
const workflowsHost = (
  workflows: WorkflowsOptions = {},
  host: Omit<PlayHost, "environmentId"> = {},
): Omit<PlayHost, "environmentId"> => ({
  shell: { threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Release notes" })] },
  ...host,
  workflows: { state: base, ...workflows },
  serverConfig: { settings: { ...DEFAULT_SERVER_SETTINGS, workflowsEnabled: true } },
});

const workflowsApp = (
  url: string,
  workflows: WorkflowsOptions = {},
  host: Omit<PlayHost, "environmentId"> = {},
) =>
  Layer.mergeAll(
    makePlayApp({ url, primary: workflowsHost(workflows, host) }),
    TestGlobalEvents.layer,
    TestMediaQueries.layer,
  );

/** The default runs with another release waiting on its own question, asked later. */
const twoReleases: WorkflowsState = (() => {
  const nextRun = {
    ...releaseRun,
    runId: "wf-3",
    title: "Release 2.0.2",
    updatedAt: "2026-11-26T01:03:00.000Z",
  };
  return {
    ...base,
    snapshot: {
      ...base.snapshot,
      runs: [nextRun, ...base.snapshot.runs],
      questions: [
        releaseQuestion,
        {
          ...releaseQuestion,
          runId: "wf-3",
          request: { title: "Ship release 2.0.2?", choices: ["Ship", "Hold"] },
          askedAt: "2026-11-26T01:03:00.000Z",
        },
      ],
    },
    details: { ...base.details, "wf-3": { ...releaseDetail, run: nextRun } },
  };
})();

const pickedOption = (name: RegExp) =>
  Locator.and(HtmlLocator.role("option", { name }), Locator.attr("aria-selected", "true"));
const questions = HtmlLocator.role("listbox", { name: "Questions" });
const reasonFor = (title: string) => HtmlLocator.label(`Reason for ${title}`);

it.effect(
  "a question that needs a reason keeps the typed one across a remount and the run's steps loading, then sends it",
  () =>
    Effect.gen(function* () {
      const reason = reasonFor("Ship release 2.0.1?");
      const hold = HtmlLocator.role("button", { name: /Hold/ });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
          yield* play.expect(Locator.text("Ship release 2.0.1?", { exact: false })).toExist();
          yield* play.click(hold);
          yield* play
            .expect(Locator.text("Hold needs a reason. Write it, then press", { exact: false }))
            .toExist();
          yield* play.type(reason, "Waiting on QA");
        }),
      );
      // Remounted, as while its environment reconnects, and its steps still on their way.
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const workflows = (yield* PlayServers).primary.workflows;
      yield* play.expect(reason).toHaveValue("Waiting on QA");
      yield* workflows.releaseRuns;
      yield* play.expect(Locator.text("What the run did", { exact: false })).toExist();
      yield* play.expect(reason).toHaveValue("Waiting on QA");

      yield* play.click(hold);
      // All runs stays on the run, which goes on.
      yield* play.expect(HtmlLocator.role("article", { name: "Release 2.0.1" })).toExist();
      yield* play.expect(pickedOption(/Release 2\.0\.1/)).toExist();
      assert.deepStrictEqual(workflows.answers, [
        { runId: "wf-2", name: "ship", choice: "Hold", reason: "Waiting on QA" },
      ]);
      yield* play.click(HtmlLocator.role("button", { name: "Needs you" }));
      yield* play.expect(Locator.text("0 waiting · 1 answered", { exact: false })).toExist();
      yield* play
        .expect(Locator.text("Answered Hold. The run goes on without you.", { exact: false }))
        .toExist();
    }).pipe(Effect.provide(workflowsApp("/workflows", { holdRuns: true }))),
);

const summedTriage: WorkflowsState = {
  ...base,
  details: {
    ...base.details,
    "wf-1": {
      ...triageDetail,
      steps: triageDetail.steps.map((step) =>
        step.name === "fetch-prs"
          ? { ...step, status: "failed" as const, detail: "The token expired. Sign in again." }
          : {
              ...step,
              said: `最初の確認です。次に進みます。\n\n\`\`\`ts\nconst a = 1;\n\n${"const b = 2;\n".repeat(30)}\`\`\`\n\nDone.`,
            },
      ),
    },
  },
};

it.effect("a run's steps sum up a failure or a reply in its first sentence, code kept whole", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(HtmlLocator.role("option", { name: /Nightly PR triage/ }));
    const steps = HtmlLocator.role("navigation", { name: "Steps so far" });
    yield* play.expect(Locator.inside(steps, Locator.text("The token expired."))).toExist();
    yield* play.expect(Locator.inside(steps, Locator.text("最初の確認です。"))).toExist();
    // The reply's preview stops before its fenced example rather than cutting it.
    const card = HtmlLocator.role("region", { name: "review-agent" });
    yield* play
      .expect(Locator.inside(card, Locator.text("最初の確認です。次に進みます。")))
      .toExist();
  }).pipe(Effect.provide(workflowsApp("/workflows", { state: summedTriage }))),
);

it.effect(
  "Needs you answers by number and Enter, sends only on a bare Mod+Enter from the reason, and keeps the run picked while its answer lands",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const workflows = (yield* PlayServers).primary.workflows;
      const modifiedEnter = isMacPlatform(navigator.platform) ? "⌘ Enter" : "Ctrl Enter";

      // A number from the question's Open run button arms a choice and hands Enter to the list.
      yield* play.expect(pickedOption(/Release 2\.0\.1/)).toExist();
      yield* play.focus(HtmlLocator.role("button", { name: /Open run/ }));
      yield* play
        .expect(
          Locator.text("Pick with a number, then confirm with Enter, or click a choice.", {
            exact: false,
          }),
        )
        .toExist();
      yield* play.press("1");
      yield* play.expect(Locator.text("Answer Ship? Press", { exact: false })).toExist();
      yield* play.expect(questions).toBeFocused();
      // Escape leaves the filter for the list; holding it must not disarm the choice.
      yield* play.press("/");
      yield* play.press("Escape");
      yield* play.expect(questions).toBeFocused();
      yield* play.press("Escape", { repeat: true });
      yield* play.expect(Locator.text("Answer Ship? Press", { exact: false })).toExist();
      // Enter leaves the filter for the list; holding it must not answer the armed question.
      yield* play.press("/");
      yield* play.expect(HtmlLocator.role("searchbox", { name: "Filter questions" })).toBeFocused();
      yield* play.press("Enter");
      yield* play.expect(questions).toBeFocused();
      yield* play.press("Enter", { repeat: true });
      yield* play.press("Enter", { repeat: true });
      yield* play.expect(Locator.text("Answer Ship? Press", { exact: false })).toExist();
      assert.deepStrictEqual(workflows.answers, []);
      yield* play.press("Enter");
      // Answered, Needs you moves on to the next question.
      yield* play.expect(pickedOption(/Release 2\.0\.2/)).toExist();
      yield* play.expect(Locator.text("1 waiting · 1 answered", { exact: false })).toExist();

      // From the reason field only a bare Mod+Enter sends, and the hint offers it there.
      const reason = reasonFor("Ship release 2.0.2?");
      yield* play.press("1");
      yield* play.expect(Locator.text(modifiedEnter, { exact: false })).toBeAbsent();
      yield* play.focus(reason);
      yield* play.expect(Locator.text(modifiedEnter, { exact: false })).toExist();
      yield* play.press("Enter", { ...mod(), shift: true });
      yield* play.expectIgnored();
      yield* play.press("Enter", { ctrl: true, alt: true });
      yield* play.expectIgnored();
      yield* play.expect(Locator.text("1 waiting · 1 answered", { exact: false })).toExist();

      // Its reply is held, as on a slow link, while the scope changes to All runs.
      const reply = workflows.holdAnswers();
      yield* play.press("Enter", mod());
      yield* play.click(HtmlLocator.role("button", { name: "All runs" }));
      yield* play.expect(pickedOption(/Release 2\.0\.2/)).toExist();
      yield* reply;
      yield* play
        .expect(Locator.text("3 runs · 0 waiting on you · 2 answered", { exact: false }))
        .toExist();
      yield* play.expect(pickedOption(/Release 2\.0\.2/)).toExist();
      assert.deepStrictEqual(
        workflows.answers.map(({ runId, choice }) => [runId, choice]),
        [
          ["wf-2", "Ship"],
          ["wf-3", "Ship"],
        ],
      );
    }).pipe(Effect.provide(workflowsApp("/workflows?view=queue", { state: twoReleases }))),
);

it.effect("where the list is hidden, Enter sends the armed choice, not the focused one", () =>
  Effect.gen(function* () {
    yield* TestMediaQueries.set("(max-width: 767px)", true);
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const hold = HtmlLocator.role("button", { name: /Hold/ });
    yield* play.expect(hold).toExist();
    yield* play.expect(questions).toBeAbsent();
    yield* play.focus(hold);
    yield* play.press("1");
    yield* play.expect(Locator.text("Answer Ship? Press", { exact: false })).toExist();
    yield* play.press("Enter");
    yield* play.expect(Locator.text("Answer Ship? Press", { exact: false })).toBeAbsent();
    assert.deepStrictEqual(
      (yield* PlayServers).primary.workflows.answers.map(({ choice }) => choice),
      ["Ship"],
    );
  }).pipe(Effect.provide(workflowsApp("/workflows?view=queue&run=wf-2"))),
);

it.effect("a long list mounts only the rows near the picked one, which says where it is", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const rowId = (index: number) =>
      `workflow-inbox-${encodeURIComponent(JSON.stringify([`r${index}`, "ship"]))}`;
    const row = (index: number) => Locator.inside(questions, Locator.attr("id", rowId(index)));
    yield* play.expect(row(0)).toHaveAttribute("aria-setsize", "300");
    yield* play.expect(row(0)).toHaveAttribute("aria-selected", "true");
    yield* play.expect(row(299)).toBeAbsent();

    yield* play.focus(questions);
    for (let step = 0; step < 30; step++) yield* play.press("j");
    yield* play.expect(Locator.text("r30: ship it?", { exact: false })).toExist();
    yield* play.expect(row(30)).toHaveAttribute("aria-posinset", "31");
    yield* play.expect(questions).toHaveAttribute("aria-activedescendant", rowId(30));
    yield* play.expect(row(0)).toBeAbsent();
    yield* play.expect(row(299)).toBeAbsent();
  }).pipe(
    Effect.provide(
      workflowsApp("/workflows?view=queue", {
        state: (() => {
          const ids = Array.from({ length: 300 }, (_, index) => index);
          return {
            ...base,
            snapshot: {
              ...base.snapshot,
              runs: ids.map((index) => ({
                ...releaseRun,
                runId: `r${index}`,
                title: `Run ${index}`,
              })),
              questions: ids.map((index) => ({
                ...releaseQuestion,
                runId: `r${index}`,
                request: { title: `r${index}: ship it?`, choices: ["Ship", "Hold"] },
                askedAt: new Date(Date.parse(releaseQuestion.askedAt) + index * 1000).toISOString(),
              })),
            },
          };
        })(),
      }),
    ),
  ),
);

it.effect("a linked run the list leaves out stays answerable after its row is picked", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Ship release 1.9.0?", { exact: false })).toExist();
    // Picking its row lets go of the link; the run is still read on its own.
    yield* play.click(HtmlLocator.role("option", { name: /Release 1\.9\.0/ }));
    yield* play.expect(Locator.text("Ship release 1.9.0?", { exact: false })).toExist();
    yield* play.expect(Locator.text("Closed elsewhere", { exact: false })).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: /Ship/ }));
    // Answered, Needs you moves on to the question still waiting.
    yield* play.expect(Locator.text("1 waiting · 1 answered", { exact: false })).toExist();
    yield* play.expect(pickedOption(/Release 2\.0\.1/)).toExist();
  }).pipe(
    Effect.provide(
      workflowsApp("/workflows?view=queue&run=old", {
        state: (() => {
          const oldRun = { ...releaseRun, runId: "old", title: "Release 1.9.0" };
          const oldQuestion = {
            ...releaseQuestion,
            runId: "old",
            request: { title: "Ship release 1.9.0?", choices: ["Ship", "Hold"] },
          };
          return {
            ...base,
            details: {
              ...base.details,
              old: { ...releaseDetail, run: oldRun, questions: [oldQuestion] },
            },
          };
        })(),
      }),
    ),
  ),
);

it.effect("a run link the server crashed reading says why, rather than that it is not there", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play
      .expect(Locator.text("Reading the run failed on the server.", { exact: false }))
      .toExist();
    yield* play
      .expect(Locator.text("This environment has no run with that link.", { exact: false }))
      .toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "Back to the list" }));
    yield* play
      .expect(Locator.text("Reading the run failed on the server.", { exact: false }))
      .toBeAbsent();
  }).pipe(
    Effect.provide(
      workflowsApp("/workflows?run=gone", {
        unreadable: { gone: "Reading the run failed on the server." },
      }),
    ),
  ),
);

const paneWithoutRun = JSON.stringify([{ kind: "issue", key: "demo" }]);

it.effect(
  "a run link the server does not have says so, and a pane link without its run says that",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      yield* play
        .expect(Locator.text("This environment has no run with that link.", { exact: false }))
        .toExist();
      yield* router.push(AppRoute.Workflows({ search: { pane: paneWithoutRun } }));
      yield* play
        .expect(Locator.text("This link does not say which run this is from.", { exact: false }))
        .toExist();
    }).pipe(Effect.provide(workflowsApp("/workflows?run=gone"))),
);

it.effect(
  "a run links the runs it invoked and the run that invoked it, both dropped from the list",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      // The invoked run stands in for the wait on it, under its own title.
      yield* play.expect(Locator.text("Label sync", { exact: false })).toExist();

      yield* router.push(AppRoute.Workflows({ search: { run: "wf-2" } }));
      yield* play.expect(Locator.text("Ship release 2.0.1?", { exact: false })).toExist();
      yield* play.press("o");
      yield* play.click(HtmlLocator.role("button", { name: "Part of Quarterly release train" }));
      yield* play
        .expect(HtmlLocator.role("heading", { name: "Quarterly release train" }))
        .toExist();
    }).pipe(
      Effect.provide(
        workflowsApp("/workflows?run=wf-1", {
          state: (() => {
            const step = triageDetail.steps[0]!;
            const later = "2026-11-26T00:04:00.000Z";
            const invoked = {
              ...triageDetail.run,
              runId: "dropped",
              workflow: "label-sync",
              title: "Label sync",
              parentRunId: "wf-1",
              parentStep: "sync",
            };
            const child = { ...releaseRun, parentRunId: "old-parent", parentStep: "release" };
            const parent = { ...releaseRun, runId: "old-parent", title: "Quarterly release train" };
            return {
              ...base,
              snapshot: {
                ...base.snapshot,
                runs: base.snapshot.runs.map((run) => (run.runId === "wf-2" ? child : run)),
              },
              details: {
                ...base.details,
                "wf-1": {
                  ...triageDetail,
                  steps: [
                    ...triageDetail.steps,
                    { ...step, name: "sync/start", kind: "step", startedAt: later, endedAt: later },
                    { ...step, name: "sync", kind: "wait", startedAt: later, endedAt: later },
                  ],
                  children: [invoked],
                },
                dropped: { ...triageDetail, run: invoked, steps: [], references: [] },
                "wf-2": { ...releaseDetail, run: child },
                "old-parent": { ...releaseDetail, run: parent, steps: [] },
              },
            };
          })(),
        }),
      ),
    ),
);

/** The release run, about the thread that wrote its notes, with a second question asked later. */
const linkedRelease: WorkflowsState = {
  ...base,
  snapshot: {
    ...base.snapshot,
    runs: base.snapshot.runs.map((run) =>
      run.runId === "wf-2"
        ? {
            ...run,
            subject: {
              kind: "thread",
              key: "thread-1",
              address: { threadId: "thread-1" },
              title: "Release notes",
              url: null,
            },
          }
        : run,
    ),
    questions: [
      releaseQuestion,
      {
        ...releaseQuestion,
        name: "package",
        request: { title: "Ship the build?", choices: ["Ship", "Hold"] },
        askedAt: "2026-11-26T01:03:00.000Z",
      },
    ],
  },
};

it.effect(
  "a run, its linked item, transcript and pull request open in place and Escape or Back closes them",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      const run = HtmlLocator.role("region", { name: "The run" });
      const linked = HtmlLocator.role("region", { name: "Linked item" });
      const later = HtmlLocator.role("heading", { name: "Ship the build?" });
      const pane = () =>
        JSON.parse(
          new URL(router.location().url, "http://t3.local").searchParams.get("pane") ?? "null",
        );

      // O opens the picked question's run, not the run's first question, and Esc goes Back.
      yield* play.click(Locator.inside(questions, Locator.attr("id", /package/)));
      yield* play.expect(later).toExist();
      yield* play.press("o");
      yield* play.expect(run).toBeFocused();
      assert.match(router.location().url, /detail=run/);
      yield* play.press("Escape");
      yield* play.expect(run).toBeAbsent();
      yield* play.expect(later).toExist();
      yield* router.forward;
      yield* play.expect(run).toExist();
      yield* router.back;
      yield* play.expect(run).toBeAbsent();

      // The page header has no use for Esc: the run stays open.
      yield* play.click(HtmlLocator.role("button", { name: /Open run/ }));
      yield* play.expect(run).toExist();
      yield* play.focus(HtmlLocator.role("button", { name: "Definitions" }));
      yield* play.press("Escape");
      yield* play.expect(run).toExist();
      yield* play.click(HtmlLocator.role("button", { name: /Back to decision/ }));
      yield* play.expect(run).toBeAbsent();

      // The question's linked item opens with its chip or L.
      const chip = Locator.inside(
        HtmlLocator.role("group", { name: "Linked items" }),
        HtmlLocator.role("button", { name: /Release notes/ }),
      );
      yield* play.click(chip);
      yield* play.expect(linked).toBeFocused();
      yield* play.press("Escape");
      yield* play.expect(linked).toBeAbsent();
      yield* play.focus(questions);
      yield* play.press("l");
      yield* play.expect(linked).toBeFocused();
      yield* play.press("Escape");
      yield* play.expect(linked).toBeAbsent();

      // A run's transcript and pull request open one at a time in its place.
      yield* play.click(HtmlLocator.role("button", { name: "All runs" }));
      yield* play.click(HtmlLocator.role("option", { name: /Nightly PR triage/ }));
      yield* play.click(HtmlLocator.role("button", { name: /Transcript/ }));
      yield* play.expect(linked).toExist();
      assert.deepStrictEqual(pane(), [{ thread: "thread-1" }]);
      yield* play.press("Escape");
      yield* play.expect(linked).toBeAbsent();
      yield* play.click(
        Locator.inside(
          HtmlLocator.role("list", { name: "What the run touched" }),
          HtmlLocator.role("button", { name: /port T3 Code web app/ }),
        ),
      );
      yield* play.expect(linked).toExist();
      yield* play.expect(HtmlLocator.role("tab")).toBeAbsent();
      assert.deepStrictEqual(pane(), [{ kind: "pullRequest", key: "github:pingdotgg/t3code#142" }]);
      yield* play.click(HtmlLocator.role("button", { name: /Back to run/ }));
      yield* play.expect(linked).toBeAbsent();
      assert.notMatch(router.location().url, /pane=/);
    }).pipe(
      Effect.provide(
        workflowsApp(
          "/workflows?view=queue",
          { state: linkedRelease },
          { pullRequests: { hosted: initialMemoryPullRequests() } },
        ),
      ),
    ),
);

it.effect(
  "a subagent's card in a run's transcript opens it in its thread's panel, as apps/web (#64703)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      yield* play.click(HtmlLocator.role("option", { name: /Nightly PR triage/ }));
      yield* play.click(HtmlLocator.role("button", { name: /Transcript/ }));
      yield* play.click(HtmlLocator.role("button", { name: /Worked for/ }));
      yield* play.click(
        Locator.inside(
          HtmlLocator.role("region", { name: "Linked item" }),
          HtmlLocator.role("button", { name: "Open Subagent" }),
        ),
      );
      // The run shows the thread without its panel, so the thread's page opens with it there.
      yield* play.expect(HtmlLocator.role("tab", { name: /Clamp audit/ })).toExist();
      assert.match(router.location().url, /\/local\/thread-1/);
    }).pipe(
      Effect.provide(
        workflowsApp(
          "/workflows",
          {},
          {
            shell: {
              threads: [
                thread({ id: "thread-1", projectId: "proj-1", title: "Release notes" }),
                thread({
                  id: Turns.SUBAGENT,
                  projectId: "proj-1",
                  title: "Clamp audit",
                  lineage: {
                    rootThreadId: "thread-1",
                    parentThreadId: "thread-1",
                    relationshipToParent: "subagent",
                  },
                }),
              ],
            },
            threads: { timelines: { "thread-1": { projection: Turns.subagentMessage } } },
          },
        ),
      ),
    ),
);

it.effect("a pull request and an issue list the workflow runs about them, each a link", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;

    yield* router.push(AppRoute.PullRequests());
    yield* play.click(HtmlLocator.role("button", { name: /^#142 / }));
    yield* play.expect(HtmlLocator.role("heading", { name: "Workflow runs" })).toExist();
    yield* play
      .expect(HtmlLocator.role("link", { name: /Nightly PR triage/ }))
      .toHaveAttribute("href", "/workflows?env=local&run=wf-1");
    yield* play.expect(HtmlLocator.role("link", { name: /Release 2\.0\.1/ })).toBeAbsent();

    yield* router.push(AppRoute.Issues());
    yield* play.click(HtmlLocator.role("button", { name: /^#98 / }));
    const release = HtmlLocator.role("link", { name: /Release 2\.0\.1/ });
    yield* play.expect(release).toHaveAttribute("href", "/workflows?env=local&run=wf-2");
    // Its open question shows beside it.
    yield* play
      .expect(Locator.inside(release, Locator.text("Ship release 2.0.1?", { exact: false })))
      .toExist();
    yield* play.expect(HtmlLocator.role("link", { name: /Nightly PR triage/ })).toBeAbsent();
  }).pipe(
    Effect.provide(
      workflowsApp(
        "/",
        {
          state: {
            ...base,
            snapshot: {
              ...base.snapshot,
              runs: base.snapshot.runs.map((run) =>
                run.runId === "wf-2"
                  ? {
                      ...run,
                      subject: {
                        kind: "issue",
                        key: "98",
                        address: null,
                        title: "Add @pierre/highlights syntax highlighting to Effect UI markdown",
                        url: "https://github.com/pingdotgg/t3code/issues/98",
                      },
                    }
                  : run,
              ),
            },
          },
        },
        {
          pullRequests: { hosted: initialMemoryPullRequests() },
          issues: { hosted: initialMemoryIssues() },
        },
      ),
    ),
  ),
);

it.effect("Workflows collapses the open sidebar, and leaving opens it again", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* play.expect(Locator.text("Ship release 2.0.1?", { exact: false })).toExist();
    yield* play.expect(Locator.attr("data-sidebar-state", "collapsed")).toExist();
    yield* router.push(AppRoute.Settings());
    yield* play.expect(Locator.attr("data-sidebar-state", "expanded")).toExist();
    yield* router.push(AppRoute.Workflows());
    yield* play.expect(Locator.attr("data-sidebar-state", "collapsed")).toExist();
  }).pipe(Effect.provide(workflowsApp("/workflows"))),
);

it.effect("an address naming an environment that is away says so, not another's runs", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* router.push(AppRoute.Workflows({ search: { env: EnvironmentId.make("build-box") } }));
    yield* play.expect(Locator.text("build-box is not connected", { exact: false })).toExist();
    yield* play.expect(Locator.text("Ship release 2.0.1?", { exact: false })).toBeAbsent();
  }).pipe(Effect.provide(workflowsApp("/workflows"))),
);

it.effect("an address naming an environment still making its first connection waits for it", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* router.push(AppRoute.Workflows({ search: { env: EnvironmentId.make("build-box") } }));
    yield* play.expect(Locator.text("Loading workflow runs…", { exact: false })).toExist();
    yield* play.expect(Locator.text("build-box is not connected", { exact: false })).toBeAbsent();
    yield* play.expect(Locator.text("Ship release 2.0.1?", { exact: false })).toBeAbsent();
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/workflows",
          primary: workflowsHost(),
          saved: [
            {
              environmentId: EnvironmentId.make("build-box"),
              label: "build-box",
              transport: (host) => host.setDeferInitialConfig(Deferred.makeUnsafe()),
            },
          ],
        }),
        TestGlobalEvents.layer,
      ),
    ),
  ),
);

it.effect(
  "every server's definitions list together, a file opens on its own server and offers its path (#51940)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      yield* router.push(AppRoute.Workflows({ search: { definitions: "all" } }));
      yield* play
        .expect(HtmlLocator.role("combobox", { name: "Environment" }))
        .toHaveText(/All servers/);
      yield* play.expect(HtmlLocator.role("heading", { name: "Local" })).toExist();

      yield* play.click(HtmlLocator.role("button", { name: /nightly-review\.ts/ }));
      assert.strictEqual(
        router.location().url,
        "/workflows?env=local&definitions=all&file=nightly-review.ts",
      );
      const title = HtmlLocator.role("heading", { name: "nightly-review.ts" });
      yield* play.fire(title, "contextmenu", {
        button: 2,
        x: 40,
        y: 40,
        shift: false,
        ctrl: false,
        alt: false,
        meta: false,
      });
      yield* play.click(HtmlLocator.role("menuitem", { name: "Copy path" }));
      yield* play.expect(HtmlLocator.role("menuitem", { name: "Copy path" })).toBeAbsent();

      // The breadcrumb goes back to every server's list.
      yield* play.click(HtmlLocator.role("button", { name: "Definitions" }));
      assert.strictEqual(router.location().url, "/workflows?definitions=all");
    }).pipe(Effect.provide(workflowsApp("/workflows"))),
);

const leaving = Locator.text("Leave without saving? Your changes to this file are lost.", {
  exact: false,
});

it.effect("leaving a workflow file with unsaved changes asks first", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    // A new file is a draft until it is saved.
    yield* play.click(HtmlLocator.role("button", { name: "Definitions" }));
    yield* play.click(HtmlLocator.role("button", { name: "New file" }));
    yield* play.type(HtmlLocator.label("File name"), "draft.ts");
    yield* play.click(HtmlLocator.role("button", { name: "Create" }));
    yield* play.expect(HtmlLocator.label("Source of draft.ts")).toExist();
    const editing = router.location().url;

    yield* router.push(AppRoute.Usage());
    yield* play.expect(leaving).toExist();
    assert.strictEqual(router.location().url, editing);
    yield* play.click(HtmlLocator.role("button", { name: "Cancel" }));
    assert.strictEqual(router.location().url, editing);

    // The page's own breadcrumb is a search patch, which the draft stops as well.
    yield* play.click(HtmlLocator.role("button", { name: "Workflows" }));
    yield* play.expect(leaving).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Leave" }));
    yield* play.expect(HtmlLocator.label("Source of draft.ts")).toBeAbsent();
    // The page's addresses pin the environment they are on, as apps/web's.
    assert.strictEqual(router.location().url, "/workflows?env=local");
    assert.deepStrictEqual((yield* PlayServers).primary.workflows.saves, []);
  }).pipe(Effect.provide(workflowsApp("/workflows"))),
);

it.effect(
  "files dropped on a thread while a workflow file is unsaved are attached on Leave",
  () => {
    const history = Router.memoryHistory("/workflows");
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      // Every address the app shows along the way.
      const shown: Array<string> = [];
      yield* router.changes.pipe(
        Stream.runForEach((location) =>
          Effect.sync(() => shown.push(location.url + location.hash)),
        ),
        Effect.forkScoped,
      );
      const button = (name: string) => HtmlLocator.role("button", { name });
      yield* play.click(HtmlLocator.role("button", { name: "Definitions" }));
      yield* play.click(HtmlLocator.role("button", { name: "New file" }));
      yield* play.type(HtmlLocator.label("File name"), "draft.ts");
      yield* play.click(HtmlLocator.role("button", { name: "Create" }));
      yield* play.expect(HtmlLocator.label("Source of draft.ts")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: /^Toggle main sidebar/ }));

      yield* play.drop(HtmlLocator.role("button", { name: /^Release notes/ }), {
        files: [new File(["hello"], "notes.txt", { type: "text/plain" })],
      });
      yield* play.expect(leaving).toExist();
      yield* play.click(button("Leave"));
      yield* play.expect(HtmlLocator.label("Source of draft.ts")).toBeAbsent();
      assert.strictEqual(router.location().url, "/local/thread-1");
      // The drop's files reach the thread's composer.
      yield* play.expect(Locator.text("notes.txt", { exact: false })).toExist();
      // The address never carries the drop, nor does what Settings returns to.
      assert.strictEqual(router.location().hash, "");
      yield* play.click(button("Settings"));
      yield* play.click(button("Close settings"));
      play.root.send(AppMessage.RequestedCloseAppModal());
      yield* play.expect(button("Close settings")).toBeAbsent();
      assert.strictEqual(router.location().url, "/local/thread-1");
      assert.isFalse(history.entries().some((entry) => entry.includes("#")));
      assert.include(shown, "/local/thread-1");
      assert.isFalse(shown.some((address) => address.includes("#")));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({ url: "/workflows", history, primary: workflowsHost() }),
          TestGlobalEvents.layer,
          TestMediaQueries.layer,
        ),
      ),
      Effect.scoped,
    );
  },
);

it.effect("the run filter finds a title typed without its accents, as apps/web (#63862)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(HtmlLocator.role("option", { name: /Nightly PR triage/ })).toExist();
    yield* play.type(HtmlLocator.label("Filter runs"), "resume cafe");
    yield* play.expect(HtmlLocator.role("option", { name: /Résumé du café/ })).toExist();
    yield* play.expect(HtmlLocator.role("option", { name: /Nightly PR triage/ })).toBeAbsent();
  }).pipe(
    Effect.provide(
      workflowsApp("/workflows", {
        state: {
          ...base,
          snapshot: {
            ...base.snapshot,
            runs: [
              { ...releaseRun, runId: "wf-3", title: "Résumé du café" },
              ...base.snapshot.runs,
            ],
          },
        },
      }),
    ),
  ),
);
