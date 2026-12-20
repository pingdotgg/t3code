import { Router } from "effect/ui";
import { HtmlLocator, HtmlPlay, TestMediaQueries } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  ServerProvider,
  UsageLimitSourceId,
  type ProviderUsageAccess,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { TestClock } from "effect/testing";

import { isMacPlatform } from "@t3tools/shared/keybindings";

import { AppNoDeps } from "./components/App.ts";
import { AppMessage } from "./components/app/appSchema.ts";
import { ConnectAgentView } from "./components/auth/ConnectAgentView.ts";
import { PairingScreen } from "./components/PairingScreen.ts";
import { currentPlatform } from "./lib/keybindings.ts";
import { AppRoute } from "./routes.ts";
import * as OnboardingApiFixtures from "./services/OnboardingApi.test-fixtures.ts";
import * as ServerConfigFixtures from "./services/ServerConfig.test-fixtures.ts";
import * as SettingsCoreApi from "./services/SettingsCoreApi.ts";
import * as WorkflowsApi from "./services/WorkflowsApi.ts";
import * as WorkflowsApiFixtures from "./services/WorkflowsApi.test-fixtures.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import { underI18n } from "./i18n/I18n.test-fixtures.ts";
import { loadLocale } from "./i18n/messages.ts";

const makeTestLayer = (url: string) => LayersFixtures.makeTest({ url });

it.effect("answers a workflow question that requires a reason, then lists the run as done", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));

    yield* play.expect(Locator.text("Ship release 2.0.1?")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: /Hold/ }));
    yield* play.expect(Locator.text("Hold needs a reason. Write it, then press")).toExist();

    yield* play.type(HtmlLocator.label("Reason for Ship release 2.0.1?"), "Waiting on QA");
    yield* play.click(HtmlLocator.role("button", { name: /Hold/ }));

    // All runs stays on the run, which goes on.
    yield* play.expect(HtmlLocator.role("article", { name: "Release 2.0.1" })).toExist();
    yield* play.expect(pickedOption(/Release 2\.0\.1/)).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Needs you" }));
    yield* play.expect(Locator.text("0 waiting · 1 answered")).toExist();
    yield* play.expect(Locator.text("Answered Hold. The run goes on without you.")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "All runs" }));
    yield* play.click(HtmlLocator.role("option", { name: /Nightly PR triage/ }));
    yield* play.expect(Locator.text("Posted review summaries on all 4 PRs.")).toExist();
  }).pipe(Effect.provide(makeTestLayer("/workflows"))),
);

const releaseRun = WorkflowsApiFixtures.defaultWorkflowsMemoryState.snapshot.runs[0];
const releaseQuestion = WorkflowsApiFixtures.defaultWorkflowsMemoryState.snapshot.questions[0];
const releaseDetail = WorkflowsApiFixtures.defaultWorkflowsMemoryState.details["wf-2"];

/** The default runs with another release waiting on its own question, asked later. */
const twoReleases = (() => {
  if (releaseRun === undefined || releaseQuestion === undefined || releaseDetail === undefined) {
    throw new Error("the default workflows fixture lost its release run");
  }
  const state = WorkflowsApiFixtures.defaultWorkflowsMemoryState;
  const nextRun = {
    ...releaseRun,
    runId: "wf-3",
    title: "Release 2.0.2",
    updatedAt: "2026-11-26T01:03:00.000Z",
  };
  return WorkflowsApiFixtures.makeMemory({
    ...state,
    snapshot: {
      ...state.snapshot,
      runs: [nextRun, ...state.snapshot.runs],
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
    details: { ...state.details, "wf-3": { ...releaseDetail, run: nextRun } },
  });
})();

/** The release run, about the thread that wrote its notes. */
const linkedRelease = (() => {
  if (releaseRun === undefined)
    throw new Error("the default workflows fixture lost its release run");
  const state = WorkflowsApiFixtures.defaultWorkflowsMemoryState;
  const subject = {
    kind: "thread",
    key: "thread-1",
    address: { threadId: "thread-1" },
    title: "Release notes",
    url: null,
  };
  return WorkflowsApiFixtures.makeMemory({
    ...state,
    snapshot: {
      ...state.snapshot,
      runs: state.snapshot.runs.map((run) => (run.runId === "wf-2" ? { ...run, subject } : run)),
    },
  });
})();

const pickedOption = (name: RegExp) =>
  Locator.and(HtmlLocator.role("option", { name }), Locator.attr("aria-selected", "true"));

it.effect("Needs you answers with a number and Enter, then moves to the next question", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const questions = HtmlLocator.role("listbox", { name: "Questions" });

    yield* play.expect(pickedOption(/Release 2\.0\.1/)).toExist();
    yield* play.focus(questions);
    yield* play.press("1");
    yield* play.expect(Locator.text("Answer Ship? Press")).toExist();
    yield* play.press("Enter");

    yield* play.expect(pickedOption(/Release 2\.0\.2/)).toExist();
    yield* play.expect(Locator.text("1 waiting · 1 answered")).toExist();
  }).pipe(
    Effect.provide(LayersFixtures.makeTestWith({ url: "/workflows?view=queue" }, twoReleases)),
  ),
);

it.effect("opening a run keeps the question picked, not the run's first one", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const questions = HtmlLocator.role("listbox", { name: "Questions" });
    const later = HtmlLocator.role("heading", { name: "Ship the build?" });

    yield* play.click(Locator.inside(questions, Locator.attr("id", /package/)));
    yield* play.expect(later).toExist();
    yield* play.press("o");
    yield* play.expect(HtmlLocator.role("button", { name: /Back to decision/ })).toExist();
    yield* play.press("Escape");
    yield* play.expect(HtmlLocator.role("button", { name: /Back to decision/ })).toBeAbsent();
    yield* play.expect(later).toExist();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/workflows?view=queue" },
        (() => {
          const state = WorkflowsApiFixtures.defaultWorkflowsMemoryState;
          if (releaseQuestion === undefined) throw new Error("no release question");
          return WorkflowsApiFixtures.makeMemory({
            ...state,
            snapshot: {
              ...state.snapshot,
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
          });
        })(),
      ),
    ),
  ),
);

it.effect("a number arms a choice from a focused button and hands Enter to the list", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const questions = HtmlLocator.role("listbox", { name: "Questions" });

    yield* play.expect(pickedOption(/Release 2\.0\.1/)).toExist();
    // As after closing a run opened with a click: focus is back on Open run.
    yield* play.focus(HtmlLocator.role("button", { name: /Open run/ }));
    yield* play
      .expect(Locator.text("Pick with a number, then confirm with Enter, or click a choice."))
      .toExist();
    yield* play.press("1");
    yield* play.expect(Locator.text("Answer Ship? Press")).toExist();
    yield* play.expect(questions).toBeFocused();
    yield* play.expect(Locator.text("2 waiting")).toExist();

    yield* play.press("Enter");
    yield* play.expect(pickedOption(/Release 2\.0\.2/)).toExist();
    yield* play.expect(Locator.text("1 waiting · 1 answered")).toExist();
  }).pipe(
    Effect.provide(LayersFixtures.makeTestWith({ url: "/workflows?view=queue" }, twoReleases)),
  ),
);

it.effect("sends the armed choice, not a focused one, where the list is hidden", () =>
  Effect.gen(function* () {
    yield* TestMediaQueries.set("(max-width: 767px)", true);
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const hold = HtmlLocator.role("button", { name: /Hold/ });

    yield* play.expect(hold).toExist();
    yield* play.expect(HtmlLocator.role("listbox", { name: "Questions" })).toBeAbsent();
    yield* play.focus(hold);
    yield* play.press("1");
    yield* play.expect(Locator.text("Answer Ship? Press")).toExist();
    yield* play.press("Enter");
    yield* play.expect(Locator.text("Answer Ship? Press")).toBeAbsent();
    const api = yield* WorkflowsApi.WorkflowsApi;
    const detail = yield* api.getRun("wf-2");
    assert.deepInclude(
      detail.steps.flatMap((step) => (step.result === null ? [] : [step.result])),
      { choice: "Ship", reason: null, answeredBy: null, answeredAt: "2026-11-26T01:05:00.000Z" },
    );
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/workflows?view=queue&run=wf-2" },
        TestMediaQueries.layer,
      ),
    ),
  ),
);

it.effect("a long list mounts only the rows near the picked one, which says where it is", () =>
  Effect.gen(function* () {
    if (releaseRun === undefined || releaseQuestion === undefined) {
      throw new Error("the default workflows fixture lost its release run");
    }
    const state = WorkflowsApiFixtures.defaultWorkflowsMemoryState;
    const ids = Array.from({ length: 300 }, (_, index) => index);
    const many = WorkflowsApiFixtures.makeMemory({
      ...state,
      snapshot: {
        ...state.snapshot,
        runs: ids.map((index) => ({ ...releaseRun, runId: `r${index}`, title: `Run ${index}` })),
        questions: ids.map((index) => ({
          ...releaseQuestion,
          runId: `r${index}`,
          request: { title: `r${index}: ship it?`, choices: ["Ship", "Hold"] },
          askedAt: new Date(Date.parse(releaseQuestion.askedAt) + index * 1000).toISOString(),
        })),
      },
    });
    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const questions = HtmlLocator.role("listbox", { name: "Questions" });
      const rowId = (index: number) =>
        `workflow-inbox-${encodeURIComponent(JSON.stringify([`r${index}`, "ship"]))}`;
      const row = (index: number) => Locator.inside(questions, Locator.attr("id", rowId(index)));
      yield* play.expect(row(0)).toHaveAttribute("aria-setsize", "300");
      yield* play.expect(row(0)).toHaveAttribute("aria-selected", "true");
      yield* play.expect(row(299)).toBeAbsent();

      yield* play.focus(questions);
      for (let step = 0; step < 30; step++) yield* play.press("j");
      yield* play.expect(Locator.text("r30: ship it?")).toExist();
      yield* play.expect(row(30)).toHaveAttribute("aria-posinset", "31");
      yield* play.expect(questions).toHaveAttribute("aria-activedescendant", rowId(30));
      yield* play.expect(row(0)).toBeAbsent();
      yield* play.expect(row(299)).toBeAbsent();
    }).pipe(Effect.provide(LayersFixtures.makeTestWith({ url: "/workflows?view=queue" }, many)));
  }),
);

it.effect("questions whose names differ only by punctuation are distinct focus targets", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const questions = HtmlLocator.role("listbox", { name: "Questions" });
    const id = (name: string) =>
      `workflow-inbox-${encodeURIComponent(JSON.stringify(["wf-2", name]))}`;

    yield* play.expect(Locator.inside(questions, Locator.attr("id", id("check.a")))).toExist();
    yield* play.focus(questions);
    yield* play.press("ArrowDown");
    yield* play.expect(questions).toHaveAttribute("aria-activedescendant", id("check/a"));
    yield* play
      .expect(Locator.inside(questions, Locator.attr("id", id("check/a"))))
      .toHaveAttribute("aria-selected", "true");
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/workflows?view=queue" },
        (() => {
          const state = WorkflowsApiFixtures.defaultWorkflowsMemoryState;
          if (releaseQuestion === undefined) throw new Error("no release question");
          return WorkflowsApiFixtures.makeMemory({
            ...state,
            snapshot: {
              ...state.snapshot,
              questions: [
                { ...releaseQuestion, name: "check.a" },
                { ...releaseQuestion, name: "check/a", askedAt: "2026-11-26T01:03:00.000Z" },
              ],
            },
          });
        })(),
      ),
    ),
  ),
);

it.effect("an answer keeps its run picked when the scope changes to All runs before it lands", () =>
  Effect.gen(function* () {
    const replied = yield* Deferred.make<void>();
    // The answer's reply arrives only once the test lets it, as on a slow connection.
    const heldAnswer = Layer.effect(
      WorkflowsApi.WorkflowsApi,
      Effect.map(WorkflowsApi.WorkflowsApi, (api) => ({
        ...api,
        answer: (input: WorkflowsApi.WorkflowAnswer) =>
          api.answer(input).pipe(Effect.andThen(Deferred.await(replied))),
      })),
    ).pipe(Layer.provide(twoReleases));
    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(pickedOption(/Release 2\.0\.1/)).toExist();
      yield* play.focus(HtmlLocator.role("listbox", { name: "Questions" }));
      yield* play.press("1");
      yield* play.press("Enter");
      yield* play.click(HtmlLocator.role("button", { name: "All runs" }));
      yield* play.expect(pickedOption(/Release 2\.0\.1/)).toExist();

      yield* Deferred.succeed(replied, undefined);
      yield* play.expect(Locator.text("3 runs · 1 waiting on you · 1 answered")).toExist();
      yield* play.expect(pickedOption(/Release 2\.0\.1/)).toExist();
    }).pipe(
      Effect.provide(LayersFixtures.makeTestWith({ url: "/workflows?view=queue" }, heldAnswer)),
    );
  }),
);

it.effect("a waiting question keeps focus and its typed reason when the run's steps load", () =>
  Effect.gen(function* () {
    const stepsLoaded = yield* Deferred.make<void>();
    // The run's steps arrive only once the test lets them.
    const heldSteps = Layer.effect(
      WorkflowsApi.WorkflowsApi,
      Effect.map(WorkflowsApi.WorkflowsApi, (api) => ({
        ...api,
        getRun: (runId: string) =>
          Deferred.await(stepsLoaded).pipe(Effect.andThen(api.getRun(runId))),
      })),
    ).pipe(Layer.provide(WorkflowsApiFixtures.layerMemory));
    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Ship release 2.0.1?")).toExist();
      yield* play.type(HtmlLocator.label("Reason for Ship release 2.0.1?"), "Waiting on QA");
      yield* play.focus(HtmlLocator.role("button", { name: /Hold/ }));

      yield* Deferred.succeed(stepsLoaded, undefined);
      yield* play.expect(Locator.text("What the run did")).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: /Hold/ })).toBeFocused();
      yield* play
        .expect(HtmlLocator.label("Reason for Ship release 2.0.1?"))
        .toHaveValue("Waiting on QA");
    }).pipe(Effect.provide(LayersFixtures.makeTestWith({ url: "/workflows" }, heldSteps)));
  }),
);

it.effect("only a bare Cmd/Ctrl+Enter in the reason field sends the armed choice", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const reason = HtmlLocator.label("Reason for Ship release 2.0.1?");

    yield* play.focus(HtmlLocator.role("listbox", { name: "Questions" }));
    yield* play.press("1");
    yield* play.expect(Locator.text("Answer Ship? Press")).toExist();
    yield* play.focus(reason);
    yield* play.press("Enter", { meta: true, shift: true });
    yield* play.expectIgnored();
    yield* play.press("Enter", { ctrl: true, alt: true });
    yield* play.expectIgnored();
    yield* play.expect(Locator.text("Answer Ship? Press")).toExist();
    yield* play.expect(Locator.text("2 waiting")).toExist();

    yield* play.press("Enter", { meta: true });
    yield* play.expect(Locator.text("1 waiting · 1 answered")).toExist();
  }).pipe(
    Effect.provide(LayersFixtures.makeTestWith({ url: "/workflows?view=queue" }, twoReleases)),
  ),
);

it.effect("the decision hint offers the modified Enter while the reason field has focus", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const reason = HtmlLocator.label("Reason for Ship release 2.0.1?");
    const modifiedEnter = isMacPlatform(currentPlatform()) ? "⌘ Enter" : "Ctrl Enter";

    yield* play.expect(pickedOption(/Release 2\.0\.1/)).toExist();
    yield* play.focus(HtmlLocator.role("listbox", { name: "Questions" }));
    yield* play.press("1");
    yield* play.expect(Locator.text("Answer Ship? Press")).toExist();
    yield* play.expect(Locator.text(modifiedEnter)).toBeAbsent();

    yield* play.focus(reason);
    yield* play.expect(Locator.text(modifiedEnter)).toExist();
    yield* play.blur(reason);
    yield* play.expect(Locator.text(modifiedEnter)).toBeAbsent();
  }).pipe(
    Effect.provide(LayersFixtures.makeTestWith({ url: "/workflows?view=queue" }, twoReleases)),
  ),
);

it.effect(
  "an unsent reason survives the page unmounting, as while its environment reconnects",
  () =>
    Effect.gen(function* () {
      const reason = HtmlLocator.label("Reason for Ship release 2.0.1?");
      yield* Effect.scoped(
        Effect.gen(function* () {
          const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
          yield* play.type(reason, "Waiting on QA");
        }),
      );
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(reason).toHaveValue("Waiting on QA");

      // Answered, the reason is spent: the next visit starts blank.
      yield* play.click(HtmlLocator.role("button", { name: /Hold/ }));
      yield* play.expect(HtmlLocator.role("article", { name: "Release 2.0.1" })).toExist();
    }).pipe(Effect.provide(makeTestLayer("/workflows"))),
);

/** The default runs, and an older one the list leaves out that a link can still name. */
const withOldRun = (() => {
  if (releaseRun === undefined || releaseQuestion === undefined || releaseDetail === undefined) {
    throw new Error("the default workflows fixture lost its release run");
  }
  const state = WorkflowsApiFixtures.defaultWorkflowsMemoryState;
  const oldRun = { ...releaseRun, runId: "old", title: "Release 1.9.0" };
  const oldQuestion = {
    ...releaseQuestion,
    runId: "old",
    request: { title: "Ship release 1.9.0?", choices: ["Ship", "Hold"] },
  };
  return WorkflowsApiFixtures.makeMemory({
    ...state,
    details: {
      ...state.details,
      old: { ...releaseDetail, run: oldRun, questions: [oldQuestion] },
    },
  });
})();

it.effect("a linked run the list leaves out stays answerable after its row is picked", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Ship release 1.9.0?")).toExist();
    // Picking its row lets go of the link; the run is still read on its own.
    yield* play.click(HtmlLocator.role("option", { name: /Release 1\.9\.0/ }));
    yield* play.expect(Locator.text("Ship release 1.9.0?")).toExist();
    yield* play.expect(Locator.text("Closed elsewhere")).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: /Ship/ }));
    // Answered, Needs you moves on to the question still waiting.
    yield* play.expect(Locator.text("1 waiting · 1 answered")).toExist();
    yield* play.expect(pickedOption(/Release 2\.0\.1/)).toExist();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith({ url: "/workflows?view=queue&run=old" }, withOldRun),
    ),
  ),
);

it.effect("says why a linked run could not be read, rather than that it is not there", () =>
  Effect.gen(function* () {
    const offline = Layer.effect(
      WorkflowsApi.WorkflowsApi,
      Effect.map(WorkflowsApi.WorkflowsApi, (api) => ({
        ...api,
        getRun: (runId: string) =>
          runId === "gone"
            ? Effect.fail(
                new WorkflowsApi.WorkflowsRequestError({
                  operation: "getRun",
                  runId,
                  cause: new Error("The connection to Laptop was lost."),
                }),
              )
            : api.getRun(runId),
      })),
    ).pipe(Layer.provide(WorkflowsApiFixtures.layerMemory));
    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("The connection to Laptop was lost.")).toExist();
      yield* play.expect(Locator.text("This environment has no run with that link.")).toBeAbsent();
      yield* play.click(HtmlLocator.role("button", { name: "Back to the list" }));
      yield* play.expect(Locator.text("The connection to Laptop was lost.")).toBeAbsent();
    }).pipe(Effect.provide(LayersFixtures.makeTestWith({ url: "/workflows?run=gone" }, offline)));
  }),
);

/** The triage run invoked an older run the list has dropped; only its own detail names it. */
const withDroppedChild = (() => {
  const state = WorkflowsApiFixtures.defaultWorkflowsMemoryState;
  const triage = state.details["wf-1"];
  if (triage === undefined) throw new Error("the default workflows fixture lost its triage run");
  const step = triage.steps[0];
  if (step === undefined) throw new Error("the triage run lost its first step");
  const later = "2026-11-26T00:04:00.000Z";
  const child = {
    ...triage.run,
    runId: "dropped",
    workflow: "label-sync",
    title: "Label sync",
    parentRunId: "wf-1",
    parentStep: "sync",
  };
  return WorkflowsApiFixtures.makeMemory({
    ...state,
    details: {
      ...state.details,
      "wf-1": {
        ...triage,
        steps: [
          ...triage.steps,
          { ...step, name: "sync/start", kind: "step", startedAt: later, endedAt: later },
          { ...step, name: "sync", kind: "wait", startedAt: later, endedAt: later },
        ],
        children: [child],
      },
      dropped: { ...triage, run: child, steps: [], references: [] },
    },
  });
})();

it.effect("a run's feed shows the runs it invoked that the list has dropped", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    // The invoked run stands in for the wait on it, under its own title.
    yield* play.expect(Locator.text("Label sync")).toExist();
  }).pipe(
    Effect.provide(LayersFixtures.makeTestWith({ url: "/workflows?run=wf-1" }, withDroppedChild)),
  ),
);

/** The release run was invoked by an older run the list has dropped. */
const withDroppedParent = (() => {
  if (releaseRun === undefined || releaseDetail === undefined) {
    throw new Error("the default workflows fixture lost its release run");
  }
  const state = WorkflowsApiFixtures.defaultWorkflowsMemoryState;
  const child = { ...releaseRun, parentRunId: "old-parent", parentStep: "release" };
  const parent = { ...releaseRun, runId: "old-parent", title: "Quarterly release train" };
  return WorkflowsApiFixtures.makeMemory({
    ...state,
    snapshot: {
      ...state.snapshot,
      runs: state.snapshot.runs.map((run) => (run.runId === "wf-2" ? child : run)),
    },
    details: {
      ...state.details,
      "wf-2": { ...releaseDetail, run: child },
      "old-parent": { ...releaseDetail, run: parent, steps: [] },
    },
  });
})();

it.effect("a run whose parent the list has dropped still links to it", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Ship release 2.0.1?")).toExist();
    yield* play.press("o");
    yield* play.click(HtmlLocator.role("button", { name: "Part of Quarterly release train" }));
    yield* play.expect(HtmlLocator.role("heading", { name: "Quarterly release train" })).toExist();
  }).pipe(
    Effect.provide(LayersFixtures.makeTestWith({ url: "/workflows?run=wf-2" }, withDroppedParent)),
  ),
);

it.effect("a link to a run the server does not have says it is not there", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("This environment has no run with that link.")).toExist();
  }).pipe(Effect.provide(makeTestLayer("/workflows?run=gone"))),
);

it.effect("a run's transcript and pull request open one at a time in its place, with focus", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    const pane = () =>
      JSON.parse(
        new URL(router.location().url, "http://t3.local").searchParams.get("pane") ?? "null",
      );
    const linked = HtmlLocator.role("region", { name: "Linked item" });

    const transcript = HtmlLocator.role("button", { name: /Transcript/ });
    yield* play.click(HtmlLocator.role("option", { name: /Nightly PR triage/ }));
    yield* play.click(transcript);
    yield* play.expect(linked).toBeFocused();
    assert.deepStrictEqual(pane(), [{ thread: "thread-1" }]);

    // Opened from the run's own button, it gives focus back to that button.
    yield* play.press("Escape");
    yield* play.expect(linked).toBeAbsent();
    yield* play.expect(transcript).toBeFocused();
    const touched = Locator.inside(
      HtmlLocator.role("list", { name: "What the run touched" }),
      HtmlLocator.role("button", { name: /port T3 Code web app/ }),
    );
    yield* play.click(touched);
    yield* play.expect(linked).toBeFocused();
    yield* play.expect(HtmlLocator.role("tab")).toBeAbsent();
    assert.deepStrictEqual(pane(), [{ kind: "pullRequest", key: "github:pingdotgg/t3code#142" }]);

    yield* play.click(HtmlLocator.role("button", { name: /Back to run/ }));
    yield* play.expect(linked).toBeAbsent();
    yield* play.expect(touched).toBeFocused();
    assert.notMatch(router.location().url, /pane=/);
  }).pipe(Effect.provide(makeTestLayer("/workflows"))),
);

it.effect("a step's time uses the app language's decimal separator", () =>
  Effect.gen(function* () {
    const state = WorkflowsApiFixtures.defaultWorkflowsMemoryState;
    const triage = state.details["wf-1"];
    if (triage === undefined) throw new Error("the default workflows fixture lost its triage run");
    const quickFetch = WorkflowsApiFixtures.makeMemory({
      ...state,
      details: {
        ...state.details,
        "wf-1": {
          ...triage,
          steps: triage.steps.map((step) =>
            step.name === "fetch-prs" ? { ...step, endedAt: "2026-11-26T00:00:01.500Z" } : step,
          ),
        },
      },
    });
    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.role("option", { name: /Nightly PR triage/ }));
      yield* play.expect(Locator.text("1.5s")).toExist();

      // The catalog is a lazy chunk; load it here so the switch does not race the import.
      yield* loadLocale("de");
      const settings = yield* SettingsCoreApi.SettingsCoreApi;
      yield* settings.updateClientSettings({ language: "de" });
      yield* play.expect(Locator.text("1,5 s")).toExist();
      yield* settings.updateClientSettings({ language: "en" });
      yield* play.expect(Locator.text("1.5s")).toExist();
    }).pipe(Effect.provide(LayersFixtures.makeTestWith({ url: "/workflows" }, quickFetch)));
  }),
);

it.effect("a step's row sums up a failure or a reply in its first sentence, as apps/web", () =>
  Effect.gen(function* () {
    const state = WorkflowsApiFixtures.defaultWorkflowsMemoryState;
    const triage = state.details["wf-1"];
    if (triage === undefined) throw new Error("the default workflows fixture lost its triage run");
    const summed = WorkflowsApiFixtures.makeMemory({
      ...state,
      details: {
        ...state.details,
        "wf-1": {
          ...triage,
          steps: triage.steps.map((step) =>
            step.name === "fetch-prs"
              ? { ...step, status: "failed", detail: "The token expired. Sign in again." }
              : { ...step, said: "最初の確認です。次に進みます。" },
          ),
        },
      },
    });
    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.role("option", { name: /Nightly PR triage/ }));
      const steps = HtmlLocator.role("navigation", { name: "Steps so far" });
      yield* play.expect(Locator.inside(steps, Locator.text("The token expired."))).toExist();
      yield* play.expect(Locator.inside(steps, Locator.text("最初の確認です。"))).toExist();
    }).pipe(Effect.provide(LayersFixtures.makeTestWith({ url: "/workflows" }, summed)));
  }),
);

it.effect("an agent's reply preview keeps a fenced code example whole, as apps/web", () =>
  Effect.gen(function* () {
    const state = WorkflowsApiFixtures.defaultWorkflowsMemoryState;
    const triage = state.details["wf-1"];
    if (triage === undefined) throw new Error("the default workflows fixture lost its triage run");
    const said = `Intro.\n\n\`\`\`ts\nconst a = 1;\n\n${"const b = 2;\n".repeat(30)}\`\`\`\n\nDone.`;
    const fenced = WorkflowsApiFixtures.makeMemory({
      ...state,
      details: {
        ...state.details,
        "wf-1": {
          ...triage,
          steps: triage.steps.map((step) =>
            step.name === "review-agent" ? { ...step, said } : step,
          ),
        },
      },
    });
    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.role("option", { name: /Nightly PR triage/ }));
      const card = HtmlLocator.role("region", { name: "review-agent" });
      yield* play.expect(Locator.inside(card, Locator.text("Intro.", { exact: true }))).toExist();
    }).pipe(Effect.provide(LayersFixtures.makeTestWith({ url: "/workflows" }, fenced)));
  }),
);

it.effect("O opens a question's run with focus in it, and closing it goes Back", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    const run = HtmlLocator.role("region", { name: "The run" });
    const openRun = HtmlLocator.role("button", { name: /Open run/ });

    yield* play.expect(Locator.text("Ship release 2.0.1?")).toExist();
    yield* play.press("o");
    yield* play.expect(run).toBeFocused();
    assert.match(router.location().url, /detail=run/);
    yield* play.press("Escape");
    yield* play.expect(run).toBeAbsent();
    yield* play.expect(HtmlLocator.role("listbox", { name: "Questions" })).toBeFocused();
    // Back, not a replace: Forward returns to the run.
    yield* router.forward;
    yield* play.expect(run).toExist();
    assert.match(router.location().url, /detail=run/);
    yield* router.back;
    yield* play.expect(run).toBeAbsent();

    // Opened with its button, the run gives focus back to that button.
    yield* play.click(openRun);
    yield* play.expect(run).toBeFocused();
    yield* play.click(HtmlLocator.role("button", { name: /Back to decision/ }));
    yield* play.expect(run).toBeAbsent();
    yield* play.expect(openRun).toBeFocused();
  }).pipe(
    Effect.provide(LayersFixtures.makeTestWith({ url: "/workflows?view=queue" }, linkedRelease)),
  ),
);

it.effect("Esc from the list or the page header leaves focus where it is", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const run = HtmlLocator.role("region", { name: "The run" });
    const questions = HtmlLocator.role("listbox", { name: "Questions" });
    const definitions = HtmlLocator.role("button", { name: "Definitions" });
    const legend = Locator.attr("aria-label", "Keyboard shortcuts");

    yield* play.click(HtmlLocator.role("button", { name: /Open run/ }));
    yield* play.expect(run).toBeFocused();
    // The footer says the keys that work where focus is.
    yield* play.expect(Locator.inside(legend, Locator.text("its controls"))).toExist();

    // The page header has no use for Esc: the run stays open.
    yield* play.focus(definitions);
    yield* play.expect(Locator.inside(legend, Locator.text("pick a choice"))).toBeAbsent();
    yield* play.press("Escape");
    yield* play.expect(run).toExist();
    yield* play.expect(definitions).toBeFocused();

    // From the list, Esc closes the run and focus stays on the list, not its Open run button.
    yield* play.focus(questions);
    yield* play.expect(Locator.inside(legend, Locator.text("pick a choice"))).toExist();
    yield* play.press("Escape");
    yield* play.expect(run).toBeAbsent();
    yield* play.expect(questions).toBeFocused();
  }).pipe(
    Effect.provide(LayersFixtures.makeTestWith({ url: "/workflows?view=queue" }, linkedRelease)),
  ),
);

it.effect("a question's linked item takes focus, and gives it back to what opened it", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const linked = HtmlLocator.role("region", { name: "Linked item" });
    const chip = Locator.inside(
      HtmlLocator.role("group", { name: "Linked items" }),
      HtmlLocator.role("button", { name: /Release notes/ }),
    );
    const questions = HtmlLocator.role("listbox", { name: "Questions" });

    yield* play.click(chip);
    yield* play.expect(linked).toBeFocused();
    yield* play.press("Escape");
    yield* play.expect(linked).toBeAbsent();
    yield* play.expect(chip).toBeFocused();

    yield* play.focus(questions);
    yield* play.press("l");
    yield* play.expect(linked).toBeFocused();
    yield* play.press("Escape");
    yield* play.expect(linked).toBeAbsent();
    yield* play.expect(questions).toBeFocused();
  }).pipe(
    Effect.provide(LayersFixtures.makeTestWith({ url: "/workflows?view=queue" }, linkedRelease)),
  ),
);

it.effect("Workflows collapses the open sidebar, and leaving opens it again", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;

    yield* play.expect(Locator.text("Ship release 2.0.1?")).toExist();
    yield* play.expect(Locator.attr("data-sidebar-state", "collapsed")).toExist();
    yield* router.push(AppRoute.Settings());
    yield* play.expect(Locator.attr("data-sidebar-state", "expanded")).toExist();
    yield* router.push(AppRoute.Workflows());
    yield* play.expect(Locator.attr("data-sidebar-state", "collapsed")).toExist();
  }).pipe(
    Effect.provide(LayersFixtures.makeTestWith({ url: "/workflows" }, TestMediaQueries.layer)),
  ),
);

it.effect("a pull request lists the workflow runs about it, each a link to the run", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;

    yield* router.push(AppRoute.PullRequests());
    yield* play.click(
      HtmlLocator.role("button", {
        name: "#142 feat(web-effect): port T3 Code web app to @effect/ui",
      }),
    );
    yield* play.expect(HtmlLocator.role("heading", { name: "Workflow runs" })).toExist();
    const run = HtmlLocator.role("link", { name: /Nightly PR triage/ });
    yield* play.expect(run).toHaveAttribute("href", "/workflows?env=local&run=wf-1");
    // The release run is about another item, so it is not listed.
    yield* play.expect(HtmlLocator.role("link", { name: /Release 2\.0\.1/ })).toBeAbsent();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/" },
        ServerConfigFixtures.makeMemory(
          ServerConfigFixtures.serverConfig({ settings: { workflowsEnabled: true } }),
        ),
      ),
    ),
  ),
);

it.effect("an issue lists the workflow runs about it under its meta line", () =>
  Effect.gen(function* () {
    if (releaseRun === undefined) throw new Error("the default workflows fixture lost its run");
    const state = WorkflowsApiFixtures.defaultWorkflowsMemoryState;
    const subject = {
      kind: "issue",
      key: "98",
      address: null,
      title: "Add @pierre/highlights syntax highlighting to Effect UI markdown",
      url: "https://github.com/pingdotgg/t3code/issues/98",
    };
    const aboutIssue = WorkflowsApiFixtures.makeMemory({
      ...state,
      snapshot: {
        ...state.snapshot,
        runs: state.snapshot.runs.map((run) => (run.runId === "wf-2" ? { ...run, subject } : run)),
      },
    });
    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;

      yield* router.push(AppRoute.Issues());
      yield* play.click(HtmlLocator.role("button", { name: /^#98 / }));
      yield* play.expect(HtmlLocator.role("heading", { name: "Workflow runs" })).toExist();
      const run = HtmlLocator.role("link", { name: /Release 2\.0\.1/ });
      yield* play.expect(run).toHaveAttribute("href", "/workflows?env=local&run=wf-2");
      // Its open question and state show beside it.
      yield* play.expect(Locator.inside(run, Locator.text("Ship release 2.0.1?"))).toExist();
      yield* play.expect(HtmlLocator.role("link", { name: /Nightly PR triage/ })).toBeAbsent();
    }).pipe(
      Effect.provide(
        LayersFixtures.makeTestWith(
          { url: "/" },
          Layer.merge(
            aboutIssue,
            ServerConfigFixtures.makeMemory(
              ServerConfigFixtures.serverConfig({ settings: { workflowsEnabled: true } }),
            ),
          ),
        ),
      ),
    );
  }),
);

it.effect("the workflow picker leads each workflow with its colour chip", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));

    yield* play.click(HtmlLocator.role("combobox", { name: "Workflow" }));
    const release = HtmlLocator.role("option", { name: /release-gate/ });
    yield* play.expect(Locator.inside(release, Locator.attr("aria-hidden", "true"))).toExist();
    yield* play.click(release);
    yield* play
      .expect(HtmlLocator.role("combobox", { name: "Workflow" }))
      .toHaveText(/release-gate/);
  }).pipe(Effect.provide(makeTestLayer("/workflows"))),
);

it.effect("an address naming an environment that is away says so, not another's runs", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* router.push(AppRoute.Workflows({ search: { env: EnvironmentId.make("build-box") } }));
    yield* play.expect(Locator.text("build-box is not connected")).toExist();
    yield* play.expect(Locator.text("Ship release 2.0.1?")).toBeAbsent();
  }).pipe(Effect.provide(makeTestLayer("/workflows"))),
);

it.effect("an address naming an environment still making its first connection waits for it", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* router.push(AppRoute.Workflows({ search: { env: EnvironmentId.make("build-box") } }));
    yield* play.expect(Locator.text("Loading workflow runs…")).toExist();
    yield* play.expect(Locator.text("build-box is not connected")).toBeAbsent();
    yield* play.expect(Locator.text("Ship release 2.0.1?")).toBeAbsent();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTest({
        url: "/workflows",
        environments: [
          LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
          {
            environmentId: EnvironmentId.make("build-box"),
            label: "build-box",
            primary: false,
            phase: "connecting",
            connectionPhase: "connecting",
            error: null,
            address: "https://build-box.example.com",
          },
        ],
        seeds: { "build-box": { shell: { projects: [], threads: [] } } },
      }),
    ),
  ),
);

it.effect("a pane link without its run says so instead of Loading forever", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* router.push(
      AppRoute.Workflows({ search: { pane: JSON.stringify([{ kind: "issue", key: "demo" }]) } }),
    );
    yield* play.expect(Locator.text("This link does not say which run this is from.")).toExist();
  }).pipe(Effect.provide(makeTestLayer("/workflows"))),
);

it.effect("a hosted pairing link opens its own page even in a paired browser", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* router.push(AppRoute.Pair({ search: { host: "https://box.example.com" } }));
    // The test host has no address bar, so the token is missing, as a link cut short reads.
    yield* play
      .expect(Locator.text("This pairing link is missing its backend host or token."))
      .toExist();
    assert.match(router.location().url, /^\/pair\?host=/);
  }).pipe(Effect.provide(makeTestLayer("/workflows"))),
);

it.effect(
  "right-clicking the open workflow file's name offers its path, as apps/web (#51940)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.role("button", { name: "Definitions" }));
      yield* play.click(HtmlLocator.role("button", { name: /nightly-review\.ts/ }));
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
    }).pipe(Effect.provide(makeTestLayer("/workflows"))),
);

it.effect("every server's definitions list together, and a file opens on its own server", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* router.push(AppRoute.Workflows({ search: { definitions: "all" } }));
    yield* play.expect(HtmlLocator.role("heading", { name: "Definitions" })).toExist();
    yield* play
      .expect(HtmlLocator.role("combobox", { name: "Environment" }))
      .toHaveText(/All servers/);
    yield* play.expect(HtmlLocator.role("heading", { name: "Local" })).toExist();

    yield* play.click(HtmlLocator.role("button", { name: /nightly-review\.ts/ }));
    assert.strictEqual(
      router.location().url,
      "/workflows?env=local&definitions=all&file=nightly-review.ts",
    );
    yield* play.expect(HtmlLocator.role("heading", { name: "nightly-review.ts" })).toExist();
    // The breadcrumb goes back to every server's list.
    yield* play.click(HtmlLocator.role("button", { name: "Definitions" }));
    assert.strictEqual(router.location().url, "/workflows?definitions=all");
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/workflows" },
        ServerConfigFixtures.makeMemory(
          ServerConfigFixtures.serverConfig({ settings: { workflowsEnabled: true } }),
        ),
      ),
    ),
  ),
);

it.effect("leaving a workflow file with unsaved changes asks first", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* play.click(HtmlLocator.role("button", { name: "Definitions" }));
    // A new file is a draft until it is saved. (TestHost runs no mounts, so the editor itself
    // can't be typed in; WorkflowDefinitions.scene.test.ts covers its edits.)
    yield* play.click(HtmlLocator.role("button", { name: "New file" }));
    yield* play.type(HtmlLocator.label("File name"), "draft.ts");
    yield* play.click(HtmlLocator.role("button", { name: "Create" }));
    yield* play.expect(HtmlLocator.label("Source of draft.ts")).toExist();
    const editing = router.location().url;

    yield* router.push(AppRoute.Usage());
    yield* play
      .expect(Locator.text("Leave without saving? Your changes to this file are lost."))
      .toExist();
    assert.strictEqual(router.location().url, editing);
    yield* play.click(HtmlLocator.role("button", { name: "Cancel" }));
    assert.strictEqual(router.location().url, editing);

    // The page's own breadcrumb is a search patch, which the draft stops as well.
    yield* play.click(HtmlLocator.role("button", { name: "Workflows" }));
    yield* play
      .expect(Locator.text("Leave without saving? Your changes to this file are lost."))
      .toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Leave" }));
    yield* play.expect(HtmlLocator.label("Source of draft.ts")).toBeAbsent();
    // The page's addresses pin the environment they are on, as apps/web's.
    assert.strictEqual(router.location().url, "/workflows?env=local");
  }).pipe(Effect.provide(makeTestLayer("/workflows"))),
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
      const thread = HtmlLocator.role("button", { name: /^Try Effect UI/ });
      const button = (name: string) => HtmlLocator.role("button", { name });
      yield* play.click(button("Definitions"));
      yield* play.click(button("New file"));
      yield* play.type(HtmlLocator.label("File name"), "draft.ts");
      yield* play.click(button("Create"));
      yield* play.expect(HtmlLocator.label("Source of draft.ts")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: /^Toggle main sidebar/ }));

      yield* play.drop(thread, {
        files: [new File(["hello"], "notes.txt", { type: "text/plain" })],
      });
      yield* play
        .expect(Locator.text("Leave without saving? Your changes to this file are lost."))
        .toExist();
      yield* play.click(button("Leave"));
      yield* play.expect(HtmlLocator.label("Source of draft.ts")).toBeAbsent();
      assert.strictEqual(router.location().url, "/local/thread-1");
      // The drop's files reach the thread's composer.
      yield* play.expect(Locator.text("notes.txt")).toExist();
      // The address never carries the drop, nor does what Settings returns to.
      assert.strictEqual(router.location().hash, "");
      yield* play.click(button("Settings"));
      yield* play.click(button("Close settings"));
      play.root.send(AppMessage.RequestedCloseAppModal());
      yield* play.expect(button("Close settings")).toBeAbsent();
      assert.strictEqual(router.location().url, "/local/thread-1");
      assert.strictEqual(router.location().hash, "");
      assert.isFalse(history.entries().some((entry) => entry.includes("#")));
      assert.include(shown, "/local/thread-1");
      assert.isFalse(shown.some((address) => address.includes("#")));
    }).pipe(
      Effect.provide(
        LayersFixtures.makeTestWith({ url: "/workflows", history }, TestMediaQueries.layer),
      ),
      Effect.scoped,
    );
  },
);

it.effect("shows usage totals, switches metrics, opens a model, and lists limits", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));

    // apps/web opens Usage on Limits until a tab is picked.
    yield* play.expect(Locator.text("35%")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Cost" }));
    yield* play.expect(Locator.text("$4.82")).toExist();
    yield* play.expect(Locator.text("Muse Code")).toHaveCount(0);
    yield* play.click(HtmlLocator.role("button", { name: "Tokens" }));
    yield* play.expect(Locator.text("Daily processed tokens")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: /claude-opus-4-5/ }));
    yield* play.expect(Locator.text("Cache hit")).toExist();
    const modelDialog = HtmlLocator.role("dialog", { name: "claude-opus-4-5" });
    yield* play.click(Locator.inside(modelDialog, HtmlLocator.role("button", { name: "Close" })));

    yield* play.click(HtmlLocator.role("button", { name: /All environments/ }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Model prices" }));
    const applyTo = HtmlLocator.role("button", { name: /^Apply to/ });
    const allEnvironments = HtmlLocator.role("menuitemcheckbox", { name: "All environments" });
    yield* play.click(applyTo);
    yield* play.click(allEnvironments);
    yield* play
      .expect(Locator.text("Select an environment to see and change its model prices."))
      .toExist();
    yield* play.click(allEnvironments);
    yield* play.keydown(allEnvironments, "Escape");
    yield* play.click(HtmlLocator.role("button", { name: "Add model price" }));
    yield* play.type(HtmlLocator.label("New model ID"), "gpt-x");
    yield* play
      .expect(HtmlLocator.label("New model ID"))
      .toHaveAttribute("list", "usage-price-models");
    yield* play
      .expect(
        Locator.inside(
          Locator.attr("id", "usage-price-models"),
          Locator.attr("value", "claude-opus-4-5"),
        ),
      )
      .toExist();
    yield* play.type(HtmlLocator.label("Input price for gpt-x"), "abc");
    yield* play.expect(Locator.text("Use non-negative numbers for prices.")).toExist();
    yield* play.type(HtmlLocator.label("Input price for gpt-x"), "1.5");
    yield* play.type(HtmlLocator.label("Output price for gpt-x"), "6");
    yield* play.click(HtmlLocator.role("button", { name: "Save changes" }));
    yield* play.expect(Locator.text("Saved")).toExist();
    const pricesDialog = HtmlLocator.role("dialog", { name: "Custom model prices" });
    yield* play.click(Locator.inside(pricesDialog, HtmlLocator.role("button", { name: "Close" })));

    yield* play.click(HtmlLocator.role("button", { name: "Limits" }));
    yield* play.click(HtmlLocator.role("button", { name: /Weekly|35% left/ }));
    yield* play.click(HtmlLocator.role("button", { name: "Use reset" }));
    yield* play.click(HtmlLocator.role("button", { name: "Use credit" }));
    yield* play.expect(Locator.text("Reset applied. Your windows have cleared.")).toExist();
  }).pipe(Effect.provide(makeTestLayer("/usage"))),
);

it.effect("a price row naming only a model leaves where to apply it open (#50692)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(HtmlLocator.role("button", { name: /All environments/ }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Model prices" }));
    yield* play.click(HtmlLocator.role("button", { name: "Add model price" }));
    // Set price opens the dialog on such a row, so its destination stays a choice.
    yield* play.type(HtmlLocator.label("New model ID"), "gpt-x");
    const applyTo = HtmlLocator.role("button", { name: /^Apply to/ });
    yield* play.expect(applyTo).toBeDisabled(false);
    yield* play.type(HtmlLocator.label("Input price for gpt-x"), "2");
    yield* play.expect(applyTo).toBeDisabled();
  }).pipe(Effect.provide(makeTestLayer("/usage"))),
);

it.effect("Usage token counts use the app language's decimal separator", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(HtmlLocator.role("button", { name: "Tokens" }));
    yield* play.expect(Locator.text("1.50M")).toExist();

    // The catalog is a lazy chunk; load it here so the switch does not race the import.
    yield* loadLocale("de");
    const settings = yield* SettingsCoreApi.SettingsCoreApi;
    yield* settings.updateClientSettings({ language: "de" });
    yield* play.expect(Locator.text("1,50M")).toExist();
    yield* settings.updateClientSettings({ language: "en" });
  }).pipe(Effect.provide(makeTestLayer("/usage"))),
);

it.effect("lists a hub's quota accounts under Limits, as apps/web (#49716)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const gateway = HtmlLocator.role("heading", { name: "Gateway" });
    yield* play.expect(gateway).toHaveCount(1);
    yield* play.expect(HtmlLocator.role("heading", { name: "Team pool" })).toExist();
    yield* play.expect(Locator.text("Daily")).toExist();
    yield* play.expect(Locator.text("75% left")).toExist();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/usage" },
        WorkflowsApiFixtures.makeMemory({
          ...WorkflowsApiFixtures.defaultWorkflowsMemoryState,
          usage: {
            usageLimitSources: [
              {
                id: UsageLimitSourceId.make("gateway"),
                kind: "http",
                label: "Gateway",
                endpoint: "http://100.64.0.1:8320/quota",
                checkedAt: "2026-11-26T00:00:00.000Z",
                accounts: [],
                quotaAccounts: [
                  {
                    id: "team",
                    label: "Team pool",
                    windows: [{ id: "daily", kind: "session", label: "Daily", usedPercent: 25 }],
                  },
                ],
              },
            ],
          },
        }),
      ),
    ),
  ),
);

it.effect("asks which agents' usage to read and saves the answer for each", () =>
  Effect.gen(function* () {
    const access = yield* SubscriptionRef.make<
      Readonly<Record<ProviderInstanceId, ProviderUsageAccess>>
    >({});
    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));

      yield* play.expect(Locator.text("Show agent usage?")).toExist();
      yield* play.expect(Locator.text("Session history and sign-in")).toExist();
      yield* play.click(HtmlLocator.role("switch", { name: "Codex" }));
      yield* play.click(HtmlLocator.role("button", { name: "Allow" }));
      yield* play.expect(Locator.text("Show agent usage?")).toBeAbsent();
    }).pipe(
      Effect.provide(
        LayersFixtures.makeTestWith(
          { url: "/usage" },
          WorkflowsApiFixtures.makeMemory({
            ...WorkflowsApiFixtures.defaultWorkflowsMemoryState,
            usage: { access },
          }),
        ),
      ),
    );
    assert.deepStrictEqual(yield* SubscriptionRef.get(access), {
      [ProviderInstanceId.make("claudeAgent")]: "allowed",
      [ProviderInstanceId.make("codex")]: "denied",
    });
  }),
);

const onboardingLayer = LayersFixtures.makeTest();

it.effect("pairs with a token after a rejected one", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(PairingScreen), { reason: "Not authenticated" });

    yield* play.type(HtmlLocator.label("Pairing token"), "wrong");
    yield* play.click(HtmlLocator.role("button", { name: "Continue" }));
    yield* play
      .expect(Locator.text("Invalid pairing token. Check the token and try again."))
      .toExist();

    yield* play.type(HtmlLocator.label("Pairing token"), "test-token-123");
    yield* play.click(HtmlLocator.role("button", { name: "Continue" }));
    assert.deepStrictEqual(play.root.emitted, [{ _tag: "Paired" }]);
  }).pipe(Effect.provide(onboardingLayer)),
);

it.effect("arms agent sign-in approval and follows the picked access level", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(ConnectAgentView), {});

    yield* play.expect(Locator.text("Connect Claude Code")).toExist();
    // Approve stays off for a moment after the page shows.
    yield* play.expect(HtmlLocator.role("button", { name: "Approve Read only" })).toBeDisabled();
    yield* TestClock.adjust("1 second");
    yield* play.click(HtmlLocator.role("radio", { name: /Full access/ }));
    yield* play
      .expect(HtmlLocator.role("button", { name: "Approve Full access" }))
      .toBeDisabled(false);
  }).pipe(Effect.provide(onboardingLayer)),
);

const readyClaude = Schema.decodeSync(ServerProvider)({
  instanceId: "claudeAgent",
  driver: "claudeAgent",
  enabled: true,
  installed: true,
  version: "2.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-26T12:00:00.000Z",
  models: [],
});

it.effect("welcome reads no agent history until asked, then lists the projects it found", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));

    yield* play.expect(Locator.text("Bring in your projects")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: /Review all/ })).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "Find my projects" }));
    yield* play.click(HtmlLocator.role("button", { name: /Review all/ }));
    yield* play.expect(Locator.text("/Users/memory/code/t3code")).toExist();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/welcome" },
        OnboardingApiFixtures.makeMemory({
          ...OnboardingApiFixtures.defaultOnboardingMemoryState,
          welcome: {
            ...OnboardingApiFixtures.defaultOnboardingMemoryState.welcome,
            providers: [readyClaude],
          },
        }),
      ),
    ),
  ),
);

const welcomeWithClaude = (url: string) =>
  LayersFixtures.makeTestWith(
    { url },
    OnboardingApiFixtures.makeMemory({
      ...OnboardingApiFixtures.defaultOnboardingMemoryState,
      welcome: {
        ...OnboardingApiFixtures.defaultOnboardingMemoryState.welcome,
        providers: [readyClaude],
      },
    }),
  );

it.effect("Settings' import link opens welcome reviewing this computer's projects", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("/Users/memory/code/t3code")).toExist();
  }).pipe(Effect.provide(welcomeWithClaude("/welcome#projects:local"))),
);

it.effect("an import link for another computer leaves welcome instead of using this one", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* play.expect(Locator.text("Set up your agents")).toBeAbsent();
    assert.notMatch(router.location().url, /^\/welcome/);
  }).pipe(Effect.provide(welcomeWithClaude("/welcome#projects:elsewhere"))),
);

it.effect("a resume link for another known computer sets that computer up, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* play.expect(Locator.text("Set up your agents")).toExist();
    assert.match(router.location().url, /^\/welcome/);
    // It asks the build box, which this test can't reach, not this computer's ready agent.
    yield* play.expect(HtmlLocator.role("alert")).toExist();
    yield* play.expect(Locator.text("Bring in your projects")).toBeAbsent();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        {
          url: "/welcome#agents:remote-env",
          environments: [
            LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
            {
              environmentId: EnvironmentId.make("remote-env"),
              label: "Build box",
              primary: false,
              phase: "connected",
              error: null,
              address: "https://build-box.example",
            },
          ],
        },
        OnboardingApiFixtures.makeMemory({
          ...OnboardingApiFixtures.defaultOnboardingMemoryState,
          welcome: {
            ...OnboardingApiFixtures.defaultOnboardingMemoryState.welcome,
            providers: [readyClaude],
          },
        }),
      ),
    ),
  ),
);

it.effect("welcome without an agent scans nothing and starts", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;

    yield* play.expect(Locator.text("Set up your agents")).toExist();
    yield* play.expect(Locator.text("Find my projects")).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "Start without an agent" }));
    assert.notStrictEqual(router.location().url, "/welcome");
  }).pipe(Effect.provide(makeTestLayer("/welcome"))),
);

const missingClaude = Schema.decodeSync(ServerProvider)({
  instanceId: "claudeAgent",
  driver: "claudeAgent",
  enabled: true,
  installed: false,
  version: null,
  status: "error",
  auth: { status: "unknown" },
  checkedAt: "2026-11-26T12:00:00.000Z",
  models: [],
  setup: { canInstall: true, canAuthenticate: true },
});

it.effect("welcome installs Claude Code, then signs in with a pasted code (#49783)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Set up your agents.")).toExist();
    yield* play.expect(Locator.text("Projects · after your first agent is ready")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Set up Claude" }));
    yield* play.expect(Locator.text("Installed · 1.0.0")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Open claude.ai" }));
    yield* play
      .expect(Locator.text("claude.ai shows a code when you finish. Paste it here."))
      .toExist();
    yield* play.type(HtmlLocator.label("Code from claude.ai"), "code-123");
    yield* play.click(HtmlLocator.role("button", { name: "Finish" }));
    yield* play.expect(Locator.text("You're set.")).toExist();
    yield* play.expect(Locator.text("Bring in your projects")).toExist();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/welcome" },
        OnboardingApiFixtures.makeMemory({
          ...OnboardingApiFixtures.defaultOnboardingMemoryState,
          welcome: {
            ...OnboardingApiFixtures.defaultOnboardingMemoryState.welcome,
            providers: [missingClaude],
          },
        }),
      ),
    ),
  ),
);

const failingCodex = Schema.decodeSync(ServerProvider)({
  instanceId: "codex",
  driver: "codex",
  enabled: true,
  installed: true,
  version: "0.51.0",
  status: "error",
  message: "Codex could not start.",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-26T12:00:00.000Z",
  models: [],
});

it.effect(
  "an agent's settings on welcome open that instance's provider settings, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      yield* play.click(HtmlLocator.role("button", { name: "Details: Codex" }));
      const url = new URL(router.location().url, "http://localhost");
      assert.strictEqual(url.pathname, "/settings/providers");
      assert.strictEqual(url.searchParams.get("instanceId"), "codex");
    }).pipe(
      Effect.provide(
        LayersFixtures.makeTestWith(
          { url: "/welcome" },
          OnboardingApiFixtures.makeMemory({
            ...OnboardingApiFixtures.defaultOnboardingMemoryState,
            welcome: {
              ...OnboardingApiFixtures.defaultOnboardingMemoryState.welcome,
              providers: [failingCodex],
            },
          }),
        ),
      ),
    ),
);
